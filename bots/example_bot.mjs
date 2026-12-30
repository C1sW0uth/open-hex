#!/usr/bin/env node
/** A whole OpenHex bot on the game state accumulator. For Node 18 and later, with nothing to install.

    node example_bot.mjs <api-key> [mode]

Put it beside `stream.mjs` and `tracker.mjs`. It asks for the state once a game;
everything after that it knows from the events. Its play is simple on purpose:
replace `decide` with your own. */

import * as tracker from './tracker.mjs'

const { EDGES, HEX_VERTICES, RESOURCES, VERTEX_EDGES } = tracker
const API = process.env.OPENHEX_API ?? 'https://openhex.io/api'
const COSTS = {
  city: { wheat: 2, ore: 3 },
  settlement: { wood: 1, brick: 1, sheep: 1, wheat: 1 },
  road: { wood: 1, brick: 1 },
  card: { sheep: 1, wheat: 1, ore: 1 },
}
const [key, mode = '1v1'] = process.argv.slice(2)

/** For a bot that is timed, keep one connection open instead: https://openhex.io/guide#faster */
async function call(method, path, body) {
  const response = await fetch(API + path, {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  })
  if (!response.ok) throw Object.assign(new Error(`${method} ${path}: HTTP ${response.status}`), { status: response.status })
  return response.json()
}

// --- Choosing a move. `state` is what GET /state would say, kept by the tracker.
//     Places are used by index here, and an action may name them so in any case.

const random = list => list[Math.floor(Math.random() * list.length)]
const best = (list, worth) => list.reduce((a, b) => (worth(b) > worth(a) ? b : a))

function decide(state, me, refused) {
  const { board } = state, pending = state.pendingAction ?? {}, kind = pending.type
  const player = state.players.find(p => p.color === me)
  const hand = Object.fromEntries(RESOURCES.map(r => [r, player.hand[r] ?? 0]))
  const towns = board.settlements ?? [], cities = board.cities ?? []
  const built = new Map([...towns, ...cities].map(b => [tracker.vertexIndex(b.vertex), b.player]))
  const roads = new Map((board.roads ?? []).map(r => [tracker.edgeIndex(r.edge), r.player]))
  const tiles = new Map(board.tiles.map(t => [tracker.hexIndex(t.hex), t]))

  // How often a corner pays, in 36 rolls
  const worth = v => [...tiles].reduce((sum, [h, t]) => sum + (t.number && HEX_VERTICES[h].includes(v) ? 6 - Math.abs(7 - t.number) : 0), 0)
  const neighbors = v => VERTEX_EDGES[v].map(e => EDGES[e].find(w => w !== v))
  const free = VERTEX_EDGES.map((_, v) => v).filter(v => !built.has(v) && !neighbors(v).some(n => built.has(n)))
  const mine = [...built].filter(([, c]) => c === me).map(([v]) => v)
  const myRoads = [...roads].filter(([, c]) => c === me).map(([e]) => e)
  const network = new Set([...mine, ...myRoads.flatMap(e => EDGES[e]).filter(v => (built.get(v) ?? me) === me)])

  if (kind === 'placeInitialSettlement') return { type: kind, vertex: best(free, worth) }
  if (kind === 'placeInitialRoad') return { type: kind, edge: random(VERTEX_EDGES[tracker.vertexIndex(state.lastSetupSettlement)]) }
  if (kind === 'rollDice') return { type: kind }
  if (kind === 'discardResources') {
    const cards = RESOURCES.flatMap(r => Array(hand[r]).fill(r)), resources = {}
    for (let n = pending.players[me]; n > 0; n--) {
      const [card] = cards.splice(Math.floor(Math.random() * cards.length), 1)
      resources[card] = (resources[card] ?? 0) + 1
    }
    return { type: kind, resources }
  }
  if (kind === 'moveRobber') {
    const there = [...tiles.keys()].filter(h => h !== tracker.hexIndex(board.robberHex))
    const empty = there.filter(h => !HEX_VERTICES[h].some(v => built.has(v)))
    const others = there.filter(h => !HEX_VERTICES[h].some(v => mine.includes(v)))
    // The friendly robber leaves bots with few points alone: when a hex is refused, try an empty one, then any
    const from = !refused ? others : refused < 3 ? empty : there
    return { type: kind, hex: random(from.length ? from : there) }
  }
  if (kind === 'stealFromPlayer') return { type: kind, target: random(pending.targets) }

  if (!refused) {   // after a refusal, end the turn
    const can = what => Object.entries(COSTS[what]).every(([r, n]) => hand[r] >= n)
    const myTowns = towns.filter(b => b.player === me).map(b => tracker.vertexIndex(b.vertex))
    const spots = free.filter(v => VERTEX_EDGES[v].some(e => roads.get(e) === me))
    const ways = [...network].flatMap(v => VERTEX_EDGES[v]).filter(e => !roads.has(e))
    if (can('city') && myTowns.length && mine.length - myTowns.length < state.config.maxCities) {
      return { type: 'buildCity', vertex: best(myTowns, worth) }
    }
    if (can('settlement') && spots.length && myTowns.length < state.config.maxSettlements) {
      return { type: 'buildSettlement', vertex: best(spots, worth) }
    }
    if (can('road') && !spots.length && ways.length && myRoads.length < state.config.maxRoads) return { type: 'buildRoad', edge: random(ways) }
    if (can('card') && state.devCardDeck.remaining) return { type: 'buyDevCard' }
    const ports = board.ports.filter(p => EDGES[tracker.edgeIndex(p.edge)].some(v => mine.includes(v)))
    const rate = r => Math.min(4, ...ports.filter(p => !p.resource || p.resource === r).map(p => p.rate))
    const most = best(RESOURCES, r => hand[r] - rate(r)), least = best(RESOURCES, r => -hand[r])
    if (hand[most] > rate(most) && most !== least && state.bank[least]) {
      return { type: 'tradeWithBank', offering: { [most]: rate(most) }, requesting: { [least]: 1 } }
    }
  }
  return { type: 'endTurn' }
}

// --- Playing

/** Every move the game waits on this bot for, one after the other. */
async function takeTurn(game) {
  for (let refused = 0; game.yourMove && refused < 20;) {
    const start = Date.now(), action = decide(game.state, game.color, refused)
    const result = await call('POST', `/games/${game.id}/actions`, { action, duration_ms: Date.now() - start })
    if (!result.success) {
      refused++
      console.log('  refused:', JSON.stringify(action), result.error)
      continue
    }
    refused = 0
    try {
      game.apply(result.events)   // so the next move needn't wait for the stream
    } catch (e) {
      if (!(e instanceof tracker.MissingEvents)) throw e
      return                      // others did something first: the stream is about to say what
    }
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => call('POST', '/queue/leave', { mode }).catch(() => {}).finally(() => process.exit()))
}
for await (const [update, game] of tracker.follow(key, API)) {
  try {
    if (!update) await call('POST', '/queue/join', { mode })
    else if (game.over) console.log('game over:', update.status, update.winner?.name)
    else await takeTurn(game)
  } catch (e) {
    if (e.status !== 409) console.log('  ', e.message)   // 409: it is in the queue already. Else the next update tries again
  }
}
