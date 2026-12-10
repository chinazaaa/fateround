/**
 * A small stateful in-memory stand-in for the Supabase calls the Scrabble engine makes, used by the Word Tiles engine tests.
 *
 * Its two RPCs mirror the CONTRACT of the real functions (supabase/migrations/20261204200000_finish_scrabble_session.sql, tested
 * against the migrated schema in supabase/tests/finish-scrabble-session.sql): version compare-and-swap, an `active` game only, a
 * finished session accepts nothing, a round identity mismatch is `lost` (reason `round`), the turn timing is stamped by the
 * function, the tiles of the round are conserved, and a finish writes the patch, the final phase, the scores and the games flip
 * together. Every direct write to the session / state tables is RECORDED (`directWrites`): an engine that moves or finishes a round
 * must go through the two functions only.
 */

export type Row = Record<string, unknown>

export type ScrabbleDb = ReturnType<typeof makeScrabbleDb>

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const FORBIDDEN_PATCH_KEYS = [
  'id',
  'game_id',
  'created_at',
  'updated_at',
  'phase',
  'turn_deadline_at',
  'turn_started_at',
]

function boardTiles(board: unknown): number {
  if (!Array.isArray(board)) return 0
  let n = 0
  for (const row of board) if (Array.isArray(row)) for (const cell of row) if (cell && typeof cell === 'object') n += 1
  return n
}

export function totalTiles(session: Row, states: Row[]): number {
  const bag = Array.isArray(session.bag) ? (session.bag as unknown[]).length : 0
  const racks = states.reduce((sum, s) => sum + ((s.rack as unknown[] | undefined)?.length ?? 0), 0)
  return bag + boardTiles(session.board) + racks
}

export function makeScrabbleDb(init: {
  session: Row
  states: Row[]
  players: { id: string; name: string }[]
  game?: Row
}) {
  const game: Row = {
    id: 'G',
    status: 'active',
    timer_seconds: 0,
    scrabble_dictionary_id: 'enable',
    scrabble_clock_mode: 'standard',
    scrabble_clock_seconds: 0,
    sessions_played: 1,
    session_started_at: '2026-01-01T00:00:00.000Z',
    game_duration_seconds: null,
    finish_bookkeeping: null,
    finished_at: null,
    tournament_id: null,
    ...init.game,
  }
  const { session, states, players } = init
  const seatIds = new Set(states.map((s) => s.player_id)) // the fixture's short seat ids, even after a seat leaves
  let version = 0
  const rpcCalls: { name: string; args: Row }[] = []
  const directWrites: string[] = []
  const hooks: {
    beforeRpc?: (name: string, args: Row) => void
    /** Runs after a direct write to the session row (the leave path's own update), before its next statement. */
    afterSessionWrite?: () => void
    /** Runs after a direct delete of a player-state row (the leave path's seat removal), before its next statement. */
    afterStateDelete?: () => void
    rpcError?: string
    rpcErrorCode?: string
    rpcResult?: Row
  } = {}

  const bump = () => {
    version += 1
    return `v${version}`
  }

  function applyStateWrites(writes: Row[]) {
    for (const w of writes) {
      const st = states.find((s) => s.player_id === w.player_id)
      if (!st) continue
      for (const k of ['score', 'rack', 'clock_ms_remaining', 'timed_out', 'stats']) if (k in w) st[k] = w[k]
    }
  }

  // mirrors scrabble_state_write_malformed: only known keys, and the right type for each field (a 32-bit integer score, a rack of
  // tile strings, a nullable integer clock, a boolean flag, an object of stats)
  const isInt4 = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647
  function stateWriteMalformed(w: Row): boolean {
    if (
      Object.keys(w).some(
        (k) => !['player_id', 'score', 'rack', 'clock_ms_remaining', 'timed_out', 'stats'].includes(k)
      )
    )
      return true
    if ('score' in w && !isInt4(w.score)) return true
    if ('rack' in w && !(Array.isArray(w.rack) && (w.rack as unknown[]).every((t) => typeof t === 'string')))
      return true
    if ('clock_ms_remaining' in w && w.clock_ms_remaining !== null && !isInt4(w.clock_ms_remaining)) return true
    if ('timed_out' in w && typeof w.timed_out !== 'boolean') return true
    return 'stats' in w && !(w.stats && typeof w.stats === 'object' && !Array.isArray(w.stats))
  }

  // shape only (well-formed, no player twice); `validWrites` adds the target lookup against the current rows
  function wellFormedWrites(writes: unknown): Row[] | null {
    if (!Array.isArray(writes)) return null
    const seen = new Set<unknown>()
    for (const w of writes as Row[]) {
      if (!w || typeof w !== 'object' || typeof w.player_id !== 'string') return null
      // PostgreSQL rejects an id that is not a uuid before anything else is compared (fixture seats use short ids and are exempt)
      if (!UUID_RE.test(w.player_id) && !seatIds.has(w.player_id)) return null
      if (seen.has(w.player_id)) return null
      seen.add(w.player_id)
      if (stateWriteMalformed(w)) return null
    }
    return writes as Row[]
  }

  function validWrites(writes: unknown): Row[] | null {
    const w = wellFormedWrites(writes)
    return w && w.every((x) => states.some((s) => s.player_id === x.player_id)) ? w : null
  }

  function tilesConserved(patch: Row, writes: Row[]): boolean {
    const after = { ...session, ...patch }
    const afterStates = states.map((s) => {
      const w = writes.find((x) => x.player_id === s.player_id)
      return w && 'rack' in w ? { ...s, rack: w.rack } : s
    })
    return totalTiles(session, states) === totalTiles(after, afterStates)
  }

  /** A state row outside the session's rotation on an ACTIVE game: a leave wrote the session and has not deleted the seat yet. */
  function leavePending(): boolean {
    return (
      game.status === 'active' &&
      states.some((st) => !((session.turn_order as string[] | undefined) ?? []).includes(st.player_id as string))
    )
  }

  function patchProblem(patch: unknown): string | null {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return 'payload_shape'
    for (const k of Object.keys(patch as Row)) {
      if (FORBIDDEN_PATCH_KEYS.includes(k) || !(k in session)) return `patch_column: ${k}`
    }
    return null
  }

  function rpc(name: string, args: Row): { data: unknown; error: { message: string; code?: string } | null } {
    rpcCalls.push({ name, args })
    hooks.beforeRpc?.(name, args)
    if (hooks.rpcError) return { data: null, error: { message: hooks.rpcError, code: hooks.rpcErrorCode } }
    if (hooks.rpcResult) return { data: hooks.rpcResult, error: null }
    // both functions upper-case the id and answer `invalid/game_missing` for a game that does not exist, before anything is read or written
    if (String(args.p_game_id ?? '').toUpperCase() !== game.id)
      return ok({
        status: 'invalid',
        reason: 'game_missing',
        ...(name === 'finish_scrabble_session' ? { games_flipped: false } : {}),
      })
    if (name === 'apply_scrabble_move') {
      if (session.phase === 'finished' || session.updated_at !== args.p_expected_updated_at)
        return ok({ status: 'lost' })
      if (game.status === 'waiting') return ok({ status: 'invalid', reason: 'game_waiting' })
      if (game.status !== 'active') return ok({ status: 'lost' })
      const patch = args.p_session_patch as Row
      const problem = patchProblem(patch)
      if (problem) return ok({ status: 'invalid', reason: problem })
      const writes = validWrites(args.p_state_writes)
      if (!writes) return ok({ status: 'invalid', reason: 'state_write' })
      const next = { ...session, ...patch }
      const order = next.turn_order as string[]
      if (JSON.stringify(order) !== JSON.stringify(session.turn_order))
        return ok({ status: 'invalid', reason: 'turn_order' })
      const idx = next.current_turn_index as number
      if (!(idx >= 0 && idx < order.length)) return ok({ status: 'invalid', reason: 'turn_index' })
      if (!tilesConserved(patch, writes)) return ok({ status: 'invalid', reason: 'tiles' })
      applyStateWrites(writes)
      Object.assign(session, patch)
      if (args.p_start_turn_clock === true) {
        const timer = Number(game.timer_seconds ?? 0)
        session.turn_deadline_at =
          session.clock_mode !== 'chess' && timer > 0 ? new Date(Date.now() + timer * 1000).toISOString() : null
        session.turn_started_at = session.clock_mode === 'chess' ? new Date().toISOString() : null
      }
      session.updated_at = bump()
      return ok({ status: 'applied' })
    }
    if (name === 'finish_scrabble_session') {
      const round = args.p_round as Row | null
      if (round) {
        if (
          ('sessions_played' in round && round.sessions_played !== game.sessions_played) ||
          ('session_started_at' in round && round.session_started_at !== game.session_started_at) ||
          ('game_duration_seconds' in round && round.game_duration_seconds !== game.game_duration_seconds)
        )
          return ok({ status: 'lost', reason: 'round', games_flipped: false })
      }
      if (session.phase === 'finished') {
        // the real RPC validates the payload BEFORE the repair publishes anything: a malformed request never flips the game
        const repairProblem = patchProblem(args.p_session_patch)
        if (repairProblem) return ok({ status: 'invalid', reason: repairProblem, games_flipped: false })
        const wellFormed = wellFormedWrites(args.p_state_writes)
        if (!wellFormed) return ok({ status: 'invalid', reason: 'state_write', games_flipped: false })
        // a stale GAMEPLAY payload (a non-empty patch or any state write) on a finished session is a lost claim: nothing is published for
        // it (the leaver's missing seat included); only the bare request is the repair
        if (
          session.updated_at !== args.p_expected_updated_at &&
          (Object.keys((args.p_session_patch ?? {}) as Row).length > 0 || wellFormed.length > 0)
        )
          return ok({ status: 'lost', games_flipped: false })
        if (!validWrites(wellFormed)) return ok({ status: 'invalid', reason: 'state_write', games_flipped: false })
        // the real RPC waits for the departing seat: publishing now would start the bookkeeping with its old score
        if (leavePending()) return ok({ status: 'lost', reason: 'leave_pending', games_flipped: false })
        // the repair applies the live finish's rotation rule
        const repairPatch = (args.p_session_patch ?? {}) as Row
        if (
          'turn_order' in repairPatch &&
          JSON.stringify(repairPatch.turn_order) !== JSON.stringify(session.turn_order)
        )
          return ok({ status: 'invalid', reason: 'turn_order', games_flipped: false })
        // a payload that changes the round's tiles is rejected exactly as for a live finish (a bare repair changes none)
        if (!tilesConserved(repairPatch, wellFormed))
          return ok({ status: 'invalid', reason: 'tiles', games_flipped: false })
        const flipped = game.status === 'active'
        if (flipped) flipGame()
        return ok({ status: 'already_finished', games_flipped: flipped })
      }
      if (session.updated_at !== args.p_expected_updated_at) return ok({ status: 'lost', games_flipped: false })
      if (game.status === 'waiting') return ok({ status: 'invalid', reason: 'game_waiting', games_flipped: false })
      const patch = args.p_session_patch as Row
      const writes = validWrites(args.p_state_writes)
      if (game.status !== 'active' && (Object.keys(patch ?? {}).length > 0 || (writes ?? []).length > 0))
        return ok({ status: 'lost', reason: 'game_ended', games_flipped: false })
      const problem = patchProblem(patch)
      if (problem) return ok({ status: 'invalid', reason: problem, games_flipped: false })
      if (!writes) return ok({ status: 'invalid', reason: 'state_write', games_flipped: false })
      // the same departing-seat wait for a live finish (a knockout leave writes the playing session before it deletes the seat)
      if (leavePending()) return ok({ status: 'lost', reason: 'leave_pending', games_flipped: false })
      if ('turn_order' in patch && JSON.stringify(patch.turn_order) !== JSON.stringify(session.turn_order))
        return ok({ status: 'invalid', reason: 'turn_order', games_flipped: false })
      if (!tilesConserved(patch, writes)) return ok({ status: 'invalid', reason: 'tiles', games_flipped: false })
      Object.assign(session, patch, { phase: 'finished', turn_deadline_at: null, turn_started_at: null })
      session.updated_at = bump()
      applyStateWrites(writes)
      const flipped = game.status === 'active'
      if (flipped) flipGame()
      return ok({ status: 'finished', games_flipped: flipped })
    }
    return { data: null, error: { message: `unexpected rpc ${name}` } }
  }

  function flipGame() {
    game.status = 'finished'
    game.finished_at = new Date().toISOString()
    game.finish_bookkeeping = { finished_at: game.finished_at, attempts: 0 }
  }

  function ok(data: Row) {
    return { data, error: null }
  }

  function builder(table: string) {
    let op: 'select' | 'update' | 'insert' | 'delete' = 'select'
    let payload: Row | null = null
    const filters: Row = {}
    const b: Record<string, unknown> = {
      select: () => b,
      update: (p: Row) => ((op = 'update'), (payload = p), b),
      insert: () => ((op = 'insert'), b),
      delete: () => ((op = 'delete'), b),
      eq: (col: string, val: unknown) => ((filters[col] = val), b),
      is: (col: string, val: unknown) => ((filters[col] = val), b),
      order: () => b,
      maybeSingle: () => Promise.resolve(single()),
      then: (res: (v: Row) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(many()).then(res, rej),
    }
    function single(): Row {
      if (table === 'scrabble_sessions') return { data: { ...session }, error: null }
      if (table === 'games') return { data: { ...game }, error: null }
      return { data: null, error: null }
    }
    function many(): Row {
      if (op === 'select' && table === 'scrabble_player_state')
        return { data: states.map((s) => ({ ...s })), error: null }
      if (op === 'select' && table === 'players') return { data: players.map((p) => ({ ...p })), error: null }
      if (op !== 'select') directWrites.push(`${op} ${table}`)
      if (op === 'update' && table === 'games') {
        // a `.eq('status', ...)` compare-and-set only matches while the row still has that value
        if (Object.entries(filters).some(([col, val]) => game[col] !== val)) return { data: [], error: null }
        Object.assign(game, payload as Row)
        return { data: [{ id: game.id }], error: null }
      }
      if (op === 'update' && table === 'scrabble_sessions') {
        // every filter (the game id, the `updated_at` version of a compare-and-set) must match the row, else nothing is written
        if (Object.entries(filters).some(([col, val]) => session[col] !== val)) return { data: [], error: null }
        Object.assign(session, payload as Row)
        // the database trigger advances the version on EVERY write, even when the write supplies the stored timestamp
        session.updated_at = bump()
        hooks.afterSessionWrite?.()
        return { data: [{ id: session.id }], error: null }
      }
      if (op === 'delete' && table === 'scrabble_player_state') {
        const keep = states.filter((st) => st.player_id !== filters.player_id)
        states.splice(0, states.length, ...keep)
        hooks.afterStateDelete?.()
        return { data: [], error: null }
      }
      return { data: [], error: null }
    }
    return b
  }

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase: { from: (t: string) => builder(t), rpc: async (n: string, a: Row) => rpc(n, a) } as any,
    session,
    states,
    game,
    rpcCalls,
    directWrites,
    hooks,
  }
}

export function scrabbleSession(overrides: Row = {}): Row {
  return {
    id: 'S',
    game_id: 'G',
    turn_order: ['A', 'B'],
    current_turn_index: 0,
    board: Array.from({ length: 15 }, () => Array.from({ length: 15 }, () => null)),
    bag: [],
    phase: 'playing',
    consecutive_passes: 0,
    last_move: null,
    winner_player_id: null,
    is_tie: false,
    status_message: '',
    turn_deadline_at: null,
    clock_mode: 'standard',
    turn_started_at: null,
    updated_at: 'u0',
    created_at: 'c',
    ...overrides,
  }
}

export function scrabbleState(id: string, playerId: string, order: number, overrides: Row = {}): Row {
  return {
    id,
    game_id: 'G',
    player_id: playerId,
    rack: [],
    score: 0,
    player_order: order,
    clock_ms_remaining: null,
    timed_out: false,
    stats: {},
    ...overrides,
  }
}
