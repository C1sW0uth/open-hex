/* Match state: folds a game's events into what a spectator can see. No drawing here.
   Live games hide stolen cards and bought dev cards; `unknown` counts those. */
const RES = ["wood", "brick", "sheep", "wheat", "ore"];
const TERRAIN = { forest: "wood", hills: "brick", pasture: "sheep", fields: "wheat", mountains: "ore" };
const vkey = (v) => `${v.x},${v.y},${v.z}`;

// offers: {bank, more}, in a game with a limit on offers
const offerRule = (config) => (config?.offerBank == null ? null : { bank: config.offerBank, more: config.offerIncrement ?? 1 });
function newState(order, board, offers = null) {
  const players = {};
  for (const c of order) players[c] = {
    color: c, hand: {}, unknown: 0, dev: {}, devUnknown: 0, played: {}, knights: 0, road: 0, vp: 0, hiddenVp: 0,
    longestRoad: false, largestArmy: false, left: false, offers: offers ? offers.bank : null,
  };
  // setup: the seats still to place, first to last and back again
  return { players, order, more: offers?.more || 0, setup: [...order, ...[...order].reverse()], roads: [], buildings: [], robber: board.robber || null, turn: 0, dice: null, current: order[0], winner: null };
}

const give = (p, res) => { for (const [r, n] of Object.entries(res || {})) p.hand[r] = (p.hand[r] || 0) + n; };
function take(p, res) {
  for (const [r, n] of Object.entries(res || {})) {
    const known = Math.min(p.hand[r] || 0, n);
    p.hand[r] = (p.hand[r] || 0) - known;
    p.unknown = Math.max(0, p.unknown - (n - known));
  }
}
const known = (p) => RES.reduce((s, r) => s + (p.hand[r] || 0), 0);
const handSize = (p) => known(p) + p.unknown;
const devSize = (p) => Object.values(p.dev).reduce((s, n) => s + n, 0) + p.devUnknown;
const DECK = { knight: 14, victoryPoint: 5, roadBuilding: 2, yearOfPlenty: 2, monopoly: 2 };
function spendDev(p, card) {
  p.played[card] = (p.played[card] || 0) + 1;
  if (p.dev[card] > 0) p.dev[card]--;
  else p.devUnknown = Math.max(0, p.devUnknown - 1);
}

// The longest trail of a player's roads; an opponent's building cuts it
function roadLength(state, color) {
  const mine = state.roads.filter((r) => r.player === color);
  const cut = new Set(state.buildings.filter((b) => b.player !== color).map((b) => b.at));
  const at = {};
  mine.forEach((r, i) => { for (const v of [r.a, r.b]) (at[v] = at[v] || []).push(i); });
  const used = new Set();
  const walk = (v) => {
    if (used.size && cut.has(v)) return 0;
    let best = 0;
    for (const i of at[v] || []) {
      if (used.has(i)) continue;
      used.add(i);
      best = Math.max(best, 1 + walk(mine[i].a === v ? mine[i].b : mine[i].a));
      used.delete(i);
    }
    return best;
  };
  return Math.max(0, ...Object.keys(at).map(walk));
}

// Whose turn follows c's; a seat that left has none
const nextSeat = (s, c) => { const i = s.order.indexOf(c); return [...s.order.slice(i + 1), ...s.order.slice(0, i + 1)].find((q) => !s.players[q].left) || s.current; };
function nextPlacer(s) {
  do s.setup.shift(); while (s.setup.length && s.players[s.setup[0]].left);
  s.current = s.setup[0] || s.order.find((c) => !s.players[c].left) || s.current;
  if (!s.setup.length) beginTurn(s);
}
// Each turn begins with some more offers
function beginTurn(s) { const p = s.players[s.current]; if (p.offers != null) p.offers += s.more; }

function applyEvent(s, ev) {
  const p = s.players[ev.player];
  const award = (flag) => {
    for (const q of Object.values(s.players)) if (q[flag]) { q[flag] = false; q.vp -= 2; }
    if (p) { p[flag] = true; p.vp += 2; }
  };
  switch (ev.type) {
    case "setupSettlementPlaced":
    case "settlementBuilt":
      s.buildings.push({ at: vkey(ev.vertex), v: ev.vertex, player: ev.player, city: false });
      p.vp++;
      if (ev.type === "settlementBuilt") take(p, { wood: 1, brick: 1, sheep: 1, wheat: 1 });
      for (const q of s.order) s.players[q].road = roadLength(s, q);
      break;
    case "setupRoadPlaced":
    case "roadBuilt":
    case "freeRoadPlaced": {
      const [a, b] = ev.vertices;
      s.roads.push({ a: vkey(a), b: vkey(b), va: a, vb: b, player: ev.player });
      if (ev.type === "roadBuilt") take(p, { wood: 1, brick: 1 });
      p.road = roadLength(s, ev.player);
      if (ev.type === "setupRoadPlaced") nextPlacer(s);
      break;
    }
    case "cityBuilt": {
      const b = s.buildings.find((x) => x.at === vkey(ev.vertex));
      if (b) b.city = true;
      p.vp++;
      take(p, { wheat: 2, ore: 3 });
      break;
    }
    case "setupResourcesGranted": give(p, ev.resources); break;
    case "resourcesProduced":
      for (const [c, res] of Object.entries(ev.production || {})) if (s.players[c]) give(s.players[c], res);
      break;
    case "diceRolled": s.dice = [ev.die1, ev.die2]; s.current = ev.player; s.turn ||= 1; break;
    case "turnEnded": {
      s.turn = (ev.turnNumber || s.turn) + 1; // the event carries the turn that ended
      s.current = nextSeat(s, ev.player);
      beginTurn(s);
      break;
    }
    case "tradeProposed": if (p.offers != null) p.offers = Math.max(0, p.offers - 1); break;
    case "devCardBought":
      take(p, { wheat: 1, ore: 1, sheep: 1 });
      if (ev.card) p.dev[ev.card] = (p.dev[ev.card] || 0) + 1; else p.devUnknown++;
      p.hiddenVp = p.dev.victoryPoint || 0;
      break;
    case "knightPlayed":
      spendDev(p, "knight"); p.knights++;
      if (ev.location) s.robber = ev.location;
      break;
    case "robberMoved": if (ev.location) s.robber = ev.location; break;
    case "roadBuildingPlayed": spendDev(p, "roadBuilding"); break;
    case "yearOfPlentyPlayed": {
      spendDev(p, "yearOfPlenty");
      if (Array.isArray(ev.resources)) for (const r of ev.resources) give(p, { [r]: 1 });
      else give(p, ev.resources);
      break;
    }
    case "monopolyPlayed":
      spendDev(p, "monopoly");
      for (const [c, n] of Object.entries(ev.collected || {})) {
        take(s.players[c], { [ev.resource]: n });
        give(p, { [ev.resource]: n });
      }
      break;
    case "resourceStolen": {
      const t = s.players[ev.target];
      if (!t) break;
      const kinds = RES.filter((r) => t.hand[r] > 0);
      const card = ev.resource || (kinds.length === 1 && !t.unknown ? kinds[0] : null);
      if (card) { take(t, { [card]: 1 }); give(p, { [card]: 1 }); }
      else { // any one of the target's cards is gone: of each kind it surely still holds all but one
        const left = Math.max(0, handSize(t) - 1);
        for (const r of kinds) t.hand[r]--;
        t.unknown = left - known(t);
        p.unknown++;
      }
      break;
    }
    case "resourcesDiscarded": take(p, ev.resources); break;
    case "bankTradeExecuted": take(p, ev.offering); give(p, ev.requesting); break;
    case "tradeExecuted":
      take(p, ev.offering); give(p, ev.requesting);
      if (s.players[ev.partner]) { take(s.players[ev.partner], ev.requesting); give(s.players[ev.partner], ev.offering); }
      break;
    case "playerLeft": if (p) { p.hand = {}; p.unknown = 0; p.left = true; if (s.setup.length && s.current === ev.player) nextPlacer(s); } break;
    case "longestRoadAwarded": award("longestRoad"); break;
    case "largestArmyAwarded": award("largestArmy"); break;
    case "gameWon": s.winner = ev.player; if (p && ev.victoryPoints) { p.vp = ev.victoryPoints; p.hiddenVp = 0; } break;
  }
}

/* What is left of the development cards. deck: still to be bought. hidden: bought and face down.
   by: of each kind, how many nobody has shown yet, in the deck or face down */
function devStock(s) {
  const all = Object.values(s.players), hidden = all.reduce((n, p) => n + p.devUnknown, 0), by = {};
  for (const [d, n] of Object.entries(DECK)) by[d] = Math.max(0, all.reduce((k, p) => k - (p.dev[d] || 0) - (p.played[d] || 0), n));
  return { by, hidden, deck: Math.max(0, Object.values(by).reduce((a, b) => a + b, 0) - hidden) };
}

/* What one bot could know: its own cards, and of the others only what was played in the open */
function asSeen(e, c) {
  if (e.type === "devCardBought" && e.player !== c && e.card) { const { card, ...rest } = e; return rest; }
  if (e.type === "resourceStolen" && e.player !== c && e.target !== c && e.resource) { const { resource, ...rest } = e; return rest; }
  return e;
}

// One side of an offer. A card of any kind is told apart from the cards named
const sideOf = (e, side) => (e[`${side}Any`] ? { ...e[side], any: 1 } : e[side] || {});

/* Every offer made in a stretch of moves, with the answers it got. last: the move that last changed it. shut: it no longer stands */
function offersOf(events, from, to) {
  const out = [], by = new Map();
  for (let i = from; i <= to; i++) {
    const e = events[i], o = by.get(e.tradeId);
    if (e.type === "tradeProposed") { const x = { i, last: i, id: e.tradeId, by: e.player, give: sideOf(e, "offering"), want: sideOf(e, "requesting"), counter: e.counterTo ?? null, said: {}, deal: null, shut: false }; by.set(e.tradeId, x); out.push(x); }
    else if (o && (e.type === "tradeAccepted" || e.type === "tradeRejected")) { o.said[e.player] = e.type === "tradeAccepted"; o.last = i; }
    else if (o && e.type === "tradeAnswerWithdrawn") { delete o.said[e.player]; o.last = i; }
    else if (o && e.type === "tradeExecuted") { o.deal = e.partner; o.shut = true; }
    else if (o && e.type === "tradeCancelled") o.shut = true;
  }
  return out;
}
// Asking and answering, which moves no cards. Offers follow each other without a break until something else happens
const TALK = /^trade(Proposed|Accepted|Rejected|AnswerWithdrawn|Cancelled)$/;
function talkFrom(events, i) { while (i > 0 && TALK.test(events[i - 1].type)) i--; return i; }
// The same offer made again and again is one offer, with its latest answers
function folded(offers) {
  const by = new Map();
  for (const o of offers) {
    const k = JSON.stringify([o.by, o.counter != null, [...RES, "any"].map((r) => [o.give[r] || 0, o.want[r] || 0])]), was = by.get(k);
    by.delete(k); // the latest offer comes last
    by.set(k, { ...o, n: (was?.n || 0) + 1 });
  }
  return [...by.values()];
}

// How long an event takes on screen at normal speed (ms); 0 is passed over silently
const PACE = {
  setupSettlementPlaced: 1000, setupRoadPlaced: 800, setupResourcesGranted: 1000, diceRolled: 1450, resourcesProduced: 1300,
  roadBuilt: 1150, freeRoadPlaced: 950, settlementBuilt: 1600, cityBuilt: 1600, devCardBought: 1250, knightPlayed: 2100,
  robberMoved: 1150, resourceStolen: 1100, monopolyPlayed: 2600, yearOfPlentyPlayed: 2100, roadBuildingPlayed: 1250,
  resourcesDiscarded: 950, bankTradeExecuted: 1350, tradeExecuted: 1200, longestRoadAwarded: 1800, largestArmyAwarded: 1800,
  playerLeft: 1500, gameWon: 1500, turnEnded: 380,
};
const COST = {
  roadBuilt: { wood: 1, brick: 1 }, settlementBuilt: { wood: 1, brick: 1, sheep: 1, wheat: 1 }, cityBuilt: { wheat: 2, ore: 3 },
  devCardBought: { sheep: 1, wheat: 1, ore: 1 },
};
if (typeof module !== "undefined") module.exports = { offerRule, newState, applyEvent, handSize, devSize, roadLength, devStock, asSeen, offersOf, folded, talkFrom, TALK };
