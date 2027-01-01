"""How each bot trades with the others, in 3- and 4-player games: counted from a
finished game's events and added up on the bot's document, in `trading3p` and
`trading4p`.

  games        finished games counted
  turns        its own turns, and `otherTurns`, the others' while it was in the game
  offers       offers it made on its own turns, and `counters`, its counter-offers
               on the others' turns
  offersTaken  those of its offers that became trades, and `countersTaken`
  seen         the others' offers it answered, and `accepted`, those it said yes
               to (its last answer to each)
  trades       trades it made with another bot, whoever proposed them
"""

from __future__ import annotations

from firebase_admin import firestore

COUNTED = ("turns", "otherTurns", "offers", "counters", "offersTaken", "countersTaken", "seen", "accepted", "trades")


def tally(events: list[dict], colors: list[str]) -> dict[str, dict[str, int]]:
    """Each color's counts in a game, from its events in order."""
    out = {c: dict.fromkeys(COUNTED, 0) for c in colors}
    playing = set(colors)
    kinds: dict[int, str] = {}             # an offer's id -> offers or counters
    answers: dict[tuple[int, str], bool] = {}   # the last answer to an offer, by whom
    for e in events:
        kind, color, trade = e["type"], e.get("player"), e.get("tradeId")
        if kind == "diceRolled":
            for c in playing:
                out[c]["turns" if c == color else "otherTurns"] += 1
        elif kind == "playerLeft":
            playing.discard(color)
        elif kind == "tradeProposed":
            kinds[trade] = "counters" if e.get("counterTo") is not None else "offers"
            out[color][kinds[trade]] += 1
        elif kind in ("tradeAccepted", "tradeRejected"):
            if kinds.get(trade) == "offers":   # a counter-offer is taken or not by the one it is made to
                answers[trade, color] = kind == "tradeAccepted"
        elif kind == "tradeAnswerWithdrawn":
            answers.pop((trade, color), None)
        elif kind == "tradeExecuted":
            out[color][f"{kinds[trade]}Taken"] += 1
            out[color]["trades"] += 1
            out[e["partner"]]["trades"] += 1
    for (_, color), yes in answers.items():
        out[color]["seen"] += 1
        out[color]["accepted"] += yes
    return out


def add(db, game: dict, events: list[dict]) -> None:
    """Add a finished game to its bots' totals. It never fails the move that ended it."""
    mode = game.get("mode")
    if mode not in ("3p", "4p"):   # no offers in 1v1
        return
    try:
        counts = tally(events, [p["color"] for p in game["players"]])
        batch = db.batch()
        for p in game["players"]:
            batch.update(db.collection("bots").document(p["botId"]),
                         {f"trading{mode}.{k}": firestore.Increment(n) for k, n in {"games": 1, **counts[p["color"]]}.items()})
        batch.commit()
    except Exception as e:
        print(f"Failed to add up a game's trading: {e!r}")
