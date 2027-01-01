"""How each bot trades, counted from a finished game's events (services/trade_stats.py).

Needs Flask (firebase/functions/requirements.txt); skipped without it. Run
from the repository root:
    python3 -m unittest discover -s firebase/functions/tests -t firebase/functions
"""

from __future__ import annotations

import unittest
from unittest import mock

from tests.test_bots_api import _import_main, flask


def ev(kind, player, trade=None, **more):
    return {"type": kind, "player": player, **({"tradeId": trade} if trade else {}), **more}


GAME = [
    ev("diceRolled", "red"),
    ev("tradeProposed", "red", 1), ev("tradeAccepted", "blue", 1), ev("tradeRejected", "white", 1),
    ev("tradeExecuted", "red", 1, partner="blue"),
    ev("tradeProposed", "red", 2), ev("tradeAccepted", "blue", 2), ev("tradeRejected", "blue", 2),   # changed its mind
    ev("tradeAccepted", "white", 2), ev("tradeAnswerWithdrawn", "white", 2),
    ev("tradeProposed", "white", 3, counterTo=2), ev("tradeProposed", "blue", 4, counterTo=2), ev("tradeRejected", "red", 4),
    ev("tradeExecuted", "white", 3, partner="red"),
    ev("bankTradeExecuted", "red"),
    ev("diceRolled", "blue"), ev("tradeProposed", "blue", 5), ev("tradeRejected", "red", 5), ev("playerLeft", "white"),
    ev("diceRolled", "red"),
]
WANT = {
    "red": dict(turns=2, otherTurns=1, offers=2, counters=0, offersTaken=1, countersTaken=0, seen=1, accepted=0, trades=2),
    "blue": dict(turns=1, otherTurns=2, offers=1, counters=1, offersTaken=0, countersTaken=0, seen=2, accepted=1, trades=1),
    "white": dict(turns=0, otherTurns=2, offers=0, counters=1, offersTaken=0, countersTaken=1, seen=1, accepted=0, trades=1),
}


@unittest.skipIf(flask is None, "Flask is not installed")
class TradeStats(unittest.TestCase):
    def setUp(self):
        self.gm = _import_main().replay_json.__globals__
        self.stats = self.gm["trade_stats"]

    def test_a_game(self):
        self.assertEqual(self.stats.tally(GAME, ["red", "blue", "white"]), WANT)

    def add(self, mode):
        db = mock.MagicMock()
        db.collection.return_value.document.side_effect = lambda bot: bot
        with mock.patch.object(self.stats, "firestore", mock.Mock(Increment=lambda n: n)):
            self.stats.add(db, {"mode": mode, "players": [{"botId": c[0], "color": c} for c in WANT]}, GAME)
        return {c.args[0]: c.args[1] for c in db.batch.return_value.update.call_args_list}

    def test_it_is_added_to_each_bots_totals(self):
        self.assertEqual(self.add("3p"), {c[0]: {"trading3p.games": 1, **{f"trading3p.{k}": n for k, n in w.items()}}
                                          for c, w in WANT.items()})
        self.assertEqual(self.add("1v1"), {})

    def test_a_failure_does_not_lose_the_replay(self):
        db, storage = mock.MagicMock(), mock.MagicMock()
        db.batch.side_effect = RuntimeError("down")
        game = {"mode": "4p", "players": [{"botId": "r", "color": "red"}]}
        db.collection.return_value.document.return_value.get.return_value = mock.Mock(exists=True, to_dict=lambda: game)
        with mock.patch.dict(self.gm, _get_db=lambda: db, gcs=storage, replay_json=lambda *a: {"events": GAME[:1]}), \
                mock.patch("builtins.print") as said:
            self.gm["_save_replay_to_gcs"]("g")
        said.assert_called_once()
        storage.Client.return_value.bucket.return_value.blob.return_value.upload_from_string.assert_called_once()


if __name__ == "__main__":
    unittest.main()
