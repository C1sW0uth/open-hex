// Run by test_tracker.py: bots/tracker.mjs on the games it plays. A line for each step, on standard input.
import { createInterface } from 'node:readline'
import * as tracker from '../../../bots/tracker.mjs'

const games = {}, wrong = []
const close = (a, b) => Math.abs(a - b) < 1e-9
const map = pairs => new Map(pairs)
let n = 0
for await (const line of createInterface({ input: process.stdin })) {
  const q = JSON.parse(line)
  n++
  if (q.tables) {
    for (const k of ['HEXES', 'VERTICES', 'EDGES']) if (JSON.stringify(tracker[k]) !== JSON.stringify(q.tables[k])) wrong.push(k)
  } else if (q.board) {   // rare positions, on made-up boards
    const built = map(q.board.built), roads = map(q.board.roads), all = tracker.HEXES.map((_, i) => i)
    if (tracker.robberCanMove(q.board.robber, all, built, q.board.awards, 'friendly') !== q.robber) wrong.push(`${line}: robber`)
    for (const [c, room] of Object.entries(q.room)) if (tracker.canBuildRoad(c, built, roads) !== room) wrong.push(`${line}: room ${c}`)
    for (const [c, length] of Object.entries(q.lengths)) if (tracker.longestRoad(c, built, roads) !== length) wrong.push(`${line}: length ${c}`)
  } else {
    if (q.first) games[q.id] = new tracker.Game(q.first, q.first.state.board)
    const g = games[q.id]
    if (q.events.length > 1) {   // without the first none is taken, and with it all are
      let missed = false
      try { g.apply(q.events.slice(1)) } catch (e) { missed = e instanceof tracker.MissingEvents }
      if (!missed) wrong.push('a gap was not noticed')
      g.apply(q.events.slice(0, 1))
      if (g.seq !== q.events.at(-1).seq) wrong.push('events that came early were not kept')
    }
    g.apply(q.events)
    const found = g.differences(q.answer)
    if (`${g.toAct}` !== `${q.toAct}`) found.push(`to act: ${g.toAct}`)
    for (const [c, theirs] of Object.entries(q.hands)) {
      const mine = map(g.hands(c).map(h => [JSON.stringify(tracker.RESOURCES.map(r => h.cards[r] ?? 0)), h.p]))
      if (mine.size !== theirs.length || !theirs.every(([hand, p]) => close(mine.get(JSON.stringify(hand)) ?? -1, p))) found.push(`hands of ${c}`)
    }
    if (Object.entries(q.odds).some(([t, p]) => !close(g.diceOdds()[t], p))) found.push('dice odds')
    if (found.length) wrong.push(`${q.id} after ${JSON.stringify(q.events)}: ${found}`)
  }
  if (wrong.length) break
}
console.log(wrong.length ? `WRONG: ${wrong[0]}`.slice(0, 1500) : `OK ${n}`)
