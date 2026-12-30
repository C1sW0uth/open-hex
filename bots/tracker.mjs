/** Keep an OpenHex game's state from its events. For Node and browsers, with nothing to install.

    import { Game, MissingEvents } from './tracker.mjs'

    const game = new Game(state, board)   // the answers of GET /games/{id}/state and /games/{id}/board
    game.apply(update.events)             // from the stream, the game's first event on
    game.state                            // what GET /state would say now
    game.yourMove                         // whether the game waits on you

So a bot asks for the state once a game, not once a move. With `stream.mjs`
beside this file, `follow` does that part:

    for await (const [update, game] of follow(apiKey)) {
      if (!update) ...                    // in no game: POST /queue/join
      while (game?.yourMove) {
        const result = ...                // choose from game.state, POST /actions
        if (!result.success) break
        try {
          game.apply(result.events)       // your next move needn't wait for the stream
        } catch (e) {
          if (!(e instanceof MissingEvents)) throw e
          break                           // others did something first: the stream is about to say what
        }
      }
    }

example_bot.mjs is a whole bot that does this.

`state` is the API's, field by field, in your bot's coordinate format, and
always has the tiles and ports, which GET /state leaves out after the setup.
It is rebuilt from the first event, so give `apply` all of them; it skips
those it has had. When a move is refused, or to try this beside your own code,
`game.differences(answer of GET /state)` says where the two disagree.

It also knows what the state doesn't say: `game.hands('red')` gives the hands
another seat may hold, [{ p: 0.5, cards: { wood: 2, ore: 1 } }, ...]. With two
players there is one. With more, a robber's catch between two others is hidden,
and each card it may have been is followed until something rules it out.

The same as tracker.py, and tested on the same games. https://openhex.io/accumulator has more. */

export const RESOURCES = ['wood', 'brick', 'sheep', 'wheat', 'ore']
const COSTS = {
  road: { wood: 1, brick: 1 },
  settlement: { wood: 1, brick: 1, sheep: 1, wheat: 1 },
  city: { wheat: 2, ore: 3 },
  devCard: { sheep: 1, wheat: 1, ore: 1 },
}
const MOST_HANDS = 5000   // kept at once: past this the least likely are dropped
const DECK = [0, 0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1]   // the 36 cards of the balanced dice, by total

// --- The board's places by index (https://openhex.io/coordinates)

export const HEXES = [[0, 0, 0],
  [1, -1, 0], [1, 0, -1], [0, 1, -1], [-1, 1, 0], [-1, 0, 1], [0, -1, 1],
  [2, -2, 0], [2, -1, -1], [2, 0, -2], [1, 1, -2], [0, 2, -2], [-1, 2, -1],
  [-2, 2, 0], [-2, 1, 1], [-2, 0, 2], [-1, -1, 2], [0, -2, 2], [1, -2, 1]]
const CORNERS = [[1, 0, 1], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1]]   // of a hex, clockwise from the north
const add = (p, q) => [p[0] + q[0], p[1] + q[1], p[2] + q[2]]
const total = p => p[0] + p[1] + p[2]
export const VERTICES = [...new Map(HEXES.flatMap(h => CORNERS.map(c => add(h, c))).map(v => [`${v}`, v])).values()]
  .sort((a, b) => total(a) - total(b) || a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
const HEX = new Map(HEXES.map((h, i) => [`${h}`, i]))
const VERTEX = new Map(VERTICES.map((v, i) => [`${v}`, i]))
export const EDGES = VERTICES.filter(v => total(v) === 1).flatMap(v =>
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(d => VERTEX.get(`${add(v, d)}`)).filter(w => w !== undefined).map(w => [VERTEX.get(`${v}`), w]))
const EDGE = new Map(EDGES.map((e, i) => [`${e}`, i]))
export const HEX_VERTICES = HEXES.map(h => CORNERS.map(c => VERTEX.get(`${add(h, c)}`)))
export const VERTEX_EDGES = VERTICES.map((_, v) => EDGES.flatMap((e, i) => (e.includes(v) ? [i] : [])))

const xyz = ([x, y, z]) => ({ x, y, z })
const key = p => `${p.x},${p.y},${p.z}`
export const hexIndex = place => (typeof place === 'number' ? place : HEX.get(key(place)))
export const vertexIndex = place => (typeof place === 'number' ? place : VERTEX.get(key(place)))
export const edgeIndex = place => (typeof place === 'number' ? place : EDGE.get(`${place.map(vertexIndex).sort((a, b) => a - b)}`))

// ---

/** Events were skipped: get those after `game.seq` from GET /games/{id}/events?after={seq}. */
export class MissingEvents extends Error {}

const sum = cards => Object.values(cards).reduce((a, b) => a + b, 0)

/** Zeros are left out, as the API does. */
function put(cards, more, times = 1) {
  for (const [card, n] of Object.entries(more)) {
    cards[card] = (cards[card] ?? 0) + n * times
    if (!cards[card]) delete cards[card]
  }
}

/** One game as one seat may see it. `answer` is what GET /state said, at any point of the game: the seat, the rules
    and the seating are read from it. `board` is what GET /board said. */
export class Game {
  #tiles
  #built = new Map()     // vertex -> [color, 1 for a settlement or 2 for a city]
  #roads = new Map()     // edge -> color
  #ahead = new Map()     // seq -> an event that came before one still missing
  #robberDue = false     // the robber is to be moved, if the friendly robber leaves it a hex
  #dice = []             // balanced dice: how many cards the deck has of each total
  #worlds                // what the seats may hold: each possibility is every seat's five counts in a row, with its probability
  #state
  #players

  constructor(answer, board) {
    const said = answer.state
    this.id = answer.game.id
    this.color = answer.your_color
    this.config = said.config
    this.order = said.turnOrder
    this.indices = typeof said.board.robberHex === 'number'   // the bot's coordinate format
    this.seq = -1        // the last event applied
    this.over = false    // set it when an update's status is no longer "active"
    board = board.board ?? board
    const tiles = board.tiles.map(t => ({ ...t, hex: hexIndex(t.hex) }))
    const ports = board.ports.map(p => ({ ...p, edge: edgeIndex(p.edge) }))
    const bank = this.config.offerBank
    this.#tiles = tiles.map(t => t.hex)
    this.#worlds = [{ cards: Array(5 * this.order.length).fill(0), p: 1 }]
    this.#state = {
      config: this.config,
      board: { tiles, ports, robberHex: tiles.find(t => t.terrain === 'desert').hex, settlements: [], cities: [], roads: [] },
      bank: Object.fromEntries(RESOURCES.map(r => [r, 19])),
      devCardDeck: { remaining: 25 },
      players: this.order.map(color => ({
        color, hand: {}, devCards: {}, devCardsBoughtThisTurn: {}, playedDevCards: {}, knightsPlayed: 0, longestRoadLength: 0,
        ...(bank == null ? {} : { offersLeft: bank }), ...(color === this.color ? {} : { handSize: 0, devCardCount: 0 }),
      })),
      currentPlayer: this.order[0], turnOrder: this.order, turnNumber: 0, isSetupPhase: true,
      dice: null, pendingAction: { type: 'placeInitialSettlement' }, playedDevCardThisTurn: false,
      trades: [], tradesProposedThisTurn: 0, longestRoadPlayer: null, largestArmyPlayer: null,
      winner: null, nextTradeId: 1, leftPlayers: [], setupRound: 1, setupIndex: 0, setupPlacedSettlement: false,
      ...(this.config.diceMode === 'balanced' ? { balancedDice: { remaining: 0 } } : {}),
    }
    this.#players = Object.fromEntries(this.#state.players.map(p => [p.color, p]))
  }

  // --- What a bot reads

  /** The `state` of GET /state, with the tiles and ports. Yours to change. */
  get state() {
    this.#settleRobber()
    const s = structuredClone(this.#state)
    const { board, pendingAction: pending } = s
    for (const kind of ['settlements', 'cities', 'roads']) if (!board[kind].length) delete board[kind]
    if (!this.indices) {
      const vertex = i => xyz(VERTICES[i])
      for (const t of board.tiles) t.hex = xyz(HEXES[t.hex])
      for (const r of [...board.ports, ...(board.roads ?? [])]) r.edge = EDGES[r.edge].map(vertex)
      for (const b of [...(board.settlements ?? []), ...(board.cities ?? [])]) b.vertex = vertex(b.vertex)
      board.robberHex = xyz(HEXES[board.robberHex])
      if (pending?.hex !== undefined) pending.hex = xyz(HEXES[pending.hex])
      if ('lastSetupSettlement' in s) s.lastSetupSettlement = vertex(s.lastSetupSettlement)
    }
    return s
  }

  /** The seats the game waits on: those that must discard, otherwise the current player. */
  get toAct() {
    if (this.over || this.#state.winner) return []
    const owed = this.#state.pendingAction?.players
    return owed ? Object.keys(owed) : [this.#state.currentPlayer]
  }

  get yourMove() {
    return this.toAct.includes(this.color) && !this.#state.leftPlayers.includes(this.color)
  }

  /** What this seat may hold, the likeliest first. */
  hands(color) {
    const at = 5 * this.order.indexOf(color), found = new Map()
    for (const { cards, p } of this.#worlds) {
      const hand = cards.slice(at, at + 5), known = found.get(`${hand}`)
      if (known) known.p += p
      else found.set(`${hand}`, { p, cards: Object.fromEntries(RESOURCES.map((r, i) => [r, hand[i]]).filter(([, n]) => n)) })
    }
    return [...found.values()].sort((a, b) => b.p - a.p)
  }

  /** The chance of each total on the deck as it stands, before the balanced dice weigh recent rolls and sevens
      (SPEC, "Balanced dice"); with random dice, the usual ones. */
  diceOdds() {
    const left = this.#dice.reduce((a, b) => a + b, 0), cards = left >= 13 ? this.#dice : DECK
    return Object.fromEntries(cards.map((n, t) => [t, n / (left >= 13 ? left : 36)]).slice(2))
  }

  /** Where GET /state says otherwise. Empty: they agree. Both must be at the same event. */
  differences(answer) {
    if (answer.seq != null && answer.seq !== this.seq) return [`seq: ${this.seq} here, ${answer.seq} there`]
    const out = []
    compare('state', this.state, answer.state, out)
    return out
  }

  // --- Events

  /** Take in events as the API gives them, `{ seq: 57, event: {...} }`, in order. Those it has had are skipped.
      Throws MissingEvents when some are missing: the state is then as it was before the first of those,
      and the events after it are kept until it comes. */
  apply(events) {
    for (const { seq, event } of events) if (seq > this.seq) this.#ahead.set(seq, event)
    for (let event; (event = this.#ahead.get(this.seq + 1)); this.seq++) {
      this.#ahead.delete(this.seq + 1)
      this.#settleRobber(event)
      if (Object.hasOwn(this.#on, event.type)) this.#on[event.type](event)
    }
    if (this.#ahead.size) throw new MissingEvents(`event ${this.seq + 1} is missing: the next one here is ${Math.min(...this.#ahead.keys())}`)
  }

  #on = {
    // Setup
    setupSettlementPlaced: e => {
      const v = vertexIndex(e.vertex)
      this.#settle(e.player, v)
      Object.assign(this.#state, { lastSetupSettlement: v, setupPlacedSettlement: true, pendingAction: { type: 'placeInitialRoad' } })
    },
    setupResourcesGranted: e => this.#takeFromBank(e.player, e.resources),
    setupRoadPlaced: e => {
      this.#road(e)
      this.#nextInSetup()
    },

    // Turns
    turnEnded: e => {
      const s = this.#state, n = this.order.length, at = this.order.indexOf(s.currentPlayer)
      Object.assign(s, { tradesProposedThisTurn: 0, playedDevCardThisTurn: false, dice: null, turnNumber: s.turnNumber + 1 })
      this.#players[e.player].devCardsBoughtThisTurn = {}
      this.#beginTurn(this.order.map((_, k) => this.order[(at + k + 1) % n]).find(c => !s.leftPlayers.includes(c)))
    },
    diceRolled: e => {
      const s = this.#state, rolled = e.die1 + e.die2
      Object.assign(s, { dice: { die1: e.die1, die2: e.die2 }, pendingAction: null })
      if (s.balancedDice) {
        if (this.#dice.reduce((a, b) => a + b, 0) < 13) this.#dice = [...DECK]
        this.#dice[rolled]--
        s.balancedDice.remaining = this.#dice.reduce((a, b) => a + b, 0)
      }
      if (rolled !== 7) return
      const owed = this.order.filter(c => this.#handSize(c) > this.config.discardLimit).map(c => [c, Math.floor(this.#handSize(c) / 2)])
      if (owed.length) s.pendingAction = { type: 'discardResources', players: Object.fromEntries(owed) }
      else this.#robberDue = true
    },
    resourcesProduced: e => {
      for (const [color, cards] of Object.entries(e.production ?? {})) this.#takeFromBank(color, cards)
    },
    resourcesDiscarded: e => {
      this.#payBank(e.player, e.resources)
      this.#discarded(e.player)
    },
    playerLeft: e => {
      const s = this.#state
      this.#payBank(e.player, e.resources ?? {})
      s.leftPlayers.push(e.player)
      this.#measureRoads()
      if (s.pendingAction?.players && e.player in s.pendingAction.players) this.#discarded(e.player)
      if (s.isSetupPhase && s.currentPlayer === e.player) this.#nextInSetup()
    },
    gameWon: e => { this.#state.winner = e.player },

    // Building
    roadBuilt: e => {
      this.#payBank(e.player, COSTS.road)
      this.#road(e)
    },
    settlementBuilt: e => {
      this.#payBank(e.player, COSTS.settlement)
      this.#settle(e.player, vertexIndex(e.vertex))
    },
    cityBuilt: e => {
      this.#payBank(e.player, COSTS.city)
      const v = vertexIndex(e.vertex), { board } = this.#state
      this.#built.set(v, [e.player, 2])
      board.settlements = board.settlements.filter(b => b.vertex !== v)
      board.cities.push({ vertex: v, player: e.player })
    },
    longestRoadAwarded: e => { this.#state.longestRoadPlayer = e.player ?? null },
    largestArmyAwarded: e => { this.#state.largestArmyPlayer = e.player ?? null },

    // Development cards
    devCardBought: e => {
      const p = this.#players[e.player]
      this.#payBank(e.player, COSTS.devCard)
      this.#state.devCardDeck.remaining--
      if (e.player === this.color) {
        put(p.devCards, { [e.card]: 1 })
        put(p.devCardsBoughtThisTurn, { [e.card]: 1 })
      } else p.devCardCount++
    },
    knightPlayed: e => {
      this.#play(e.player, 'knight')
      this.#players[e.player].knightsPlayed++
      this.#backToTurn()
      if (e.hex !== undefined) this.#moveRobber(e)
    },
    roadBuildingPlayed: e => {
      this.#play(e.player, 'roadBuilding')
      this.#state.pendingAction = { type: 'placeFreeRoad', remaining: Math.min(2, this.config.maxRoads - this.#roadsOf(e.player)) }
    },
    freeRoadPlaced: e => {
      this.#road(e)
      // A second road with no piece left, or nowhere to go, is lost
      if (--this.#state.pendingAction.remaining <= 0 || this.#roadsOf(e.player) >= this.config.maxRoads
          || !canBuildRoad(e.player, this.#built, this.#roads)) this.#backToTurn()
    },
    yearOfPlentyPlayed: e => {
      this.#play(e.player, 'yearOfPlenty')
      for (const r of e.resources) this.#takeFromBank(e.player, { [r]: 1 })
    },
    monopolyPlayed: e => {
      this.#play(e.player, 'monopoly')
      const taken = e.collected ?? {}, at = RESOURCES.indexOf(e.resource)
      for (const [color, n] of Object.entries(taken)) this.#gain(color, { [e.resource]: n }, -1)
      this.#keep(this.#worlds.filter(w => this.order.every((c, i) => c === e.player || !w.cards[5 * i + at])))   // the others hold none of it now
      if (sum(taken)) this.#gain(e.player, { [e.resource]: sum(taken) })
    },

    // The robber
    robberMoved: e => {
      this.#state.pendingAction = null
      this.#moveRobber(e)
    },
    resourceStolen: e => {
      if (e.resource) {
        this.#gain(e.target, { [e.resource]: 1 }, -1)
        this.#gain(e.player, { [e.resource]: 1 })
      } else {
        this.#players[e.target].handSize--
        this.#players[e.player].handSize++
        const from = 5 * this.order.indexOf(e.target), to = 5 * this.order.indexOf(e.player), after = []
        for (const { cards, p } of this.#worlds) {
          const size = cards[from] + cards[from + 1] + cards[from + 2] + cards[from + 3] + cards[from + 4]
          for (let r = 0; r < 5; r++) {
            if (cards[from + r] <= 0) continue
            const next = cards.slice()
            next[from + r]--
            next[to + r]++
            after.push({ cards: next, p: p * cards[from + r] / size })
          }
        }
        this.#keep(after)
      }
      this.#backToTurn()
    },
    nothingToSteal: () => this.#backToTurn(),

    // Trades
    tradeProposed: e => {
      const s = this.#state, p = this.#players[e.player]
      this.#holds(e.player, e.offering)
      s.trades.push({
        tradeId: e.tradeId, proposer: e.player, offering: { ...e.offering }, requesting: { ...e.requesting }, accepting: [], rejected: [],
        counterTo: e.counterTo ?? null, ...(e.offeringAny ? { offeringAny: true } : {}), ...(e.requestingAny ? { requestingAny: true } : {}),
      })
      s.nextTradeId = e.tradeId + 1
      s.tradesProposedThisTurn++
      if ('offersLeft' in p) p.offersLeft--
    },
    tradeAccepted: e => this.#holds(e.player, this.#answer(e, 'accepting').requesting),
    tradeRejected: e => this.#answer(e, 'rejected'),
    tradeAnswerWithdrawn: e => this.#answer(e, null),
    tradeCancelled: e => { this.#state.trades = this.#state.trades.filter(t => t.tradeId !== e.tradeId) },
    tradeExecuted: e => {
      this.#state.trades = []
      this.#gain(e.player, e.offering, -1)
      this.#gain(e.player, e.requesting)
      this.#gain(e.partner, e.requesting, -1)
      this.#gain(e.partner, e.offering)
    },
    bankTradeExecuted: e => {
      this.#payBank(e.player, e.offering)
      this.#takeFromBank(e.player, e.requesting)
    },
  }

  // --- Cards

  /** Cards a seat gets, or with `times` -1 gives, that everyone sees. */
  #gain(color, cards, times = 1) {
    const p = this.#players[color], at = 5 * this.order.indexOf(color)
    if (color === this.color) put(p.hand, cards, times)
    else p.handSize += times * sum(cards)
    this.#keep(this.#worlds.map(w => {
      const next = w.cards.slice()
      for (let r = 0; r < 5; r++) next[at + r] += times * (cards[RESOURCES[r]] ?? 0)
      return { cards: next, p: w.p }
    }))
  }

  #payBank(color, cards) {
    this.#gain(color, cards, -1)
    put(this.#state.bank, cards)
  }

  #takeFromBank(color, cards) {
    this.#gain(color, cards)
    put(this.#state.bank, cards, -1)
  }

  /** The possibilities from here on: those where nobody holds less than nothing. */
  #keep(worlds) {
    let kept = worlds.filter(w => w.cards.every(n => n >= 0))
    if (kept.length > 1) {
      const same = new Map()
      for (const w of kept) {
        const k = w.cards.join(), known = same.get(k)
        if (known) known.p += w.p
        else same.set(k, { ...w })
      }
      kept = [...same.values()]
      if (kept.length > MOST_HANDS) kept = kept.sort((a, b) => b.p - a.p).slice(0, MOST_HANDS)
    }
    if (!kept.length) return   // none is left only if the true one was dropped
    const all = kept.reduce((a, w) => a + w.p, 0)
    this.#worlds = kept.map(w => ({ cards: w.cards, p: w.p / all }))
  }

  /** A seat has shown that it holds these: only what it holds can be offered or accepted. */
  #holds(color, cards) {
    const at = 5 * this.order.indexOf(color)
    this.#keep(this.#worlds.filter(w => RESOURCES.every((r, i) => w.cards[at + i] >= (cards[r] ?? 0))))
  }

  #handSize(color) {
    const p = this.#players[color]
    return color === this.color ? sum(p.hand) : p.handSize
  }

  // --- Turns

  #nextInSetup() {
    const s = this.#state, n = this.order.length
    s.setupPlacedSettlement = false
    delete s.lastSetupSettlement
    do {
      s.setupIndex++
      if (s.setupIndex >= n && s.setupRound === 1) Object.assign(s, { setupRound: 2, setupIndex: 0 })
      else if (s.setupIndex >= n) {
        Object.assign(s, { isSetupPhase: false, turnNumber: 1 })
        if (s.balancedDice) {
          this.#dice = [...DECK]
          s.balancedDice.remaining = 36
        }
        this.#beginTurn(this.order.find(c => !s.leftPlayers.includes(c)))
        return
      }
      s.currentPlayer = this.order[s.setupRound === 1 ? s.setupIndex : n - 1 - s.setupIndex]
      s.pendingAction = { type: 'placeInitialSettlement' }
    } while (s.leftPlayers.includes(s.currentPlayer))
  }

  #beginTurn(color) {
    Object.assign(this.#state, { currentPlayer: color, pendingAction: { type: 'rollDice' } })
    if ('offersLeft' in this.#players[color]) this.#players[color].offersLeft += this.config.offerIncrement
  }

  /** A card played before the roll hands back to the roll. */
  #backToTurn() {
    this.#state.pendingAction = this.#state.dice ? null : { type: 'rollDice' }
  }

  #discarded(color) {
    const owed = this.#state.pendingAction.players
    delete owed[color]
    if (!Object.keys(owed).length) {
      this.#state.pendingAction = null
      this.#robberDue = true   // if the seat that rolled has left, its turn's end comes next
    }
  }

  // --- The board

  #settle(color, v) {
    this.#built.set(v, [color, 1])
    this.#state.board.settlements.push({ vertex: v, player: color })
    this.#measureRoads()
  }

  #road(e) {
    const edge = edgeIndex(e.edge)
    this.#roads.set(edge, e.player)
    this.#state.board.roads.push({ edge, player: e.player })
    this.#measureRoads()
  }

  #roadsOf(color) {
    return [...this.#roads.values()].filter(c => c === color).length
  }

  #measureRoads() {
    for (const color of this.order) {
      if (!this.#state.leftPlayers.includes(color)) this.#players[color].longestRoadLength = longestRoad(color, this.#built, this.#roads)
    }
  }

  #play(color, card) {
    const p = this.#players[color]
    if (color === this.color) put(p.devCards, { [card]: 1 }, -1)
    else p.devCardCount--
    put(p.playedDevCards, { [card]: 1 })
    this.#state.playedDevCardThisTurn = true
  }

  #moveRobber(e) {
    const s = this.#state, where = hexIndex(e.hex)
    s.board.robberHex = where
    const there = HEX_VERTICES[where].map(v => this.#built.get(v)?.[0])
    const targets = this.order.filter(c => c !== e.player && there.includes(c) && this.#handSize(c))   // who has left holds nothing
    if (targets.length) s.pendingAction = { type: 'stealFromPlayer', hex: where, targets }
  }

  /** After a 7, whether there is a hex to move the robber to. It depends on the points everyone shows, awards
      included, whose events come after the one that made the robber due. */
  #settleRobber(event) {
    if (!this.#robberDue || event?.type === 'longestRoadAwarded' || event?.type === 'largestArmyAwarded') return
    this.#robberDue = false
    const s = this.#state
    const can = robberCanMove(s.board.robberHex, this.#tiles, this.#built, [s.longestRoadPlayer, s.largestArmyPlayer], this.config.robberMode)
    s.pendingAction = can ? { type: 'moveRobber' } : null
  }

  #answer(e, to) {
    const t = this.#state.trades.find(t => t.tradeId === e.tradeId)
    for (const answers of ['accepting', 'rejected']) {
      t[answers] = t[answers].filter(c => c !== e.player)
      if (answers === to) t[answers].push(e.player)
    }
    return t
  }
}

// --- Rules of the board. `built`: Map of vertex -> [color, points]; `roads`: Map of edge -> color

export function longestRoad(color, built, roads) {
  const used = new Set()
  const walk = v => {
    let best = used.size
    for (const e of VERTEX_EDGES[v]) {
      if (roads.get(e) !== color || used.has(e)) continue
      const to = EDGES[e][0] === v ? EDGES[e][1] : EDGES[e][0], owner = built.get(to)?.[0]
      used.add(e)
      best = Math.max(best, owner && owner !== color ? used.size : walk(to))   // another's building ends the road there
      used.delete(e)
    }
    return best
  }
  let best = 0
  for (const v of new Set([...roads].filter(([, c]) => c === color).flatMap(([e]) => EDGES[e]))) best = Math.max(best, walk(v))
  return best
}

export function robberCanMove(from, hexes, built, awards, mode) {
  const shown = {}
  for (const [color, points] of built.values()) shown[color] = (shown[color] ?? 0) + points
  for (const holder of awards) if (holder) shown[holder] = (shown[holder] ?? 0) + 2
  return hexes.some(h => h !== from
    && !(mode === 'friendly' && HEX_VERTICES[h].some(v => built.has(v) && shown[built.get(v)[0]] <= 2)))
}

export function canBuildRoad(color, built, roads) {
  return EDGES.some((ends, edge) => !roads.has(edge) && ends.some(v => {
    const owner = built.get(v)?.[0]
    return owner === color || (!owner && VERTEX_EDGES[v].some(e => roads.get(e) === color))
  }))
}

function compare(path, here, there, out) {
  const map = x => x !== null && typeof x === 'object' && !Array.isArray(x)
  if (map(here) && map(there)) {
    for (const k of new Set([...Object.keys(here), ...Object.keys(there)])) {
      if ((k === 'tiles' || k === 'ports') && !(k in there)) continue   // GET /state has them only during the setup
      if (!(k in here) || !(k in there)) out.push(`${path}.${k}: only ${k in there ? 'there' : 'here'}`)
      else compare(`${path}.${k}`, here[k], there[k], out)
    }
  } else if (Array.isArray(here) && Array.isArray(there) && here.length === there.length) {
    if (path.endsWith('.targets')) [here, there] = [[...here].sort(), [...there].sort()]   // in no particular order
    here.forEach((x, i) => compare(`${path}[${i}]`, x, there[i], out))
  } else if (JSON.stringify(here) !== JSON.stringify(there)) {
    out.push(`${path}: ${JSON.stringify(here)} here, ${JSON.stringify(there)} there`)
  }
}

// --- With stream.mjs (Node): the games of a bot, one after the other

/** Each update of `updates` in stream.mjs with the game it brings up to date; [null, null] while the bot is in no game.
    Give a Game the events of your own moves and it may be ahead of the updates. */
export async function * follow(apiKey, api = 'https://openhex.io/api', times) {
  const { updates } = await import('./stream.mjs')
  const get = async path => {
    for (const wait of [1, 2, 5, 10, null]) {
      try {
        const response = await fetch(api + path, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) })
        if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`)
        return await response.json()
      } catch (e) {
        if (wait === null) throw e
        await new Promise(resolve => setTimeout(resolve, wait * 1000))
      }
    }
  }
  let game = null
  for await (const update of updates(apiKey, api, times)) {
    if (!update) {
      yield [null, null]
      continue
    }
    const at = `/games/${update.game_id}`
    if (game?.id !== update.game_id) game = new Game(await get(`${at}/state`), await get(`${at}/board`))
    try {
      game.apply(update.events)
    } catch (e) {
      if (!(e instanceof MissingEvents)) throw e
      game.apply((await get(`${at}/events?after=${game.seq}`)).events)
    }
    game.over = update.status !== 'active'
    yield [update, game]
  }
}
