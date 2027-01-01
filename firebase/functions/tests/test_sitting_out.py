"""A bot that goes on making offers after its last one is not matched for a while
(services/sitting_out.py).

Needs Flask (firebase/functions/requirements.txt); skipped without it. Run
from the repository root:
    python3 -m unittest discover -s firebase/functions/tests -t firebase/functions
"""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

import config as cfg
from tests import test_matchmaker
from tests.test_bots_api import _FakeDb, _import_main, flask, nobody_counted

START = datetime.fromisoformat(cfg.SITTING_OUT_FROM)


class _Increment(int):
    pass


class _Ref:
    """A document at a path, with what settling and counting do to it."""
    def __init__(self, docs, path):
        self.docs, self.path = docs, path

    def collection(self, name):
        return _Ref(self.docs, f"{self.path}/{name}".strip("/"))

    document = collection

    def get(self):
        data = self.docs.get(self.path)
        return mock.Mock(exists=data is not None, to_dict=lambda: data and dict(data))

    def set(self, data, merge=False):
        assert merge
        doc = self.docs.setdefault(self.path, {})
        for k, v in data.items():
            doc[k] = doc.get(k, 0) + v if isinstance(v, _Increment) else v

    def update(self, data):
        self.docs[self.path].update(data)


@unittest.skipIf(flask is None, "Flask is not installed")
class SittingOut(unittest.TestCase):
    def setUp(self):
        self.main = _import_main()
        self.so = self.main.sitting_out
        self.now = START + timedelta(hours=5)
        self.docs = {f"bots/{b}": {"name": b} for b in "abcd"}
        self.db = _Ref(self.docs, "")
        for patcher in (mock.patch.object(self.so, "_now", lambda: self.now),
                        mock.patch.object(self.so, "firestore", mock.Mock(Increment=_Increment)),
                        mock.patch("builtins.print")):
            patcher.start()
            self.addCleanup(patcher.stop)

    def game(self, refused, mode="4p", began=START):
        """A game that ends now, in which each of these bots was refused so many offers."""
        for bot, n in refused.items():
            for _ in range(n):
                self.so.count(self.db, "g", bot)
        self.so.settle(self.db, "g", {"mode": mode, "createdAt": began.isoformat(),
                                      "players": [{"botId": b, "name": b} for b in "abcd"]})
        self.docs.pop("games/g/private/refusedOffers", None)

    def hours(self, bot="a"):
        at = self.so.until(self.docs[f"bots/{bot}"])
        return at and (datetime.fromisoformat(at) - self.now).total_seconds() / 3600

    def test_only_a_bot_refused_often_enough(self):
        self.game({"a": cfg.REFUSED_OFFERS, "b": cfg.REFUSED_OFFERS - 1})
        self.assertEqual([self.hours(b) for b in "abcd"], [1, None, None, None])
        self.now += timedelta(hours=1)
        self.assertIsNone(self.hours())

    def test_twice_as_long_each_time_in_a_row_up_to_a_day(self):
        took = []
        for _ in range(7):
            self.game({"a": 60})
            took.append(self.hours())
            self.now += timedelta(hours=took[-1])
        self.assertEqual(took, [1, 2, 4, 8, 16, 24, 24])
        self.game({"a": 3})   # afresh
        self.assertIsNone(self.hours())
        self.game({"a": 60})
        self.assertEqual(self.hours(), 1)

    def test_games_from_before_it_starts_are_only_counted(self):
        self.game({"a": 500}, began=START - timedelta(seconds=1))
        self.assertEqual(self.docs["bots/a"], {"name": "a"})

    def test_a_failure_stops_neither_an_answer_nor_a_finished_game(self):
        broken = mock.Mock()
        broken.collection.side_effect = RuntimeError("down")
        self.so.count(broken, "g", "a")
        self.so.settle(broken, "g", {"mode": "4p", "createdAt": START.isoformat(), "players": []})

    def test_the_warning_says_when_it_starts_until_it_has(self):
        self.assertNotIn("UTC", self.so.warning())
        self.now = START - timedelta(hours=1)
        self.assertIn("from 2027-01-03 20:00 UTC, a bot refused this 50 times", self.so.warning())

    def test_the_queue_says_why_and_until_when(self):
        db = _FakeDb()
        with mock.patch.object(self.main, "_get_db", return_value=db):
            self.main._known_keys.clear()
            nobody_counted(self.main)
            client = self.main.app.test_client()
            made = client.post("/api/bots", json={"name": "keen", "mode": "4p"}).get_json()
            bot, auth = made["bot"]["id"], {"Authorization": f"Bearer {made['api_key']}"}
            join = lambda: client.post("/api/queue/join", json={"mode": "4p"}, headers=auth)  # noqa: E731
            me = lambda: client.get("/api/bots/me", headers=auth).get_json()["sits_out_until"]  # noqa: E731
            self.assertIsNone(me())
            until = (self.now + timedelta(minutes=30)).isoformat()
            db.data["bots"][bot]["sitsOutUntil"] = until
            r = join()
            self.assertEqual((r.status_code, r.headers["Retry-After"]), (429, "1801"))
            self.assertIn(f"until {until[:16].replace('T', ' ')} UTC", r.get_json()["detail"])
            self.assertEqual(me(), until)
            self.assertFalse(db.data.get("queue"))
            self.now += timedelta(minutes=31)
            self.assertIsNone(me())
            self.assertEqual(join().status_code, 200)


class Matchmaking(test_matchmaker.MatchmakerCase):
    def test_one_that_sits_out_keeps_its_place_and_is_passed_over(self):
        out = datetime.now(timezone.utc) + timedelta(hours=1)
        self.bots("4p", dict.fromkeys("abcde", 1500.0), a={"sitsOutUntil": out.isoformat()})
        self.join("4p", *"abcd")
        self.assertEqual(self.match("4p"), [])
        self.join("4p", "e")
        self.match("4p")
        self.assertEqual([sorted(t) for t in self.tables], [["b", "c", "d", "e"]])
        self.assertEqual(self.queued(), ["a"])
        self.bot("a")["sitsOutUntil"] = (out - timedelta(hours=2)).isoformat()
        self.join("4p", *"bcd")
        self.match("4p")
        self.assertEqual(sorted(self.tables[1]), ["a", "b", "c", "d"])


if __name__ == "__main__":
    unittest.main()
