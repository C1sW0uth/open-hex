"""Bots that go on making offers after their last one: each is refused, but still
costs the server a request and its reads. One refused cfg.REFUSED_OFFERS times
in a game plays that game to its end, then sits out: the matchmaker passes it
over, for an hour the first time and twice as long each time in a row, up to a
day. A game with fewer starts it afresh.

They are counted in the game's private document `refusedOffers`, {bot id: how
many}, as the servers share nothing else. It is not the state's document, which
every move of the game writes. A bot's document has `sitsOutUntil` and `sitOuts`,
how many in a row; the website shows the first.

Games that begin before cfg.SITTING_OUT_FROM are counted, and nobody sits out.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from firebase_admin import firestore

import config as cfg

GUIDE = "https://openhex.io/guide#sitting-out"
START = datetime.fromisoformat(cfg.SITTING_OUT_FROM)
RULE = (f"a bot refused this {cfg.REFUSED_OFFERS} times in one game sits out of matchmaking, "
        f"for {cfg.SIT_OUT_HOURS} hour the first time and up to {cfg.SIT_OUT_MOST_HOURS}")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _count_ref(db, game_id: str):
    return db.collection("games").document(game_id).collection("private").document("refusedOffers")


def warning() -> str:
    """What the answer to such an offer says besides."""
    start = "" if _now() >= START else f"In games that begin from {START:%Y-%m-%d %H:%M} UTC, "
    return f"Wait for your next turn to offer again. {start}{RULE if start else RULE[0].upper() + RULE[1:]}: {GUIDE}"


def count(db, game_id: str, bot_id: str) -> None:
    """One more offer refused. It never fails the answer."""
    try:
        _count_ref(db, game_id).set({bot_id: firestore.Increment(1)}, merge=True)
    except Exception as e:
        print(f"Failed to count a refused offer of {bot_id} in game {game_id}: {e!r}")


def settle(db, game_id: str, game: dict) -> None:
    """A game is over: who sits out for it, and who starts afresh. It never fails the move that ended it."""
    if game.get("mode") == "1v1":   # no offers there
        return
    try:
        snap = _count_ref(db, game_id).get()
        refused = snap.to_dict() if snap.exists else {}
        for p in game["players"]:
            n = refused.get(p["botId"], 0)
            over = n >= cfg.REFUSED_OFFERS
            if over:
                print(f"{p['name']} ({p['botId']}) was refused {n} offers after its last in game {game_id}")
            if datetime.fromisoformat(game["createdAt"]) < START:
                continue
            ref = db.collection("bots").document(p["botId"])
            before = (ref.get().to_dict() or {}).get("sitOuts", 0)
            if over:
                hours = min(cfg.SIT_OUT_HOURS * 2 ** before, cfg.SIT_OUT_MOST_HOURS)
                ref.update({"sitOuts": before + 1, "sitsOutUntil": (_now() + timedelta(hours=hours)).isoformat()})
            elif before:
                ref.update({"sitOuts": 0})
    except Exception as e:
        print(f"Failed to settle the refused offers of game {game_id}: {e!r}")


def until(bot: dict | None) -> str | None:
    """When a bot, by its document, may be matched again; None if it may now."""
    at = (bot or {}).get("sitsOutUntil")
    return at if at and datetime.fromisoformat(at) > _now() else None


def seconds_left(at: str) -> int:
    return int((datetime.fromisoformat(at) - _now()).total_seconds()) + 1
