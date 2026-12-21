"""A finished game's replay (GET /api/games/<id>/replay), from the stored file
or put together from Firestore.

Needs Flask (firebase/functions/requirements.txt); skipped without it. Run
from the repository root:
    python3 -m unittest discover -s firebase/functions/tests -t firebase/functions
"""

from __future__ import annotations

import json
import unittest
from unittest import mock

from openhex import DiceMode, GameConfig, RobberMode, generate_standard_board, to_json

from tests.test_bots_api import _FakeDb, _import_main, flask

EVENTS = [
    {"type": "setupSettlementPlaced", "player": "red", "vertex": {"x": 0, "y": 2, "z": -1}},
    {"type": "diceRolled", "player": "red", "die1": 3, "die2": 4},
    {"type": "turnEnded", "player": "red", "turnNumber": 1},
]
EXTRA = {
    "gameId": "g1",
    "players": [{"botId": "b1", "name": "one", "color": "red", "seat": 0},
                {"botId": "b2", "name": "two", "color": "blue", "seat": 1}],
    "status": "aborted",
    "winnerBotId": "b2",
    "completedAt": "2026-12-15T06:38:08.337778+00:00",
    "durationStats": {"b1": {"totalMs": 371, "maxMs": 366, "count": 2}},
}


def game_doc(**changes):
    config = GameConfig(victory_points=15, discard_limit=9, num_players=2,
                        robber_mode=RobberMode.FRIENDLY, dice_mode=DiceMode.BALANCED)
    doc = {k: v for k, v in EXTRA.items() if k != "gameId"}
    return {**doc, "mode": "1v1", "nextEventSeq": len(EVENTS), "turnNumber": 2,
            "configJson": json.dumps(to_json(config)),
            "boardJson": json.dumps(to_json(generate_standard_board(1))),
            "turnOrderJson": json.dumps(["red", "blue"]), **changes}


class _Bucket:
    """A storage client, its bucket and its blobs in one: files by name."""
    def __init__(self):
        self.files = {}

    def bucket(self, name):
        return self

    def blob(self, name):
        blob = mock.Mock()
        blob.exists.side_effect = lambda: name in self.files
        blob.download_as_bytes.side_effect = lambda: self.files[name].encode()
        blob.upload_from_string.side_effect = lambda s, content_type: self.files.update({name: s})
        return blob


@unittest.skipIf(flask is None, "Flask is not installed")
class ReplayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.main = _import_main()
        cls.gm = cls.main.replay_json.__globals__   # the game_manager main.py imported

    def setUp(self):
        self.db, self.store, self.events = _FakeDb(), _Bucket(), list(EVENTS)
        docs = lambda *a, **k: [{"eventJson": json.dumps(e)} for e in self.events]  # noqa: E731
        storage = mock.Mock(Client=lambda: self.store)
        for patch in (mock.patch.object(self.main, "_get_db", return_value=self.db),
                      mock.patch.object(self.main, "gcs", storage),
                      mock.patch.dict(self.gm, _get_db=lambda: self.db, gcs=storage, event_docs=docs)):
            patch.start()
            self.addCleanup(patch.stop)

    def put(self, **changes):
        self.db.collection("games").document("g1").set(game_doc(**changes))

    def get(self, game_id="g1"):
        return self.main.app.test_client().get(f"/api/games/{game_id}/replay")

    def test_without_a_stored_file_nothing_is_missing(self):
        self.put()
        r = self.get()
        self.assertEqual((r.status_code, r.mimetype), (200, "application/json"))
        body = r.get_json()
        self.assertEqual({k: body.get(k) for k in EXTRA}, EXTRA)
        self.assertEqual((body["turnOrder"], body["events"]), (["red", "blue"], EVENTS))

    def test_the_stored_file_and_the_fallback_are_the_same_replay(self):
        for changes in ({}, {"status": "completed"}, {"durationStats": {}}):
            with self.subTest(changes=changes):
                self.store.files.clear()
                self.put(**changes)
                built = self.get().get_json()
                self.gm["_save_replay_to_gcs"]("g1")
                self.assertEqual(list(self.store.files), ["replays/g1.json"])
                self.events = []   # the file is served as it is
                self.assertEqual(self.get().get_json(), built)
                self.events = list(EVENTS)

    def test_storage_failing_falls_back(self):
        self.put()
        with mock.patch.object(self.main.gcs, "Client", side_effect=RuntimeError):
            self.assertEqual(self.get().get_json()["players"], EXTRA["players"])

    def test_a_finished_replay_may_be_kept(self):
        self.put()
        self.assertEqual(self.get().headers["Cache-Control"], "public, max-age=86400")
        self.gm["_save_replay_to_gcs"]("g1")
        self.assertEqual(self.get().headers["Cache-Control"], "public, max-age=86400")

    def test_a_replay_still_being_written_is_not_kept(self):
        self.put()
        self.events.pop()
        r = self.get()
        self.assertEqual(r.status_code, 200)
        self.assertNotIn("Cache-Control", r.headers)

    def test_refusals_are_not_kept(self):
        self.put(status="active")
        for game_id, status in (("g1", 400), ("nope", 404)):
            with self.subTest(game_id=game_id):
                r = self.get(game_id)
                self.assertEqual(r.status_code, status)
                self.assertNotIn("Cache-Control", r.headers)


if __name__ == "__main__":
    unittest.main()
