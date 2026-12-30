#!/usr/bin/env python3
"""A whole OpenHex bot on the game state accumulator. Standard library only.

    python example_bot.py <api-key> [mode]

Put it beside `stream.py` and `tracker.py`. It asks for the state once a game;
everything after that it knows from the events. Its play is simple on purpose:
replace `decide` with your own.
"""

import json
import os
import random
import sys
import time
import urllib.error
import urllib.request

import tracker
from tracker import COSTS, EDGES, HEX_VERTICES, RESOURCES, VERTEX_EDGES, MissingEvents

API = os.environ.get("OPENHEX_API", "https://openhex.io/api")


def call(method: str, path: str, key: str, body=None):
    """For a bot that is timed, keep one connection open instead: https://openhex.io/guide#faster"""
    request = urllib.request.Request(API + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


# ---------------------------------------------------------------------------
# Choosing a move. `state` is what GET /state would say, kept by the tracker.
# Places are used by index here, and an action may name them so in any case.
# ---------------------------------------------------------------------------

def decide(state: dict, me: str, refused: int) -> dict:
    board, pending = state["board"], state["pendingAction"] or {}
    player = next(p for p in state["players"] if p["color"] == me)
    hand = {r: player["hand"].get(r, 0) for r in RESOURCES}
    built = {tracker.vertex_index(b["vertex"]): b["player"] for b in board.get("settlements", []) + board.get("cities", [])}
    roads = {tracker.edge_index(r["edge"]): r["player"] for r in board.get("roads", [])}
    tiles = {tracker.hex_index(t["hex"]): t for t in board["tiles"]}

    def worth(vertex):   # how often it pays, in 36 rolls
        return sum(6 - abs(7 - t["number"]) for h, t in tiles.items() if vertex in HEX_VERTICES[h] and t.get("number"))

    def neighbors(vertex):
        return [v for e in VERTEX_EDGES[vertex] for v in EDGES[e] if v != vertex]

    free = [v for v in range(54) if v not in built and not any(n in built for n in neighbors(v))]
    mine = [v for v, color in built.items() if color == me]
    network = set(mine) | {v for e, color in roads.items() if color == me for v in EDGES[e] if built.get(v, me) == me}
    kind = pending.get("type")

    if kind == "placeInitialSettlement":
        return {"type": kind, "vertex": max(free, key=worth)}
    if kind == "placeInitialRoad":
        return {"type": kind, "edge": random.choice(VERTEX_EDGES[tracker.vertex_index(state["lastSetupSettlement"])])}
    if kind == "rollDice":
        return {"type": "rollDice"}
    if kind == "discardResources":
        cards = random.sample([r for r in RESOURCES for _ in range(hand[r])], pending["players"][me])
        return {"type": kind, "resources": {r: cards.count(r) for r in set(cards)}}
    if kind == "moveRobber":
        there = [h for h in tiles if h != tracker.hex_index(board["robberHex"])]
        empty = [h for h in there if not any(v in built for v in HEX_VERTICES[h])]
        others = [h for h in there if not any(v in mine for v in HEX_VERTICES[h])]
        # The friendly robber leaves bots with few points alone: when a hex is refused, try an empty one, then any
        return {"type": kind, "hex": random.choice((others if not refused else empty if refused < 3 else there) or there)}
    if kind == "stealFromPlayer":
        return {"type": kind, "target": random.choice(pending["targets"])}

    if not refused:   # after a refusal, end the turn
        can = lambda what: all(hand[r] >= n for r, n in COSTS[what].items())   # noqa: E731
        counts = [sum(b["player"] == me for b in board.get(k, [])) for k in ("settlements", "cities")]
        towns = [tracker.vertex_index(b["vertex"]) for b in board.get("settlements", []) if b["player"] == me]
        spots = [v for v in free if v in network and any(roads.get(e) == me for e in VERTEX_EDGES[v])]
        if can("cityBuilt") and towns and counts[1] < state["config"]["maxCities"]:
            return {"type": "buildCity", "vertex": max(towns, key=worth)}
        if can("settlementBuilt") and spots and counts[0] < state["config"]["maxSettlements"]:
            return {"type": "buildSettlement", "vertex": max(spots, key=worth)}
        ways = [e for v in network for e in VERTEX_EDGES[v] if e not in roads]
        if can("roadBuilt") and not spots and ways and sum(c == me for c in roads.values()) < state["config"]["maxRoads"]:
            return {"type": "buildRoad", "edge": random.choice(ways)}
        if can("devCardBought") and state["devCardDeck"]["remaining"]:
            return {"type": "buyDevCard"}
        ports = [p for p in board["ports"] if any(v in mine for v in EDGES[tracker.edge_index(p["edge"])])]
        rate = {r: min([4] + [p["rate"] for p in ports if p.get("resource") in (None, r)]) for r in RESOURCES}
        most, least = max(RESOURCES, key=lambda r: hand[r] - rate[r]), min(RESOURCES, key=hand.get)
        if hand[most] > rate[most] and most != least and state["bank"].get(least):
            return {"type": "tradeWithBank", "offering": {most: rate[most]}, "requesting": {least: 1}}
    return {"type": "endTurn"}


# ---------------------------------------------------------------------------
# Playing
# ---------------------------------------------------------------------------

def take_turn(game: tracker.Game, key: str) -> None:
    """Every move the game waits on this bot for, one after the other."""
    refused = 0
    while game.your_move and refused < 20:
        start = time.monotonic()
        action = decide(game.state, game.color, refused)
        result = call("POST", f"/games/{game.id}/actions", key,
                      {"action": action, "duration_ms": int(1000 * (time.monotonic() - start))})
        if not result["success"]:
            refused += 1
            print("  refused:", action, result.get("error"), flush=True)
            continue
        refused = 0
        try:
            game.apply(result["events"])   # so the next move needn't wait for the stream
        except MissingEvents:
            return                         # others did something first: the stream is about to say what


def main():
    key, mode = sys.argv[1], (sys.argv[2:] or ["1v1"])[0]
    try:
        for update, game in tracker.follow(key, API):
            try:
                if update is None:
                    call("POST", "/queue/join", key, {"mode": mode})
                elif game.over:
                    print("game over:", update["status"], (update["winner"] or {}).get("name"), flush=True)
                else:
                    take_turn(game, key)
            except urllib.error.HTTPError as e:
                if e.code != 409:   # 409: it is in the queue already
                    print("  ", e, flush=True)
            except OSError as e:    # the network: the next update tries again
                print("  ", e, flush=True)
    finally:
        call("POST", "/queue/leave", key, {"mode": mode})


if __name__ == "__main__":
    main()
