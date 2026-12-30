"""bots/tracker.py and bots/tracker.mjs keep the state that GET /state gives, from the events alone. Games of random
legal moves are played on the engine; after every move each seat's tracker is compared with the API's answer, and the
JavaScript one (tracker_check.mjs, if Node is there) also with the Python one's hands and dice."""

import copy
import io
import json
import os
import random
import shutil
import subprocess
import sys
import unittest
from unittest import mock

FUNCTIONS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [FUNCTIONS, os.path.join(FUNCTIONS, "..", "..", "bots")]

import tracker  # noqa: E402
from openhex import Action, GameConfig, GameState, OpenHexEngine, PlayerColor, Resource, generate_standard_board, to_json  # noqa: E402
from openhex import json_codec as codec  # noqa: E402
from openhex.board import Road, VertexBuilding  # noqa: E402
from openhex.types import DevCard, DiceMode, Edge, RobberMode, VertexPoint  # noqa: E402
from services.hidden_info import event_for_bot, filter_state_for_player  # noqa: E402
from tests.test_three_player import Builder  # noqa: E402

COLORS = [PlayerColor.RED, PlayerColor.BLUE, PlayerColor.WHITE, PlayerColor.ORANGE]


def api_state(full: dict, color: str, fmt: str, strip=True) -> dict:
    """GET /state's `state` (main.get_game_state)."""
    s = filter_state_for_player(full, color)
    if strip:
        codec.strip_static_board(s)
    if fmt == "indices":
        codec.convert_state_to_indices(s)
    return json.loads(json.dumps(codec.convert_state_field_names(s)))


def answer(full, color, fmt, seq, **more):
    return {"game": {"id": "g"}, "state": api_state(full, color, fmt, **more), "seq": seq, "your_color": color}


class Wild:
    """Legal moves of every kind, at random, on top of a bot that builds what it can."""

    def __init__(self, engine, board, rng, leaves):
        self.engine, self.rng, self.leaves = engine, rng, leaves
        self.builder = Builder(engine, board)
        self.tiles = board.tiles

    def cards(self, hand=None):
        have = [r for r, n in (hand or {}).items() for _ in range(n)] or list(Resource)
        picked = self.rng.sample(have, min(len(have), self.rng.choice([1, 1, 2])))
        return {r: picked.count(r) for r in picked}

    def tries(self, s):
        rng, me = self.rng, s.current_player
        if self.leaves and rng.random() < .004:
            yield Action(type="leaveGame", player=rng.choice(s.turn_order))
        if rng.random() < (.8 if s.trades else .2):   # an offer, a counter-offer or an answer, by anyone
            p = rng.choice(s.turn_order)
            trade = rng.choice(s.trades) if s.trades else None
            hand = {r: n for r, n in s.get_player(p).hand.items() if n > 0}
            give, want = self.cards(hand), {r: n for r, n in self.cards().items()}
            if trade and rng.random() < .8:
                kind = rng.choice(["acceptTrade", "acceptTrade", "rejectTrade", "withdrawTradeAnswer", "cancelTrade", "confirmTrade", "confirmTrade"])
                yield Action(type=kind, player=p, trade_id=trade.trade_id,
                             partner=rng.choice(s.turn_order) if kind == "confirmTrade" and trade.counter_to is None else None)
                for p2 in s.turn_order:   # somebody who can take it does
                    yield Action(type="acceptTrade", player=p2, trade_id=trade.trade_id)
                if trade.accepting:
                    yield Action(type="confirmTrade", player=me, trade_id=trade.trade_id, partner=rng.choice(trade.accepting))
            anything = rng.random()
            yield Action(type="proposeTrade", player=p, offering={} if anything < .1 else give, requesting={} if anything > .9 else want,
                         offering_any=anything < .1, requesting_any=anything > .9,
                         counter_to=trade.trade_id if trade and p != me else None)
        if s.pending_action and s.pending_action.type == "moveRobber" or rng.random() < .3:
            for t in rng.sample(self.tiles, 6):
                yield Action(type="moveRobber", player=me, location=t.location)
                if DevCard.KNIGHT in s.get_player(me).dev_cards:
                    yield Action(type="playKnight", player=me, location=t.location)
            yield Action(type="playKnight", player=me)
        if rng.random() < .4:
            yield Action(type="playRoadBuilding", player=me)
            yield Action(type="playMonopoly", player=me, resource=rng.choice(list(Resource)))
            yield Action(type="playYearOfPlenty", player=me, resources=rng.choices(list(Resource), k=2))
            yield Action(type="buyDevCard", player=me)
        pending = s.pending_action
        if pending and pending.type == "stealFromPlayer":
            yield Action(type="stealFromPlayer", player=me, target=rng.choice(pending.targets))
        if pending and pending.type in ("placeInitialSettlement", "placeInitialRoad", "placeFreeRoad"):
            for v in rng.sample(self.builder.vertices, 20):
                yield Action(type=pending.type, player=me, vertex=v, vertices=(v, rng.choice(v.adjacent_vertices())))

    def move(self, s):
        for action in self.tries(s):
            if self.engine._validate(s, action) is None:
                return action
        if s.dice is not None and s.pending_action is None and self.rng.random() < .3:
            return Action(type="endTurn", player=s.current_player)
        return self.builder.move(s, self.rng.choice(s.players_to_act()))


def a_config(rng, seats):
    if seats == 2:
        return GameConfig(victory_points=15, discard_limit=9, num_players=2, robber_mode=RobberMode.FRIENDLY, dice_mode=DiceMode.BALANCED)
    return GameConfig(victory_points=rng.choice([10, 13]), discard_limit=rng.choice([7, 4]), num_players=seats,
                      robber_mode=rng.choice(list(RobberMode)), dice_mode=rng.choice(list(DiceMode)),
                      max_roads=rng.choice([15, 7]), offer_bank=rng.choice([None, 30, 3]))


def play(seed, seats, leaves=False, moves=1500):
    """One game: yields the full state, its last event's seq and the events of the last move, after each move."""
    rng = random.Random(seed)
    engine, board = OpenHexEngine(rng=random.Random(seed)), generate_standard_board(seed)
    s = GameState.new_game(a_config(rng, seats), board, rng.sample(COLORS, seats))
    wild, seq = Wild(engine, board, rng, leaves), -1
    yield s, seq, []
    for _ in range(moves):
        if s.winner is not None:
            return
        result = engine.execute_action(s, wild.move(s))
        assert result.success, result.error
        s, events = result.state, []
        for e in result.events:
            seq += 1
            events.append({"seq": seq, "event": json.loads(json.dumps(to_json(e)))})
        yield s, seq, events


def in_javascript(steps: list[dict]) -> str:
    """What tracker_check.mjs says of these steps."""
    return subprocess.run(["node", os.path.join(FUNCTIONS, "tests", "tracker_check.mjs")], text=True, capture_output=True,
                          input="".join(json.dumps(step) + "\n" for step in steps)).stdout.strip()


def check(seed, seats, leaves=False, steps=None):
    """Plays a game beside a tracker for each seat. What went wrong first, and what was seen. `steps` gets
    all of it, for in_javascript."""
    games, seen, most, formats = {}, set(), 0, {}
    for s, seq, events in play(seed, seats, leaves):
        full, firsts = json.loads(json.dumps(to_json(s))), {}
        if not games:
            for i, c in enumerate(s.turn_order):
                formats[c.value] = fmt = ("coordinates", "indices")[(seed + i) % 2]
                first = firsts[c.value] = answer(full, c.value, fmt, -1)
                games[c.value] = tracker.Game(first, {"board": copy.deepcopy(first["state"]["board"])})
        for c, g in games.items():
            told = [{"seq": e["seq"], "event": event_for_bot(e["event"], c, formats[c])} for e in events]
            g.apply(told)
            now = answer(full, c, formats[c], seq)
            wrong = g.differences(now)
            if g.to_act != ([] if s.winner else [p.value for p in s.players_to_act()]):
                wrong.append(f"to act: {g.to_act}")
            for p in s.players:
                hand = {r.value: n for r, n in p.hand.items() if n}
                if hand not in [h for _, h in g.hands(p.color.value)]:
                    wrong.append(f"{p.color.value}'s hand {hand} is not thought possible")
            if wrong:
                return f"game {seed} of {seats}, seat {c}, after {[e['event'] for e in events]}: {wrong}", seen, most
            most = max(most, len(g._worlds))
            if steps is not None:
                steps.append({"id": f"{seed} {seats} {c}", "first": firsts.get(c), "events": told, "answer": now, "toAct": g.to_act,
                              "hands": {p: [[[h.get(r, 0) for r in tracker.RESOURCES], q] for q, h in g.hands(p)] for p in g.order},
                              "odds": g.dice_odds()})
        seen |= {e["event"]["type"] for e in events}
    return None, seen, most


NODE = shutil.which("node")
GAMES = [(1, 2, False), (0, 3, True), (0, 4, True), (1, 4, False)]


class TrackerTest(unittest.TestCase):
    def test_every_seat_knows_what_the_api_would_say_after_every_move(self):
        seen = set()
        for seed, seats, leaves in GAMES:
            with self.subTest(seed=seed, seats=seats):
                steps = [] if NODE else None
                wrong, events, _ = check(seed, seats, leaves, steps)
                self.assertIsNone(wrong)
                if NODE:
                    self.assertEqual(in_javascript(steps), f"OK {len(steps)}")
                seen |= events
        # The games had about everything in them
        for kind in ("tradeExecuted", "tradeCancelled", "playerLeft", "freeRoadPlaced", "monopolyPlayed", "resourceStolen",
                     "resourcesDiscarded", "longestRoadAwarded", "largestArmyAwarded", "gameWon"):
            self.assertIn(kind, seen)

    def test_the_board_is_numbered_as_the_api_numbers_it(self):
        self.assertEqual(tracker.HEXES, codec.HEX_INDEX_TABLE)
        self.assertEqual(tracker.VERTICES, codec.VERTEX_INDEX_TABLE)
        self.assertEqual([(tracker.VERTICES[a], tracker.VERTICES[b]) for a, b in tracker.EDGES], codec.EDGE_INDEX_TABLE)

        if NODE:
            self.assertEqual(in_javascript([{"tables": {"HEXES": tracker.HEXES, "VERTICES": tracker.VERTICES, "EDGES": tracker.EDGES}}]), "OK 1")

    def test_crowded_boards(self):
        """Where the robber may go nowhere, or a road has no room: rare in play, so on made-up boards."""
        found = {"stuck": 0, "free": 0, "shut in": 0, "room": 0}
        steps = []
        for seed in range(150):
            rng = random.Random(seed)
            board = generate_standard_board(seed % 5)
            s = GameState.new_game(GameConfig(num_players=4, robber_mode=RobberMode.FRIENDLY), board, COLORS)
            g = tracker.Game(answer(to_json(s), "red", "coordinates", -1, strip=False), {"board": api_state(to_json(s), "red", "coordinates", strip=False)["board"]})
            engine = OpenHexEngine()
            open_hexes = set(range(19)) - {g._state["board"]["robberHex"]}
            for i in range(8):   # two settlements each, on the corners that touch the most hexes without one
                touching = {v: sum(v in tracker.HEX_VERTICES[h] for h in open_hexes) for v in range(54) if v not in g._built}
                v = rng.choice([v for v, n in touching.items() if n == max(touching.values())])
                open_hexes -= {h for h in open_hexes if v in tracker.HEX_VERTICES[h]}
                color = COLORS[i % 4]
                s.board.settlements.append(VertexBuilding(VertexPoint(*tracker.VERTICES[v]), color))
                g._built[v] = (color.value, 1)
            full = rng.choice([.5, .95, 1])
            for i, (a, b) in enumerate(tracker.EDGES):
                if rng.random() < full:
                    color = rng.choice(COLORS)
                    s.board.roads.append(Road(Edge(VertexPoint(*tracker.VERTICES[a]), VertexPoint(*tracker.VERTICES[b])), color))
                    g._roads[i] = color.value
            for key, attr in (("longestRoadPlayer", "longest_road_player"), ("largestArmyPlayer", "largest_army_player")):
                holder = rng.choice([None, None, *COLORS])
                setattr(s, attr, holder)
                g._state[key] = holder and holder.value
            can = engine._robber_has_legal_hex(s, COLORS[0])
            self.assertEqual(g._robber_can_move(), can, seed)
            found["free" if can else "stuck"] += 1
            steps.append({"board": {"built": list(g._built.items()), "roads": list(g._roads.items()), "robber": g._state["board"]["robberHex"],
                                    "awards": [g._state["longestRoadPlayer"], g._state["largestArmyPlayer"]]},
                          "robber": can, "room": {}, "lengths": {c.value: g._longest_road(c.value) for c in COLORS}})
            for color in COLORS:
                room = steps[-1]["room"][color.value] = bool(engine._free_road_edges(s, color))
                self.assertEqual(g._can_build_road(color.value), room, (seed, color))
                found["room" if room else "shut in"] += 1
        self.assertTrue(all(found.values()), found)
        if NODE:
            self.assertEqual(in_javascript(steps), f"OK {len(steps)}")

    def test_missing_events_are_noticed_and_old_ones_skipped(self):
        steps = [(json.loads(json.dumps(to_json(s))), seq, events) for s, seq, events in play(1, 2, moves=60)]
        color = steps[0][0]["turnOrder"][0]
        first = answer(steps[0][0], color, "coordinates", -1, strip=False)
        g = tracker.Game(first, {"board": first["state"]["board"]})
        events = [{"seq": e["seq"], "event": event_for_bot(e["event"], color, "coordinates")} for _, _, es in steps for e in es]
        with self.assertRaises(tracker.MissingEvents):
            g.apply(events[:5] + events[6:])
        self.assertEqual(g.seq, 4)
        g.apply(events[5:6])   # the others were kept
        self.assertEqual(g.seq, events[-1]["seq"])
        g.apply(events)
        g.apply(events[3:9])
        self.assertEqual(g.differences(answer(steps[-1][0], color, "coordinates", steps[-1][1])), [])
        told = answer(steps[-1][0], color, "coordinates", steps[-1][1])
        told["state"]["bank"]["ore"] = 99
        self.assertEqual(len(g.differences(told)), 1)

    def test_the_state_is_the_bots_to_change(self):
        s = next(iter(play(1, 2)))[0]
        first = answer(to_json(s), "red", "coordinates", -1, strip=False)
        g = tracker.Game(first, {"board": first["state"]["board"]})
        g.state["bank"]["ore"] = 0
        g.state["board"]["tiles"].clear()
        self.assertEqual(g.differences(first), [])

    @unittest.skipUnless(NODE, "Node is not installed")
    def test_the_javascript_stream(self):
        ran = subprocess.run(["node", "--test", "--test-timeout=20000", os.path.join(FUNCTIONS, "tests", "stream_check.mjs")], text=True, capture_output=True)
        self.assertEqual(ran.returncode, 0, ran.stdout[-3000:])

    def test_following_a_bots_games(self):
        """follow() with a stream that skips events, a network that fails, and a bot that applies its own moves."""
        steps = [(json.loads(json.dumps(to_json(s))), seq, events) for s, seq, events in play(2, 2, moves=40)]
        color, last = steps[0][0]["turnOrder"][0], steps[-1][1]
        said = [{"seq": e["seq"], "event": event_for_bot(e["event"], color, "indices")} for _, _, es in steps for e in es]
        first = answer(steps[0][0], color, "indices", -1, strip=False)
        asked = []

        def urlopen(request, timeout):
            asked.append(request.full_url)
            if len(asked) == 1:
                raise OSError("the network is down")
            path = request.full_url.removeprefix("http://api/games/g")
            after = path.startswith("/events?after=") and int(path.split("=")[1])
            return io.StringIO(json.dumps(first if path == "/state" else {"board": first["state"]["board"]} if path == "/board"
                                          else {"events": said[after + 1:]}))

        def update(events, status="active"):
            return {"game_id": "g", "status": status, "events": events}
        told = [None, update(said[:3]), update(said[3:6]), update(said[9:12]), update(said[12:]), update([], "aborted")]
        with mock.patch.object(tracker.urllib.request, "urlopen", urlopen), mock.patch.object(tracker.time, "sleep"), \
                mock.patch.dict(sys.modules, stream=mock.Mock(updates=lambda key, api: iter(told))):
            seqs = []
            for u, game in tracker.follow("key", "http://api"):
                seqs.append(game and game.seq)
                if seqs[-1] == 2:
                    game.apply(said[3:5])   # the bot's own move, before the stream tells of it
        self.assertEqual(seqs, [None, 2, 5, last, last, last])
        self.assertEqual(game.differences(answer(steps[-1][0], color, "indices", last)), [])
        self.assertFalse(game.your_move)   # aborted
        self.assertEqual([a.rsplit("/", 1)[1] for a in asked], ["state", "state", "board", "events?after=5"])


if __name__ == "__main__":
    unittest.main()
