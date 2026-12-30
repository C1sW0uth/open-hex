/** Follow a bot's games on the OpenHex event stream. For Node 18 and later, with nothing to install.

    for await (const update of updates(apiKey)) {
      if (!update) ...                    // in no game: POST /queue/join
      else if (update.your_move) ...      // choose, POST /actions
    }

`null` comes as it starts, then every 30 seconds or so, for as long as the bot
is in no game. Any other update is an object (https://openhex.io/guide#event-stream):
`game_id`, `status`, `your_color`, `your_move`, `events` and more. `updates`
never ends, and `events` never skips or repeats one: it signs in again when
the hour is up, connects again when the network fails, and asks the API for
what the stream missed. When the stream can't say how the bot's game stands,
it asks the API every 5 seconds instead. It can give the latest update once
more, with no events. The same as stream.py. */

export const API = 'https://openhex.io/api'
const TIMES = {
  silence: 45000,   // without a word, even that all is quiet: the connection is lost
  quiet: 15000,     // without news, before a game is looked at
  ask: 5000,        // between looks at a game the stream can't tell of: as often as the API lets a bot ask
  stream: 60000,    // of those, before the stream is tried again; a connection that lasts this long was a good one
  wait: 1000,       // before the first try to connect again; it doubles, up to 30 times this
}
const QUIET = Symbol('the stream says only that it is alive')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** The updates in a message, each a JSON text, however deep they are. */
function * texts(data) {
  if (typeof data === 'string') yield data
  else if (data) for (const value of Object.values(data)) yield * texts(value)
}

/** What the stream sends, until the sign-in ends. */
async function * messages(url, silence) {
  const stop = new AbortController()
  const timely = async promise => {
    const timer = setTimeout(() => stop.abort(new Error('the stream fell silent')), silence)
    try { return await promise } finally { clearTimeout(timer) }
  }
  try {
    const response = await timely(fetch(url, { headers: { Accept: 'text/event-stream' }, signal: stop.signal }))
    if (!response.ok) throw new Error(`the stream says HTTP ${response.status}`)
    const reader = response.body.getReader(), decoder = new TextDecoder()
    for (let text = '', kind = ''; ;) {
      const { value, done } = await timely(reader.read())
      if (done) return
      const lines = (text + decoder.decode(value, { stream: true })).split('\n')
      text = lines.pop()
      for (const line of lines) {
        const at = line.indexOf(': '), field = line.slice(0, at), said = line.slice(at + 2).trim()
        if (field === 'event') kind = said
        else if (field !== 'data') continue
        else if (kind === 'put' || kind === 'patch') yield JSON.parse(said).data
        else if (kind === 'keep-alive') yield QUIET
        else if (kind === 'cancel' || kind === 'auth_revoked') return
      }
    }
  } finally {
    stop.abort()
  }
}

/** What the bot has been told of its games so far. */
class Bot {
  latest = null         // the last update of its latest game
  given = new Map()     // game id -> the last event given
  told = new Map()      // game id -> the last event the stream itself has told of
  over = new Set()

  constructor(api, apiKey, times) { Object.assign(this, { api, apiKey, times }) }

  get playing() { return this.latest?.status === 'active' }

  /** Whether the stream knows less of the bot's game than the API does. */
  get streamIsBehind() {
    const id = this.latest?.game_id
    return this.playing && (this.told.get(id) ?? -2) < this.given.get(id)
  }

  async call(method, path) {
    const response = await fetch(this.api + path, { method, headers: { Authorization: `Bearer ${this.apiKey}` }, signal: AbortSignal.timeout(15000) })
    if (!response.ok) throw Object.assign(new Error(`${method} ${path}: HTTP ${response.status}`), { status: response.status, path })
    return response.json()
  }

  /** What is new in these updates: one for each game, with every event since the last. */
  async * take(found) {
    const games = new Map()
    for (const u of found) games.set(u.game_id, [...(games.get(u.game_id) ?? []), u])
    const later = (a, b) => (b.seq - a.seq || (b.status !== 'active') - (a.status !== 'active')) > 0 ? b : a
    // The game the bot is in comes last, after one whose end is still there
    const newest = [...games.values()].map(us => us.reduce(later)).sort((a, b) => (a.status === 'active') - (b.status === 'active')
      || (a.action_deadline ?? '').localeCompare(b.action_deadline ?? ''))
    for (const u of newest) {
      const id = u.game_id, last = this.given.get(id) ?? -1
      if (u.seq < last || this.over.has(id)) continue   // it came late: a newer one has been given
      const events = new Map(games.get(id).flatMap(x => x.events).map(e => [e.seq, e]))
      const wanted = Array.from({ length: u.seq - last }, (_, i) => last + 1 + i)
      if (wanted.some(seq => !events.has(seq))) {
        for (const e of (await this.call('GET', `/games/${id}/events?after=${last}`)).events) events.set(e.seq, e)
      }
      const update = { ...u, events: wanted.map(seq => events.get(seq)) }
      this.given.set(id, u.seq)
      if (u.status !== 'active') this.over.add(id)
      if (u.status === 'active' || !this.playing || this.latest.game_id === id) this.latest = update
      yield update
    }
  }

  /** The bot's game as the API has it, if that is news. */
  async * ask() {
    let id = this.latest?.game_id
    if (!this.playing) {
      const games = await this.call('GET', '/games?status=active')
      if (!games.length) return
      id = games[0].id
    }
    const { game, state, your_color: me, seq } = await this.call('GET', `/games/${id}/state`)
    const owed = state.pendingAction?.players ? Object.keys(state.pendingAction.players) : [game.current_player_color]
    const left = game.status === 'active' && (state.leftPlayers ?? []).includes(me)
    const { current_player_color, turn_number, action_deadline, winner } = game
    const update = {
      game_id: id, status: left ? 'left' : game.status, your_color: me, your_move: game.status === 'active' && !left && owed.includes(me),
      seq, events: [], current_player_color, turn_number, action_deadline, winner,
    }
    if (!this.given.has(id)) Object.assign(update, { mode: game.mode, players: game.players })
    else if (seq === this.given.get(id) && update.status === 'active' && !update.your_move) return
    yield * this.take([update])
  }

  /** In the stream's place: ask again and again, for this long or until the bot is in no game. */
  async * poll(ms) {
    for (const end = Date.now() + ms; ;) {
      try {
        yield * this.ask()
        if (!this.playing) {
          yield null
          return
        }
      } catch { /* asked again below, or by the next poll */ }
      if (Date.now() + this.times.ask > end) return
      await sleep(this.times.ask)
    }
  }
}

/** Every update of the bot's games from now on, its current game's events so far first, and null while it is in no game. */
export async function * updates(apiKey, api = API, times = {}) {
  times = { ...TIMES, ...times }
  const bot = new Bot(api, apiKey, times)
  for (let wait = times.wait, said = ''; ; wait = Math.min(2 * wait, 30 * times.wait)) {
    const started = Date.now()
    try {
      let first = true, heard = started
      for await (const data of messages((await bot.call('POST', '/stream')).url, times.silence)) {
        if (data !== QUIET) {
          heard = Date.now()
          const found = [...texts(data)].map(text => JSON.parse(text))
          for (const u of found) bot.told.set(u.game_id, Math.max(u.seq, bot.told.get(u.game_id) ?? -1))
          yield * bot.take(found)
        }
        if (first || data === QUIET) {
          // The update that matters may be the one that was lost, or the stream may not have the game at all
          if (!bot.playing || Date.now() - heard >= times.quiet) yield * bot.ask()
          if (bot.streamIsBehind) {
            yield * bot.poll(times.stream)
            break
          }
          if (!bot.playing) yield null
        }
        first = false
        said = ''
      }
    } catch (e) {
      if (e.status === 401 && e.path === '/stream') throw e   // the API key is wrong
      if (said !== e.message) console.log(`  Stream: ${said = e.message}. Asking the API until it is back.`)
    }
    // Here too when the hour's sign-in has ended
    if (Date.now() - started >= times.stream) wait = times.wait
    const again = Date.now() + wait
    yield * bot.poll(wait)
    await sleep(Math.max(0, again - Date.now()))
  }
}
