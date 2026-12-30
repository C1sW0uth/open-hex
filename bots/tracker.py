"""Keep an OpenHex game's state from its events. Standard library only.
(tracker.mjs is the same for JavaScript.)

    game = Game(state, board)          # the answers of GET /games/{id}/state and /games/{id}/board
    game.apply(update["events"])       # from the stream, the game's first event on
    game.state                         # what GET /state would say now
    game.your_move                     # whether the game waits on you

So a bot asks for the state once a game, not once a move. With `stream.py`
beside this file, `follow` does that part:

    for update, game in follow(api_key):
        if update is None:
            ...                        # in no game: POST /queue/join
        while game and game.your_move:
            result = ...               # choose from game.state, POST /actions
            if not result["success"]:
                break
            try:
                game.apply(result["events"])   # your next move needn't wait for the stream
            except MissingEvents:
                break                  # others did something first: the stream is about to say what

example_bot.py is a whole bot that does this.

`state` is the API's, field by field, in your bot's coordinate format, and
always has the tiles and ports, which GET /state leaves out after the setup.
It is rebuilt from the first event, so give `apply` all of them; it skips
those it has had. When a move is refused, or to try this beside your own code,
`game.differences(answer of GET /state)` says where the two disagree.

It also knows what the state doesn't say:

    game.hands("red")    # [(probability, {"wood": 2, "ore": 1}), ...]

counts the cards of another seat. With two players there is one answer. With
more, a robber's catch between two others is hidden, and each card it may have
been is followed until something they spend or offer rules it out.
https://openhex.io/accumulator has more.
"""

from __future__ import annotations

import copy
import http.client
import json
import time
import urllib.request
from typing import Iterator

API = "https://openhex.io/api"
RESOURCES = ("wood", "brick", "sheep", "wheat", "ore")
YIELDS = {"forest": "wood", "hills": "brick", "pasture": "sheep", "fields": "wheat", "mountains": "ore"}
COSTS = {
    "roadBuilt": {"wood": 1, "brick": 1},
    "settlementBuilt": {"wood": 1, "brick": 1, "sheep": 1, "wheat": 1},
    "cityBuilt": {"wheat": 2, "ore": 3},
    "devCardBought": {"sheep": 1, "wheat": 1, "ore": 1},
}
PLAYED = {"knightPlayed": "knight", "roadBuildingPlayed": "roadBuilding",
          "yearOfPlentyPlayed": "yearOfPlenty", "monopolyPlayed": "monopoly"}
MOST_HANDS = 5000   # kept at once: past this the least likely are dropped

# ---------------------------------------------------------------------------
# The board's places by index (https://openhex.io/coordinates)
# ---------------------------------------------------------------------------

HEXES = [(0, 0, 0),
         (1, -1, 0), (1, 0, -1), (0, 1, -1), (-1, 1, 0), (-1, 0, 1), (0, -1, 1),
         (2, -2, 0), (2, -1, -1), (2, 0, -2), (1, 1, -2), (0, 2, -2), (-1, 2, -1),
         (-2, 2, 0), (-2, 1, 1), (-2, 0, 2), (-1, -1, 2), (0, -2, 2), (1, -2, 1)]
# The six corners of a hex, clockwise from the north
_CORNERS = [(1, 0, 1), (1, 0, 0), (1, 1, 0), (0, 1, 0), (0, 1, 1), (0, 0, 1)]
_at = lambda p, q: (p[0] + q[0], p[1] + q[1], p[2] + q[2])   # noqa: E731
VERTICES = sorted({_at(h, c) for h in HEXES for c in _CORNERS}, key=lambda v: (sum(v), v))
_VERTEX = {v: i for i, v in enumerate(VERTICES)}
EDGES = [(_VERTEX[v], _VERTEX[_at(v, d)]) for v in VERTICES if sum(v) == 1
         for d in ((1, 0, 0), (0, 1, 0), (0, 0, 1)) if _at(v, d) in _VERTEX]
_HEX = {h: i for i, h in enumerate(HEXES)}
_EDGE = {e: i for i, e in enumerate(EDGES)}
HEX_VERTICES = [[_VERTEX[_at(h, c)] for c in _CORNERS] for h in HEXES]
VERTEX_EDGES = [[i for i, e in enumerate(EDGES) if v in e] for v in range(len(VERTICES))]

_point = lambda p: (p["x"], p["y"], p["z"])                  # noqa: E731
_xyz = lambda p: {"x": p[0], "y": p[1], "z": p[2]}           # noqa: E731


def hex_index(place) -> int:
    return place if isinstance(place, int) else _HEX[_point(place)]


def vertex_index(place) -> int:
    return place if isinstance(place, int) else _VERTEX[_point(place)]


def edge_index(place) -> int:
    if isinstance(place, int):
        return place
    a, b = map(vertex_index, place)
    return _EDGE[min(a, b), max(a, b)]


# ---------------------------------------------------------------------------


class MissingEvents(ValueError):
    """Events were skipped: get those after `game.seq` from GET /games/{id}/events?after={seq}."""


def _add(cards: dict, more: dict, times: int = 1) -> None:
    """Zeros are left out, as the API does."""
    for card, n in more.items():
        cards[card] = cards.get(card, 0) + n * times
        if not cards[card]:
            del cards[card]


class Game:
    """One game as one seat may see it. `answer` is what GET /state said, at
    any point of the game: the seat, the rules and the seating are read from
    it. `board` is what GET /board said."""

    def __init__(self, answer: dict, board: dict):
        said = answer["state"]
        self.id = answer["game"]["id"]
        self.color = answer["your_color"]
        self.config = said["config"]
        self.order = said["turnOrder"]
        self.indices = isinstance(said["board"]["robberHex"], int)   # the bot's coordinate format
        self.seq = -1        # the last event applied
        self._ahead = {}     # seq -> an event that came before one still missing
        self.over = False
        board = board.get("board", board)
        tiles = [{**t, "hex": hex_index(t["hex"])} for t in board["tiles"]]
        ports = [{**p, "edge": edge_index(p["edge"])} for p in board["ports"]]
        balanced = self.config["diceMode"] == "balanced"
        bank = self.config.get("offerBank")
        self._tiles = {t["hex"]: t for t in tiles}
        self._built: dict[int, tuple[str, int]] = {}    # vertex -> (color, 1 for a settlement or 2 for a city)
        self._roads: dict[int, str] = {}                # edge -> color
        self._robber_due = False    # the robber is to be moved, if the friendly robber leaves it a hex
        self._dice: list[int] = []  # balanced dice: how many cards the deck has of each total
        # What the other seats may hold: each possibility gives every seat's cards, with its probability
        self._worlds: dict[tuple, float] = {tuple((0,) * 5 for _ in self.order): 1.0}
        self._state = {
            "config": self.config,
            "board": {"tiles": tiles, "ports": ports,
                      "robberHex": next(t["hex"] for t in tiles if t["terrain"] == "desert"),
                      "settlements": [], "cities": [], "roads": []},
            "bank": dict.fromkeys(RESOURCES, 19),
            "devCardDeck": {"remaining": 25},
            "players": [{"color": c, "hand": {}, "devCards": {}, "devCardsBoughtThisTurn": {}, "playedDevCards": {},
                         "knightsPlayed": 0, "longestRoadLength": 0, **({} if bank is None else {"offersLeft": bank}),
                         **({} if c == self.color else {"handSize": 0, "devCardCount": 0})} for c in self.order],
            "currentPlayer": self.order[0], "turnOrder": self.order, "turnNumber": 0, "isSetupPhase": True,
            "dice": None, "pendingAction": {"type": "placeInitialSettlement"}, "playedDevCardThisTurn": False,
            "trades": [], "tradesProposedThisTurn": 0, "longestRoadPlayer": None, "largestArmyPlayer": None,
            "winner": None, "nextTradeId": 1, "leftPlayers": [],
            "setupRound": 1, "setupIndex": 0, "setupPlacedSettlement": False,
            **({"balancedDice": {"remaining": 0}} if balanced else {}),
        }
        self._players = {p["color"]: p for p in self._state["players"]}

    # -- what a bot reads ----------------------------------------------------

    @property
    def state(self) -> dict:
        """The `state` of GET /state, with the tiles and ports. Yours to change."""
        self._settle_robber()
        s = copy.deepcopy(self._state)
        board, pending = s["board"], s["pendingAction"]
        for kind in ("settlements", "cities", "roads"):
            if not board[kind]:
                del board[kind]
        if not self.indices:
            place = lambda i: _xyz(VERTICES[i])                      # noqa: E731
            edge = lambda i: [place(v) for v in EDGES[i]]            # noqa: E731
            for t in board["tiles"]:
                t["hex"] = _xyz(HEXES[t["hex"]])
            for r in board["ports"] + board.get("roads", []):
                r["edge"] = edge(r["edge"])
            for b in board.get("settlements", []) + board.get("cities", []):
                b["vertex"] = place(b["vertex"])
            board["robberHex"] = _xyz(HEXES[board["robberHex"]])
            if pending and "hex" in pending:
                pending["hex"] = _xyz(HEXES[pending["hex"]])
            if "lastSetupSettlement" in s:
                s["lastSetupSettlement"] = place(s["lastSetupSettlement"])
        return s

    @property
    def to_act(self) -> list[str]:
        """The seats the game waits on: those that must discard, otherwise the current player."""
        if self.over or self._state["winner"]:
            return []
        return list((self._state["pendingAction"] or {}).get("players") or [self._state["currentPlayer"]])

    @property
    def your_move(self) -> bool:
        return self.color in self.to_act and self.color not in self._state["leftPlayers"]

    def hands(self, color: str) -> list[tuple[float, dict[str, int]]]:
        """What this seat may hold, the likeliest first."""
        seat, found = self.order.index(color), {}
        for world, p in self._worlds.items():
            found[world[seat]] = found.get(world[seat], 0.0) + p
        return [(p, {r: n for r, n in zip(RESOURCES, hand) if n})
                for hand, p in sorted(found.items(), key=lambda f: -f[1])]

    def dice_odds(self) -> dict[int, float]:
        """The chance of each total on the deck as it stands, before the balanced dice weigh recent
        rolls and sevens (SPEC, "Balanced dice"); with random dice, the usual ones."""
        cards = self._dice if self._dice and sum(self._dice) >= 13 else _DECK
        return {total: cards[total] / sum(cards) for total in range(2, 13)}

    def differences(self, answer: dict) -> list[str]:
        """Where GET /state says otherwise. Empty: they agree. Both must be at the same event."""
        if answer.get("seq") not in (None, self.seq):
            return [f"seq: {self.seq} here, {answer['seq']} there"]
        out: list[str] = []
        _compare("state", self.state, answer["state"], out)
        return out

    # -- events --------------------------------------------------------------

    def apply(self, events: list[dict]) -> None:
        """Take in events as the API gives them, `{"seq": 57, "event": {...}}`, in order. Those it has
        had are skipped. Raises MissingEvents when some are missing: the state is then as it was before the
        first of those, and the events after it are kept until it comes."""
        self._ahead.update((e["seq"], e["event"]) for e in events if e["seq"] > self.seq)
        while self.seq + 1 in self._ahead:
            event = self._ahead.pop(self.seq + 1)
            self._settle_robber(event)
            handler = getattr(self, "_" + event["type"], None)
            if handler is not None:
                handler(event)
            self.seq += 1
        if self._ahead:
            raise MissingEvents(f"event {self.seq + 1} is missing: the next one here is {min(self._ahead)}")

    def _settle_robber(self, event: dict | None = None) -> None:
        """After a 7, whether there is a hex to move the robber to. It depends on the points everyone
        shows, awards included, whose events come after the one that made the robber due."""
        if self._robber_due and (event is None or event["type"] not in ("longestRoadAwarded", "largestArmyAwarded")):
            self._robber_due = False
            self._state["pendingAction"] = {"type": "moveRobber"} if self._robber_can_move() else None

    # -- cards

    def _gain(self, color: str, cards: dict, times: int = 1) -> None:
        """Cards a seat gets, or with `times` -1 gives, that everyone sees."""
        if not cards:
            return
        p = self._players[color]
        if color == self.color:
            _add(p["hand"], cards, times)
        else:
            p["handSize"] += times * sum(cards.values())
        seat, change = self.order.index(color), [times * cards.get(r, 0) for r in RESOURCES]
        self._keep((w[:seat] + (tuple(a + b for a, b in zip(w[seat], change)),) + w[seat + 1:], q)
                   for w, q in self._worlds.items())

    def _pay_bank(self, color: str, cards: dict) -> None:
        self._gain(color, cards, -1)
        _add(self._state["bank"], cards)

    def _take_from_bank(self, color: str, cards: dict) -> None:
        self._gain(color, cards)
        _add(self._state["bank"], cards, -1)

    def _keep(self, worlds) -> None:
        """The possibilities from here on: those where nobody holds less than nothing."""
        kept: dict[tuple, float] = {}
        for w, q in worlds:
            if all(n >= 0 for hand in w for n in hand):
                kept[w] = kept.get(w, 0.0) + q
        if len(kept) > MOST_HANDS:
            kept = dict(sorted(kept.items(), key=lambda k: -k[1])[:MOST_HANDS])
        if kept:   # none is left only if the true one was dropped
            total = sum(kept.values())
            self._worlds = {w: q / total for w, q in kept.items()}

    def _holds(self, color: str, cards: dict) -> None:
        """A seat has shown that it holds these: only what it holds can be offered or accepted."""
        seat = self.order.index(color)
        need = [cards.get(r, 0) for r in RESOURCES]
        self._keep((w, q) for w, q in self._worlds.items() if all(a >= b for a, b in zip(w[seat], need)))

    def _hand_size(self, color: str) -> int:
        p = self._players[color]
        return sum(p["hand"].values()) if color == self.color else p["handSize"]

    # -- setup

    def _setupSettlementPlaced(self, e):
        v = vertex_index(e["vertex"])
        self._settle(e["player"], v)
        self._state.update(lastSetupSettlement=v, setupPlacedSettlement=True, pendingAction={"type": "placeInitialRoad"})

    def _setupResourcesGranted(self, e):
        self._take_from_bank(e["player"], e["resources"])

    def _setupRoadPlaced(self, e):
        self._road(e)
        self._next_in_setup()

    def _next_in_setup(self):
        s, n = self._state, len(self.order)
        s["setupPlacedSettlement"] = False
        s.pop("lastSetupSettlement", None)
        while True:
            s["setupIndex"] += 1
            if s["setupRound"] == 1 and s["setupIndex"] >= n:
                s.update(setupRound=2, setupIndex=0)
            elif s["setupIndex"] >= n:
                s.update(isSetupPhase=False, turnNumber=1)
                if "balancedDice" in s:
                    self._dice = list(_DECK)
                    s["balancedDice"]["remaining"] = 36
                self._begin_turn(next(c for c in self.order if c not in s["leftPlayers"]))
                return
            i = s["setupIndex"]
            s["currentPlayer"] = self.order[i if s["setupRound"] == 1 else n - 1 - i]
            s["pendingAction"] = {"type": "placeInitialSettlement"}
            if s["currentPlayer"] not in s["leftPlayers"]:
                return

    # -- turns

    def _begin_turn(self, color):
        self._state.update(currentPlayer=color, pendingAction={"type": "rollDice"})
        if "offersLeft" in self._players[color]:
            self._players[color]["offersLeft"] += self.config["offerIncrement"]

    def _turnEnded(self, e):
        s, n = self._state, len(self.order)
        s.update(tradesProposedThisTurn=0, playedDevCardThisTurn=False, dice=None, turnNumber=s["turnNumber"] + 1)
        self._players[e["player"]]["devCardsBoughtThisTurn"] = {}
        at = self.order.index(s["currentPlayer"])
        after = (self.order[(at + k) % n] for k in range(1, n + 1))
        self._begin_turn(next(c for c in after if c not in s["leftPlayers"]))

    def _diceRolled(self, e):
        s, total = self._state, e["die1"] + e["die2"]
        s.update(dice={"die1": e["die1"], "die2": e["die2"]}, pendingAction=None)
        if "balancedDice" in s:
            if sum(self._dice) < 13:
                self._dice = list(_DECK)
            self._dice[total] -= 1
            s["balancedDice"]["remaining"] = sum(self._dice)
        if total == 7:
            owed = {c: self._hand_size(c) // 2 for c in self.order if self._hand_size(c) > self.config["discardLimit"]}
            if owed:
                s["pendingAction"] = {"type": "discardResources", "players": owed}
            else:
                self._robber_due = True

    def _resourcesProduced(self, e):
        for color, cards in e.get("production", {}).items():
            self._take_from_bank(color, cards)

    def _resourcesDiscarded(self, e):
        self._pay_bank(e["player"], e["resources"])
        self._discarded(e["player"])

    def _discarded(self, color):
        owed = self._state["pendingAction"]["players"]
        del owed[color]
        if not owed:
            self._state["pendingAction"] = None
            self._robber_due = True   # if the seat that rolled has left, its turn's end comes next

    def _playerLeft(self, e):
        s, color = self._state, e["player"]
        self._pay_bank(color, e.get("resources", {}))
        s["leftPlayers"].append(color)
        self._measure_roads()
        if color in ((s["pendingAction"] or {}).get("players") or {}):
            self._discarded(color)
        if s["isSetupPhase"] and s["currentPlayer"] == color:
            self._next_in_setup()

    def _gameWon(self, e):
        self._state["winner"] = e["player"]

    # -- building

    def _settle(self, color, v):
        self._built[v] = (color, 1)
        self._state["board"]["settlements"].append({"vertex": v, "player": color})
        self._measure_roads()

    def _road(self, e):
        edge = edge_index(e["edge"])
        self._roads[edge] = e["player"]
        self._state["board"]["roads"].append({"edge": edge, "player": e["player"]})
        self._measure_roads()

    def _roadBuilt(self, e):
        self._pay_bank(e["player"], COSTS["roadBuilt"])
        self._road(e)

    def _settlementBuilt(self, e):
        self._pay_bank(e["player"], COSTS["settlementBuilt"])
        self._settle(e["player"], vertex_index(e["vertex"]))

    def _cityBuilt(self, e):
        self._pay_bank(e["player"], COSTS["cityBuilt"])
        v, board = vertex_index(e["vertex"]), self._state["board"]
        self._built[v] = (e["player"], 2)
        board["settlements"] = [b for b in board["settlements"] if b["vertex"] != v]
        board["cities"].append({"vertex": v, "player": e["player"]})

    def _longestRoadAwarded(self, e):
        self._state["longestRoadPlayer"] = e.get("player")

    def _measure_roads(self):
        for color in self.order:
            if color not in self._state["leftPlayers"]:
                self._players[color]["longestRoadLength"] = self._longest_road(color)

    def _longest_road(self, color) -> int:
        mine = {e for e, c in self._roads.items() if c == color}

        def walk(v, used):
            best = len(used)
            for e in VERTEX_EDGES[v]:
                if e in mine and e not in used:
                    a, b = EDGES[e]
                    to = b if v == a else a
                    if self._built.get(to, (color,))[0] != color:   # another's building ends the road there
                        best = max(best, len(used) + 1)
                    else:
                        best = max(best, walk(to, used | {e}))
            return best
        return max((walk(v, frozenset()) for v in {v for e in mine for v in EDGES[e]}), default=0)

    # -- development cards

    def _devCardBought(self, e):
        self._pay_bank(e["player"], COSTS["devCardBought"])
        self._state["devCardDeck"]["remaining"] -= 1
        p = self._players[e["player"]]
        if e["player"] == self.color:
            _add(p["devCards"], {e["card"]: 1})
            _add(p["devCardsBoughtThisTurn"], {e["card"]: 1})
        else:
            p["devCardCount"] += 1

    def _play(self, e):
        p, card = self._players[e["player"]], {PLAYED[e["type"]]: 1}
        if e["player"] == self.color:
            _add(p["devCards"], card, -1)
        else:
            p["devCardCount"] -= 1
        _add(p["playedDevCards"], card)
        self._state["playedDevCardThisTurn"] = True

    def _knightPlayed(self, e):
        self._play(e)
        self._players[e["player"]]["knightsPlayed"] += 1
        self._back_to_turn()
        if "hex" in e:
            self._move_robber(e)

    def _largestArmyAwarded(self, e):
        self._state["largestArmyPlayer"] = e.get("player")

    def _roadBuildingPlayed(self, e):
        self._play(e)
        left = self.config["maxRoads"] - sum(c == e["player"] for c in self._roads.values())
        self._state["pendingAction"] = {"type": "placeFreeRoad", "remaining": min(2, left)}

    def _freeRoadPlaced(self, e):
        self._road(e)
        pending, color = self._state["pendingAction"], e["player"]
        pending["remaining"] -= 1
        # A second road with no piece left, or nowhere to go, is lost
        if (pending["remaining"] <= 0 or sum(c == color for c in self._roads.values()) >= self.config["maxRoads"]
                or not self._can_build_road(color)):
            self._back_to_turn()

    def _yearOfPlentyPlayed(self, e):
        self._play(e)
        for r in e["resources"]:
            self._take_from_bank(e["player"], {r: 1})

    def _monopolyPlayed(self, e):
        self._play(e)
        r, taken = e["resource"], e.get("collected", {})
        for color, n in taken.items():
            self._gain(color, {r: n}, -1)
        at = RESOURCES.index(r)   # the others hold none of it now
        self._keep((w, q) for w, q in self._worlds.items()
                   if not any(hand[at] for c, hand in zip(self.order, w) if c != e["player"]))
        self._gain(e["player"], {r: sum(taken.values())} if taken else {})

    # -- the robber

    def _robberMoved(self, e):
        self._state["pendingAction"] = None
        self._move_robber(e)

    def _move_robber(self, e):
        s, where = self._state, hex_index(e["hex"])
        s["board"]["robberHex"] = where
        targets = {self._built[v][0] for v in HEX_VERTICES[where] if v in self._built} - {e["player"]}
        targets = [c for c in self.order if c in targets and self._hand_size(c)]   # who has left holds nothing
        if targets:
            s["pendingAction"] = {"type": "stealFromPlayer", "hex": where, "targets": targets}

    def _resourceStolen(self, e):
        thief, target = e["player"], e["target"]
        if "resource" in e:
            self._gain(target, {e["resource"]: 1}, -1)
            self._gain(thief, {e["resource"]: 1})
        else:
            self._players[target]["handSize"] -= 1
            self._players[thief]["handSize"] += 1
            a, b = self.order.index(target), self.order.index(thief)

            def after():
                for w, q in self._worlds.items():
                    size = sum(w[a])
                    for r, n in enumerate(w[a]):
                        if n:
                            hands = list(w)
                            hands[a] = tuple(m - (i == r) for i, m in enumerate(w[a]))
                            hands[b] = tuple(m + (i == r) for i, m in enumerate(w[b]))
                            yield tuple(hands), q * n / size
            self._keep(after())
        self._back_to_turn()

    def _nothingToSteal(self, e):
        self._back_to_turn()

    def _back_to_turn(self):
        """A card played before the roll hands back to the roll."""
        self._state["pendingAction"] = None if self._state["dice"] else {"type": "rollDice"}

    def _robber_can_move(self) -> bool:
        s = self._state
        shown = dict.fromkeys(self.order, 0)
        for color, worth in self._built.values():
            shown[color] += worth
        for holder in (s["longestRoadPlayer"], s["largestArmyPlayer"]):
            if holder:
                shown[holder] += 2
        friendly = self.config["robberMode"] == "friendly"
        return any(h != s["board"]["robberHex"] and not (friendly and any(
            v in self._built and shown[self._built[v][0]] <= 2 for v in HEX_VERTICES[h])) for h in self._tiles)

    def _can_build_road(self, color) -> bool:
        for edge, ends in enumerate(EDGES):
            if edge not in self._roads:
                for v in ends:
                    owner = self._built.get(v, (None,))[0]
                    if owner == color or owner is None and any(self._roads.get(e) == color for e in VERTEX_EDGES[v]):
                        return True
        return False

    # -- trades

    def _trade(self, e) -> dict:
        return [t for t in self._state["trades"] if t["tradeId"] == e["tradeId"]][0]

    def _tradeProposed(self, e):
        s, p = self._state, self._players[e["player"]]
        self._holds(e["player"], e["offering"])
        s["trades"].append({"tradeId": e["tradeId"], "proposer": e["player"], "offering": dict(e["offering"]),
                            "requesting": dict(e["requesting"]), "accepting": [], "rejected": [],
                            "counterTo": e.get("counterTo"),
                            **{k: True for k in ("offeringAny", "requestingAny") if e.get(k)}})
        s["nextTradeId"] = e["tradeId"] + 1
        s["tradesProposedThisTurn"] += 1
        if "offersLeft" in p:
            p["offersLeft"] -= 1

    def _answer(self, e, to: str | None):
        t = self._trade(e)
        for answers in ("accepting", "rejected"):
            t[answers] = [c for c in t[answers] if c != e["player"]] + [e["player"]] * (answers == to)
        return t

    def _tradeAccepted(self, e):
        self._holds(e["player"], self._answer(e, "accepting")["requesting"])

    def _tradeRejected(self, e):
        self._answer(e, "rejected")

    def _tradeAnswerWithdrawn(self, e):
        self._answer(e, None)

    def _tradeCancelled(self, e):
        self._state["trades"] = [t for t in self._state["trades"] if t["tradeId"] != e["tradeId"]]

    def _tradeExecuted(self, e):
        self._state["trades"] = []
        for color, gives, gets in ((e["player"], e["offering"], e["requesting"]),
                                   (e["partner"], e["requesting"], e["offering"])):
            self._gain(color, gives, -1)
            self._gain(color, gets)

    def _bankTradeExecuted(self, e):
        self._pay_bank(e["player"], e["offering"])
        self._take_from_bank(e["player"], e["requesting"])


_DECK = [0, 0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1]   # the 36 cards of the balanced dice, by total


def _compare(path: str, here, there, out: list[str]) -> None:
    if isinstance(here, dict) and isinstance(there, dict):
        for k in sorted({*here, *there}):
            if k in ("tiles", "ports") and k not in there:
                continue   # GET /state has them only during the setup
            if k not in here or k not in there:
                out.append(f"{path}.{k}: only {'there' if k in there else 'here'}")
            else:
                _compare(f"{path}.{k}", here[k], there[k], out)
    elif path.endswith(".targets"):   # in no particular order
        if sorted(here) != sorted(there):
            out.append(f"{path}: {here} here, {there} there")
    elif here != there:
        out.append(f"{path}: {json.dumps(here)} here, {json.dumps(there)} there")


# ---------------------------------------------------------------------------
# With stream.py: the games of a bot, one after the other
# ---------------------------------------------------------------------------

def _get(path: str, api_key: str, api: str):
    request = urllib.request.Request(api + path, headers={"Authorization": f"Bearer {api_key}"})
    for wait in (1, 2, 5, 10, None):
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                return json.load(response)
        except (OSError, http.client.HTTPException, ValueError):   # ValueError: cut off in the middle
            if wait is None:
                raise
            time.sleep(wait)


def follow(api_key: str, api: str = API) -> Iterator[tuple[dict | None, Game | None]]:
    """Each update of `stream.updates` with the game it brings up to date; (None, None) while the bot
    is in no game. Give a Game the events of your own moves and it may be ahead of the updates."""
    from stream import updates

    game = None
    for update in updates(api_key, api):
        if update is None:
            yield None, None
            continue
        if game is None or game.id != update["game_id"]:
            at = f"/games/{update['game_id']}"
            game = Game(_get(at + "/state", api_key, api), _get(at + "/board", api_key, api))
        try:
            game.apply(update["events"])
        except MissingEvents:
            game.apply(_get(f"/games/{game.id}/events?after={game.seq}", api_key, api)["events"])
        game.over = update["status"] != "active"
        yield update, game
