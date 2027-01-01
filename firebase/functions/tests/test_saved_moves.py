"""A move and its events are saved together, a move Firestore aborts is tried
again, and on-demand matchmaking is only for the emulator.

Needs Flask (firebase/functions/requirements.txt); skipped without it. Run
from the repository root:
    python3 -m unittest discover -s firebase/functions/tests -t firebase/functions
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import unittest
from pathlib import Path
from unittest import mock

from openhex import Action, GameConfig, GameState, OpenHexEngine, PlayerColor, Resource, generate_standard_board, to_json

from openhex.state import DiceResult
from tests.test_bots_api import _import_main, flask
from tests.test_trading import main_phase


class _Snap:
    def __init__(self, ref, data):
        self.reference, self.exists, self._data = ref, data is not None, data

    def to_dict(self):
        return dict(self._data)


class _Ref:
    """A document or a collection, by path."""
    def __init__(self, db, path):
        self.db, self.path = db, path

    def collection(self, name):
        return _Ref(self.db, f"{self.path}/{name}".strip("/"))

    document = collection

    def get(self, transaction=None):
        return _Snap(self, self.db.docs.get(self.path))

    def add(self, data):
        self.db.docs[f"{self.path}/log"] = data


class _Db(_Ref):
    """Writes made in a transaction, kept in order; any other write to a game fails."""
    def __init__(self, docs):
        super().__init__(self, "")
        self.docs, self.wrote, self.asked = docs, {}, []

    def transaction(self):
        return self

    def get_all(self, refs, transaction=None):
        """They come in any order: here, the last first."""
        self.asked.append((sorted(ref.path for ref in refs), transaction))
        return iter([ref.get() for ref in reversed(refs)])

    def set(self, ref, data):
        self.wrote[ref.path] = data

    update = set


@unittest.skipIf(flask is None, "Flask is not installed")
class SavedMovesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.main = _import_main()
        cls.gm = cls.main.replay_json.__globals__

    def first_move(self, db_class=_Db, clock=None, **game):
        board = generate_standard_board(1)
        state = GameState.new_game(GameConfig(num_players=2), board, [PlayerColor.RED, PlayerColor.BLUE])
        db = db_class({
            "games/g": {"status": "active", "actionCount": 0, "nextEventSeq": 7,
                        "players": [{"botId": "a", "name": "A", "color": "red"},
                                    {"botId": "b", "name": "B", "color": "blue"}], **game},
            "games/g/private/state": {"seed": 1, "engineSeed": "s", "stateJson": json.dumps(to_json(state)),
                                      **({"clock": clock} if clock else {})},
        })
        v = board.tiles[0].location.vertices()[0]
        with mock.patch.dict(self.gm, _get_db=lambda: db):
            r = self.gm["process_action"]("g", "a", {"type": "placeInitialSettlement",
                                                     "vertex": {"x": v.x, "y": v.y, "z": v.z}})
        self.assertTrue(r["success"], r["error"])
        self.db = db
        return db.wrote, r

    def test_events_commit_with_the_state(self):
        wrote, r = self.first_move(privateEvents=True)
        self.assertEqual(set(wrote), {"games/g", "games/g/private/state",
                                      "games/g/events/00000007", "games/g/privateEvents/00000007"})
        self.assertEqual(wrote["games/g"]["nextEventSeq"], 8)
        self.assertEqual(wrote["games/g/private/state"]["seq"], 7)
        self.assertEqual([e["seq"] for e in r["events"]], [7])
        self.assertEqual(set(r), {"success", "events", "error"})

    def test_the_game_and_its_state_are_asked_for_together(self):
        both = ["games/g", "games/g/private/state"]
        self.first_move()
        self.assertEqual(self.db.asked, [(both, self.db)])   # in the move's transaction
        load_game = self.gm["load_game"]
        db = _Db({"games/g": {"status": "active"}})
        self.assertEqual(load_game("g", db), ({"status": "active"}, {}))   # a game from before the private document
        self.assertEqual(db.asked, [(both, None)])
        self.assertEqual(load_game("none", _Db({})), (None, {}))
        with mock.patch.dict(self.gm, _get_db=lambda: _Db({})):
            self.assertEqual(self.gm["process_action"]("none", "a", {"type": "endTurn"})["error"], "Game not found")

    def test_a_server_is_given_little_more_than_it_works_on(self):
        env = (Path(__file__).parents[1] / ".env").read_text()
        threads = int(re.search(r"^THREADS=(\d+)$", env, re.M)[1])
        # Another server starts at about 60% of it, with threads to spare
        self.assertLess(self.main.CONCURRENCY * 0.6, threads)
        self.assertLessEqual(self.main.CONCURRENCY, threads * 1.25)

    def test_the_state_says_the_last_event_in_it(self):
        self.main._known_keys["key"] = (float("inf"), {"botId": "a"})
        self.addCleanup(self.main._known_keys.clear)
        wrote, _ = self.first_move()
        players = [{"botId": "a", "name": "A", "color": "red"}, {"botId": "b", "name": "B", "color": "blue"}]
        docs = {"games/g": {"mode": "1v1", "status": "active", "players": players, "nextEventSeq": 9},
                "games/g/private/state": wrote["games/g/private/state"]}
        def seq():
            with mock.patch.object(self.main, "_get_db", return_value=_Db(docs)):
                return self.main.app.test_client().get(
                    "/api/games/g/state", headers={"Authorization": "Bearer key"}).get_json()["seq"]
        self.assertEqual(seq(), 7)   # its own, whatever the game's document says a moment later
        del docs["games/g/private/state"]["seq"]
        self.assertIsNone(seq())

    def test_the_public_copy_hides_what_the_private_one_holds(self):
        with mock.patch.dict(self.gm, public_event=lambda e, seats: {"type": e["type"]}):
            wrote, _ = self.first_move(privateEvents=True)
        full, shown = (json.loads(wrote[f"games/g/{c}/00000007"]["eventJson"]) for c in ("privateEvents", "events"))
        self.assertIn("vertex", full)
        self.assertEqual(shown, {"type": full["type"]})

    def test_a_game_that_saves_nothing_twice(self):
        wrote, _ = self.first_move(privateEvents=True, savedOnce=True)
        self.assertEqual(set(wrote), {"games/g", "games/g/private/state", "games/g/events/00000007"})
        saved = wrote["games/g/events/00000007"]
        self.assertEqual(json.loads(saved["actionJson"])["type"], "placeInitialSettlement")
        self.assertNotIn("hidden", saved)
        self.assertNotIn("games/g/actionLog/log", self.db.docs)

    def test_an_event_that_hides_something_keeps_its_private_copy(self):
        with mock.patch.dict(self.gm, public_event=lambda e, seats: {"type": e["type"]}):
            wrote, _ = self.first_move(privateEvents=True, savedOnce=True)
        full, shown = (wrote[f"games/g/{c}/00000007"] for c in ("privateEvents", "events"))
        self.assertIn("vertex", json.loads(full["eventJson"]))
        self.assertEqual((set(json.loads(shown["eventJson"])), shown["hidden"]), ({"type"}, True))

    def test_a_game_from_before_the_split_keeps_one_copy(self):
        wrote, _ = self.first_move()
        self.assertNotIn("games/g/privateEvents/00000007", wrote)
        self.assertIn("games/g/events/00000007", wrote)

    def offer(self, by="a", now="2026-12-31T20:00:00+00:00", standing=False, **action):
        """An offer of red ("a", whose turn it is) or a counter-offer, when nobody has offers left"""
        s = main_phase()
        if standing:
            s = OpenHexEngine().execute_action(s, Action(type="proposeTrade", player=PlayerColor.RED, offering={Resource.WOOD: 2},
                                                         requesting={Resource.ORE: 1})).state
        for p in s.players:
            p.offers_left = 0
        seats = [{"botId": b, "name": b, "color": p.color.value} for b, p in zip("abcd", s.players)]
        db = _Db({"games/g": {"status": "active", "actionCount": 0, "nextEventSeq": 7, "players": seats},
                  "games/g/private/state": {"seed": 1, "engineSeed": "s", "stateJson": json.dumps(to_json(s))}})
        with mock.patch.dict(self.gm, _get_db=lambda: db, _now_iso=lambda: now), \
                mock.patch.object(self.gm["sitting_out"], "count") as count:
            self.counted = count
            r = self.gm["process_action"]("g", by, {"type": "proposeTrade", "offering": {"wood": 1},
                                                    "requesting": {"ore": 1}, **action})
        return r, db

    def test_the_time_a_bot_took_as_the_server_sees_it(self):
        time = self.gm["_server_time"]
        act = lambda **k: mock.Mock(**{"trade_id": None, "counter_to": None, **k})  # noqa: E731
        clock = {"last": 900, "turn": 500, "moves": {"red": 100, "blue": 600, "white": 50}, "trades": {"7": 700}}
        for want, action, color, current in (
                (100, act(), "red", True),                     # since the last thing that happened
                (300, act(trade_id=7), "blue", False),         # an answer, since the offer
                (300, act(counter_to=7), "blue", False),
                (500, act(), "white", False),                  # a discard, since the roll
                (400, act(), "blue", False),                   # or its own last move
                (None, act(), "orange", False)):               # its first move
            self.assertEqual(time(clock, action, color, current, 1000), want)

    def test_a_finished_game_adds_the_servers_time_to_each_bots_record(self):
        wrote = {}

        class Row(_Ref):
            def update(ref, data):
                wrote[ref.path] = data

            def set(ref, data, merge=False):
                wrote[ref.path] = data
        db = _Db({"games/g": {
            "mode": "1v1", "winnerBotId": "a", "players": [{"botId": "a"}, {"botId": "b"}],
            "durationStats": {"a": {"totalMs": 5, "count": 1, "maxMs": 5, "serverMs": 900, "serverCount": 3, "serverMaxMs": 400, "turnMs": 800, "turns": 2, "turnMinMs": 300, "turnMaxMs": 500},
                              "b": {"totalMs": 5, "count": 1, "maxMs": 5}}}})   # nothing the server measured
        with mock.patch.object(_Ref, "update", Row.update, create=True), mock.patch.object(_Ref, "set", Row.set, create=True), \
                mock.patch.dict(self.gm, _get_db=lambda: db, firestore=mock.Mock(Increment=lambda n: ("+", n), Minimum=lambda n: ("min", n), Maximum=lambda n: ("max", n))):
            self.gm["_update_records"]("g")
        self.assertEqual([wrote["bots/a"][k + "1v1"] for k in ("turnMs", "turns", "turnMinMs", "turnMaxMs")],
                         [("+", 800), ("+", 2), ("min", 300), ("max", 500)])
        self.assertNotIn("turnMs1v1", wrote["bots/b"])

    def test_the_servers_time_is_saved_with_the_move(self):
        clock = {"last": 1000, "turn": 1000, "moves": {"red": 900}, "trades": {}}
        with mock.patch.dict(self.gm, _now_ms=mock.Mock(side_effect=[1250, 1300])):
            wrote, _ = self.first_move(clock=clock)
        self.assertEqual(wrote["games/g"]["durationStats"]["a"],
                         {"totalMs": 0, "count": 0, "maxMs": 0, "serverMs": 250, "serverCount": 1, "serverMaxMs": 250})
        self.assertEqual(wrote["games/g/private/state"]["clock"],
                         {"last": 1300, "turn": 1300, "moves": {"red": 1300}, "trades": {}})
        wrote, _ = self.first_move()   # a game that began without it
        self.assertEqual(wrote["games/g"]["durationStats"], {})
        self.assertNotIn("clock", wrote["games/g/private/state"])

    def test_the_time_of_a_turn_is_all_the_bots_moves_in_it(self):
        state = GameState.new_game(GameConfig(num_players=2), generate_standard_board(1), [PlayerColor.RED, PlayerColor.BLUE])
        state.is_setup_phase, state.turn_number, state.pending_action = False, 1, None
        clock = {"last": 1000, "turn": 1000, "moves": {"red": 900}, "trades": {}}
        db = _Db({"games/g": {"status": "active", "actionCount": 0, "nextEventSeq": 7, "durationStats": {},
                              "players": [{"botId": "a", "name": "A", "color": "red"}, {"botId": "b", "name": "B", "color": "blue"}]},
                  "games/g/private/state": {"seed": 1, "engineSeed": "s", "stateJson": json.dumps(to_json(state)), "clock": clock}})
        with mock.patch.dict(self.gm, _get_db=lambda: db, _now_ms=mock.Mock(side_effect=[1250, 1300])):
            r = self.gm["process_action"]("g", "a", {"type": "rollDice"})
        self.assertTrue(r["success"], r["error"])
        stats = db.wrote["games/g"]["durationStats"]["a"]
        self.assertEqual((stats["turnMs"], stats["turns"]), (250, 1))

    def test_the_fastest_and_slowest_turns_are_whole_ones(self):
        """Red's turn as the server sees it: `own` is its time so far, unknown where the server made a move of it."""
        def end_turn(stats, auto=False, **own):
            state = GameState.new_game(GameConfig(num_players=2), generate_standard_board(1), [PlayerColor.RED, PlayerColor.BLUE])
            state.is_setup_phase, state.turn_number, state.pending_action, state.dice = False, 1, None, DiceResult(1, 2)
            clock = {"last": 1000, "turn": 1000, "moves": {"red": 900}, "trades": {}, **own}
            db = _Db({"games/g": {"status": "active", "actionCount": 0, "nextEventSeq": 7, "durationStats": {"a": dict(stats)} if stats else {},
                                  "players": [{"botId": "a", "name": "A", "color": "red"}, {"botId": "b", "name": "B", "color": "blue"}]},
                      "games/g/private/state": {"seed": 1, "engineSeed": "s", "stateJson": json.dumps(to_json(state)), "clock": clock}})
            with mock.patch.dict(self.gm, _get_db=lambda: db, _now_ms=mock.Mock(side_effect=[1250, 1300])):
                r = self.gm["process_action"]("g", "a", {"type": "endTurn"}, auto=auto)
            self.assertTrue(r["success"], r["error"])
            self.assertEqual(db.wrote["games/g/private/state"]["clock"]["own"], 0)   # the next turn begins
            got = db.wrote["games/g"]["durationStats"].get("a", {})
            return got.get("turnMinMs"), got.get("turnMaxMs")
        before = {"totalMs": 0, "count": 0, "maxMs": 0, "turnMinMs": 500, "turnMaxMs": 900}
        self.assertEqual(end_turn(None, own=100), (350, 350))
        self.assertEqual(end_turn(before, own=100), (350, 900))
        self.assertEqual(end_turn(before, own=1000), (500, 1250))
        self.assertEqual(end_turn(before), (500, 900))                     # a part of it is unknown
        self.assertEqual(end_turn(before, auto=True, own=100), (500, 900))   # the server ended it

    def test_an_offer_past_the_last_one_is_not_logged_on_the_bots_own_turn(self):
        r, db = self.offer()
        self.assertIn("No offers left", r["error"])
        self.assertTrue(r["out_of_offers"])
        self.assertEqual((db.wrote, "games/g/actionLog/log" in db.docs), ({}, False))
        r, db = self.offer(by="b")   # no deadline ends another seat's
        self.assertNotIn("out_of_offers", r)
        self.assertIn("games/g/actionLog/log", db.docs)

    def test_every_offer_past_the_last_one_counts_and_no_other_refusal(self):
        for by, action in (("a", {}), ("b", {"counterTo": 1})):
            r, db = self.offer(by=by, standing=True, **action)
            self.counted.assert_called_once_with(db, "g", by)
            self.assertIn(self.gm["sitting_out"].GUIDE, r["error"])
        for by, action in (("a", {"requesting": {"gold": 1}}), ("b", {})):   # not a card; not its turn
            r, _ = self.offer(by=by, **action)
            self.assertFalse(r["success"])
            self.counted.assert_not_called()
            self.assertNotIn(self.gm["sitting_out"].GUIDE, r["error"])

    def test_any_cards_and_the_limit_start_together(self):
        early = "2026-12-31T19:59:59+00:00"
        r, _ = self.offer(now=early, requesting={}, requestingAny=True)
        self.assertIn("start at 2026-12-31T20:00", r["error"])
        r, _ = self.offer(requesting={}, requestingAny=True)
        self.assertIn("No offers left", r["error"])

    def aborted(self, times):
        """The first move, its read of the game aborted `times` times: what it saved, its answer, the waits"""
        aborted = self.gm["Aborted"]
        tries = []

        class Busy(_Db):
            def transaction(self):
                tries.append(1)
                return self

            def get_all(self, refs, transaction=None):
                if transaction is not None and len(tries) <= times:
                    raise aborted("409 Aborted due to cross-transaction contention")
                return super().get_all(refs, transaction)

        with mock.patch.object(self.gm["time"], "sleep") as sleep:
            try:
                wrote, r = self.first_move(db_class=Busy, privateEvents=True)
            finally:
                self.tries, self.waits = len(tries), [c.args[0] for c in sleep.call_args_list]
        return wrote, r

    def test_a_commit_the_library_gave_up_on_is_tried_again(self):
        gave_up = ValueError("Failed to commit transaction in 5 attempts.")
        gave_up.__cause__ = self.gm["Aborted"]("409")
        for error, tries in ((gave_up, 3), (ValueError("not a number"), 1)):
            transact = mock.Mock(side_effect=[error, error, "made"])
            with self.subTest(error=error), mock.patch.object(self.gm["time"], "sleep"), \
                    contextlib.suppress(ValueError):
                self.assertEqual(self.gm["_retry_aborted"](transact), "made")
            self.assertEqual(transact.call_count, tries)

    def test_an_aborted_move_is_tried_again(self):
        wrote, r = self.aborted(2)
        self.assertEqual(self.tries, 3)
        self.assertEqual([e["seq"] for e in r["events"]], [7])
        self.assertEqual(wrote["games/g"]["actionCount"], 1)
        self.assertEqual(len(self.waits), 2)
        self.assertLess(sum(self.waits), 0.3 + 1e-9)

    def test_a_move_is_not_tried_for_ever(self):
        with self.assertRaises(self.gm["Aborted"]):
            self.aborted(99)
        self.assertEqual(self.tries, 5)
        self.assertLessEqual(sum(self.waits), 1.5)

    def test_a_move_that_goes_through_is_made_once(self):
        self.aborted(0)
        self.assertEqual((self.tries, self.waits), (1, []))

    def test_matchmaking_on_demand_only_in_the_emulator(self):
        with mock.patch.object(self.main, "run_matchmaking", return_value=["g1"]) as run:
            post = lambda: self.main.app.test_client().post("/api/matchmaker/trigger")  # noqa: E731
            with mock.patch.dict(os.environ):
                os.environ.pop("FUNCTIONS_EMULATOR", None)
                self.assertEqual(post().status_code, 404)
                run.assert_not_called()
                os.environ["FUNCTIONS_EMULATOR"] = "true"
                self.assertEqual(post().get_json(), {"games_created": 1, "game_ids": ["g1"]})


if __name__ == "__main__":
    unittest.main()
