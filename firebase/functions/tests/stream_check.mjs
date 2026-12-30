// Run by test_tracker.py: bots/stream.mjs and `follow` of bots/tracker.mjs against a server that loses, repeats and cuts off
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { updates } from '../../../bots/stream.mjs'

const FAST = { silence: 400, quiet: 10000, ask: 10, stream: 100, wait: 10 }
const update = (seq, seqs = [], more = {}) => ({ game_id: 'g', status: 'active', your_color: 'red', your_move: false, seq,
  events: seqs.map(s => ({ seq: s, event: { type: `e${s}` } })), current_player_color: 'blue', turn_number: 3, action_deadline: 'soon', winner: null, ...more })
const say = (kind, data) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`
const put = (...us) => say('put', { path: '/', data: us.length ? Object.fromEntries(us.map((u, i) => [`${i}`, JSON.stringify(u)])) : null })
const patch = u => say('patch', { path: '/g', data: { x: JSON.stringify(u) } })
const alive = say('keep-alive', null), ended = say('auth_revoked', 'credential is no longer valid')

/** The first n updates, each connection sending its texts and then, unless it is to stay open, ending. */
async function follow({ connections = [], record = 0, n, signIn = 200, game = null, open = false, times }) {
  const asked = []
  let opened = 0
  const server = http.createServer((q, r) => {
    if (q.url === '/listen') {
      r.writeHead(200)
      const sent = connections[opened++]
      for (const text of sent ?? []) r.write(text)
      return open && sent ? undefined : r.end()
    }
    asked.push(q.url)
    const answer = (status, body) => { r.writeHead(status); r.end(JSON.stringify(body)) }
    if (q.url === '/stream') return answer(signIn, { url: `${base}/listen` })
    const now = game && { id: 'g', status: 'active', current_player_color: 'blue', turn_number: 3, action_deadline: 'soon', winner: null, ...game }
    if (q.url === '/games?status=active') return answer(200, now?.status === 'active' ? [now] : [])
    if (q.url.endsWith('/state')) return answer(200, { game: now, state: game?.state ?? {}, your_color: 'red', seq: record - 1 })
    const after = +q.url.split('after=')[1]
    answer(200, { events: Array.from({ length: record }, (_, s) => ({ seq: s, event: { type: `e${s}` } })).filter(e => e.seq > after) })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`, got = [], log = console.log
  console.log = () => {}
  try {
    for await (const u of updates('key', base, { ...FAST, ...times })) if (got.push(u) === n) break
  } finally {
    console.log = log
    server.closeAllConnections()
    server.close()
  }
  return { got, asked, seqs: got.map(u => u && u.events.map(e => e.seq)) }
}

test('the game so far, then each move', async () => {
  const { got, seqs, asked } = await follow({ connections: [[put(update(-1), update(1, [0, 1], { your_move: true }), update(2, [2])),
    patch(update(3, [3], { your_move: true })), patch(update(4, [4]))]], n: 3 })
  assert.deepEqual(seqs, [[0, 1, 2], [3], [4]])
  assert.deepEqual(got.map(u => u.your_move), [false, true, false])   // the newest word counts
  assert.deepEqual(asked, ['/stream'])
})

test('events the stream missed are asked for', async () => {
  const { seqs, asked } = await follow({ connections: [[put(update(-1)), patch(update(0, [0])), patch(update(3, [3]))]], record: 5, n: 3 })
  assert.deepEqual(seqs, [[], [0], [1, 2, 3]])
  assert.deepEqual(asked, ['/stream', '/games/g/events?after=0'])
})

test('an update that comes late is left out', async () => {
  const { seqs } = await follow({ connections: [[patch(update(1, [1])), patch(update(0, [0], { your_move: true })), patch(update(2, [2]))]], record: 2, n: 2 })
  assert.deepEqual(seqs, [[0, 1], [2]])
})

test('connecting again repeats no event', async () => {
  for (const ending of [[ended], [say('cancel', null)], [], ['event: patch\ndata: {"path":"/']]) {
    const { seqs, asked } = await follow({ connections: [[put(update(0, [0])), ...ending], [put(update(1, [0, 1]))]], record: 1, game: {}, n: 2 })
    assert.deepEqual(seqs, [[0], [1]])
    assert.equal(asked.filter(p => p === '/stream').length, 2)
  }
})

test('a stream that falls silent is opened again', async () => {
  const { seqs } = await follow({ connections: [[put(update(0, [0]))], [put(update(1, [0, 1]))]], record: 1, game: {}, n: 2, open: true })
  assert.deepEqual(seqs, [[0], [1]])
})

test('a game gone quiet is looked at', async () => {
  const quiet = async game => (await follow({ connections: [[put(update(0, [0])), alive]], record: 2, n: 2, game, open: true, times: { quiet: 0 } })).got.at(-1)
  const u = await quiet({ current_player_color: 'red' })   // the update that said it was red's move was lost
  assert.deepEqual([u.your_move, u.seq, u.events.length], [true, 1, 1])
  assert.equal((await quiet({ state: { pendingAction: { type: 'discardResources', players: { red: 4 } } } })).your_move, true)
  assert.equal((await quiet({ status: 'completed' })).status, 'completed')
  assert.equal((await quiet({ state: { leftPlayers: ['red'] }, current_player_color: 'red' })).status, 'left')
})

test("a game's end is given once, and null while the bot is in no game", async () => {
  const over = put(update(0, [0]), update(0, [], { status: 'aborted' }))
  const { got } = await follow({ connections: [[over, alive], [over, alive]], n: 5 })
  assert.deepEqual(got.map(u => u && u.status), ['aborted', null, null, null, null])
  const next = await follow({ connections: [[put(), patch(update(0, [0], { game_id: 'h' }))]], n: 2 })
  assert.deepEqual(next.got.map(u => u && u.game_id), [null, 'h'])
})

test('without a stream the game is asked for', async () => {
  for (const signIn of [500, 501, 404]) {
    const { got } = await follow({ signIn, record: 3, game: { current_player_color: 'red' }, n: 2 })
    assert.deepEqual(got.map(u => [u.seq, u.your_move, u.events.length]), [[2, true, 3], [2, true, 0]])
  }
})

test("a wrong key is the caller's to fix", async () => {
  await assert.rejects(follow({ signIn: 401, n: 1 }), /401/)
})
