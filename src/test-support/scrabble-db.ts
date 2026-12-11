/**
 * A small stateful in-memory stand-in for the Supabase calls the Scrabble engine makes, used by the Word Tiles engine tests.
 *
 * Its two RPCs mirror the CONTRACT of the real functions (supabase/migrations/20261204200000_finish_scrabble_session.sql, tested
 * against the migrated schema in supabase/tests/finish-scrabble-session.sql): version compare-and-swap, an `active` game only, a
 * finished session accepts nothing (`lost`), a round identity mismatch is `lost` (reason `round`), the turn timing is stamped by the
 * function, the clock mode is fixed, the tiles of the round are conserved and every tile / board cell is well-formed, and a finish
 * writes the patch, the final phase, the scores, the completion of an interrupted departure and the games flip together. Every direct write to the session / state tables is RECORDED (`directWrites`): an engine that moves or finishes a round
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
  'clock_mode',
]

// one tile symbol: a single visible character (a letter of any edition, or '?')
const isTile = (t: unknown) => typeof t === 'string' && /^\S$/u.test(t)

// PostgreSQL compares uuid VALUES (an uppercase spelling is the same id once cast); short fixture ids are plain strings
const canon = (v: unknown): unknown => (typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : v)
const sameId = (a: unknown, b: unknown) => canon(a) === canon(b)
const hasId = (list: unknown[], id: unknown) => list.some((x) => sameId(x, id))

const isInt4 = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647

// mirrors scrabble_last_move_ok: {player_id: string, kind: play|exchange|pass, words: string[], score: int4, tiles: [{row, col}: int4]}
function lastMoveOk(m: unknown): boolean {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false
  const x = m as Row
  return (
    typeof x.player_id === 'string' &&
    (x.kind === 'play' || x.kind === 'exchange' || x.kind === 'pass') &&
    Array.isArray(x.words) &&
    x.words.every((w) => typeof w === 'string') &&
    isInt4(x.score) &&
    Array.isArray(x.tiles) &&
    x.tiles.every((t) => !!t && typeof t === 'object' && isInt4((t as Row).row) && isInt4((t as Row).col))
  )
}

// mirrors scrabble_patch_shapes_ok: the bag holds tile symbols; a board is the full 15 x 15 grid whose cells are null or a tile object
// with one visible letter and a boolean isBlank
// the NOT NULL columns of scrabble_sessions a patch may name (mirrors scrabble_patch_nulls_required_column; the identity / phase /
// clock columns are protected and rejected earlier)
const REQUIRED_SESSION_COLUMNS = ['turn_order', 'current_turn_index', 'board', 'bag', 'consecutive_passes', 'is_tie']

const nullsRequiredColumn = (patch: Row) => REQUIRED_SESSION_COLUMNS.some((k) => k in patch && patch[k] === null)

// a winner is a seat of the locked rotation (mirrors the RPC's winner check; null, a tie, stays valid)
// and a player of this game (mirrors both checks)
const winnerOutsideRotation = (session: Row, patch: Row, players: Row[]) =>
  'winner_player_id' in patch &&
  patch.winner_player_id !== null &&
  (!hasId((session.turn_order as unknown[] | undefined) ?? [], patch.winner_player_id) ||
    !players.some((p) => sameId(p.id, patch.winner_player_id)))

const ROUND_KEYS = ['session_started_at', 'sessions_played', 'game_duration_seconds']
// mirrors the function's p_round validation (the snake_case keys only; sessions_played / game_duration_seconds null or an int4,
// session_started_at null or a parseable timestamp string)
function roundProblem(round: unknown): boolean {
  if (!round || typeof round !== 'object' || Array.isArray(round)) return true
  const r = round as Row
  if (Object.keys(r).some((k) => !ROUND_KEYS.includes(k))) return true
  if ('sessions_played' in r && r.sessions_played !== null && !isInt4(r.sessions_played)) return true
  if ('game_duration_seconds' in r && r.game_duration_seconds !== null && !isInt4(r.game_duration_seconds)) return true
  if ('session_started_at' in r && r.session_started_at !== null) {
    if (typeof r.session_started_at !== 'string' || Number.isNaN(Date.parse(r.session_started_at))) return true
  }
  return false
}

// mirrors jsonb_populate_record's scalar conversions for the columns a patch may carry: an integer column takes an int4 number or text
// that parses as one, the boolean column a boolean or its text spellings; anything else raises and the function answers `invalid/patch_value`
const INT_COLUMNS = ['current_turn_index', 'consecutive_passes']
const BOOL_TEXT = /^\s*(t|true|y|yes|on|1|f|false|n|no|off|0)\s*$/i
function scalarProblem(patch: Row): boolean {
  for (const k of INT_COLUMNS) {
    if (!(k in patch) || patch[k] === null) continue
    const v = patch[k]
    const ok =
      typeof v === 'number' ? isInt4(v) : typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v) && isInt4(Number(v))
    if (!ok) return true
    // the pass counter is never negative (the migration rejects it before the move applies)
    if (k === 'consecutive_passes' && Number(v) < 0) return true
  }
  if ('is_tie' in patch && patch.is_tie !== null) {
    const v = patch.is_tie
    if (!(typeof v === 'boolean' || (typeof v === 'string' && BOOL_TEXT.test(v)))) return true
  }
  return false
}

// the stored value of a patch: the database converts integer text to an integer (and boolean text to a boolean) before it stores it
// and before it compares the turn index, so '0' is the same seat as 0 and the fixture must hold the converted value too
const BOOL_TRUE = /^\s*(t|true|y|yes|on|1)\s*$/i
function normalizeScalars(patch: Row): Row {
  const out = { ...patch }
  for (const k of INT_COLUMNS) if (typeof out[k] === 'string') out[k] = Number(out[k])
  if (typeof out.is_tie === 'string') out.is_tie = BOOL_TRUE.test(out.is_tie)
  return out
}

// timestamps compare as instants at MICROSECOND precision (the function casts to timestamptz; Date.parse keeps only milliseconds, so
// the sub-millisecond digits are compared too; an offset does not change them); an unparseable stored value never matches
const microsOf = (v: string) => (/\.(\d+)/.exec(v)?.[1] ?? '').padEnd(6, '0').slice(3, 6)
const sameInstant = (a: unknown, b: unknown) => {
  if (a === null || b === null || a === undefined || b === undefined) return (a ?? null) === (b ?? null)
  const x = String(a)
  const y = String(b)
  return !Number.isNaN(Date.parse(x)) && Date.parse(x) === Date.parse(y) && microsOf(x) === microsOf(y)
}

function shapeProblem(patch: Row): boolean {
  // `last_move`: omitted and an explicit null are valid; an object carries every field the clients read (scrabble_last_move_ok)
  if ('last_move' in patch && patch.last_move !== null && !lastMoveOk(patch.last_move)) return true
  if ('bag' in patch && !(Array.isArray(patch.bag) && (patch.bag as unknown[]).every(isTile))) return true
  if ('board' in patch) {
    const board = patch.board
    if (!Array.isArray(board) || board.length !== 15) return true
    for (const row of board) {
      if (!Array.isArray(row) || row.length !== 15) return true
      for (const cell of row) {
        if (cell === null) continue
        const c = cell as Row
        // an occupied square carries ONE visible letter (an empty or multi-character letter adds no / the wrong letter to a word)
        // ('?' is the unassigned blank of a rack / the bag: a board square names the letter it stands for)
        if (typeof cell !== 'object' || !isTile(c.letter) || c.letter === '?' || typeof c.isBlank !== 'boolean')
          return true
      }
    }
  }
  return false
}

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
    /** Runs after the function has answered, before the engine sees the answer (a write that lands between the two). */
    afterRpc?: (name: string, args: Row) => void
    rpcError?: string
    rpcErrorCode?: string
    rpcResult?: Row
  } = {}

  // the trigger ALWAYS advances the version from the version the row held BEFORE the update (greatest(now, OLD + 1us)), whatever
  // timestamp the write supplied: the new token is never the old one, and stays above a seeded `vN`
  const bump = (before: unknown) => {
    const seeded = /^v(\d+)$/.exec(String(before))
    if (seeded) version = Math.max(version, Number(seeded[1]))
    do version += 1
    while (`v${version}` === before)
    return `v${version}`
  }

  function applyStateWrites(writes: Row[]) {
    for (const w of writes) {
      const st = states.find((s) => sameId(s.player_id, w.player_id))
      if (!st) continue
      for (const k of ['score', 'rack', 'clock_ms_remaining', 'timed_out', 'stats']) if (k in w) st[k] = w[k]
    }
  }

  // mirrors scrabble_state_write_malformed: only known keys, and the right type for each field (a 32-bit integer score, a rack of
  // tile strings, a nullable integer clock, a boolean flag, an object of stats)
  function stateWriteMalformed(w: Row): boolean {
    if (
      Object.keys(w).some(
        (k) => !['player_id', 'score', 'rack', 'clock_ms_remaining', 'timed_out', 'stats'].includes(k)
      )
    )
      return true
    if ('score' in w && !isInt4(w.score)) return true
    if ('rack' in w && !(Array.isArray(w.rack) && (w.rack as unknown[]).every(isTile))) return true
    if ('clock_ms_remaining' in w && w.clock_ms_remaining !== null && !isInt4(w.clock_ms_remaining)) return true
    if ('timed_out' in w && typeof w.timed_out !== 'boolean') return true
    return 'stats' in w && !(w.stats && typeof w.stats === 'object' && !Array.isArray(w.stats))
  }

  // mirrors the function's checks on the list: every write well-formed first (`state_write`), then no seat named twice by uuid VALUE
  // (`state_write_duplicate`); `withSeats` adds the target lookup against the current rows, which the move answers BEFORE the duplicate
  // check (the finish looks the targets up later, after the version guard)
  function writesProblem(writes: unknown, withSeats: boolean): 'state_write' | 'state_write_duplicate' | null {
    if (!Array.isArray(writes)) return 'state_write'
    for (const w of writes as Row[]) {
      if (!w || typeof w !== 'object' || typeof w.player_id !== 'string') return 'state_write'
      // PostgreSQL rejects an id that is not a uuid before anything else is compared (fixture seats use short ids and are exempt)
      if (!UUID_RE.test(w.player_id) && !seatIds.has(w.player_id)) return 'state_write'
      if (stateWriteMalformed(w)) return 'state_write'
      if (withSeats && !states.some((s) => sameId(s.player_id, w.player_id))) return 'state_write'
    }
    const ids = (writes as Row[]).map((w) => canon(w.player_id))
    return new Set(ids).size === ids.length ? null : 'state_write_duplicate'
  }

  const rotation = () => ((session.turn_order as string[] | undefined) ?? []) as unknown[]

  // mirrors the function's own rule for BOTH entry points: a write names a seat of the locked rotation (a seat a half-done leave
  // dropped is no part of the round; a finish deletes its row)
  const writesOutsideRotation = (writes: Row[]) => writes.some((w) => !hasId(rotation(), w.player_id))

  // the racks are counted over the rotation's seats only (the rows a finish keeps), on both sides of the comparison
  function tilesConserved(patch: Row, writes: Row[]): boolean {
    const seated = states.filter((s) => hasId(rotation(), s.player_id))
    const after = { ...session, ...patch }
    const afterStates = seated.map((s) => {
      const w = writes.find((x) => sameId(x.player_id, s.player_id))
      return w && 'rack' in w ? { ...s, rack: w.rack } : s
    })
    return totalTiles(session, seated) === totalTiles(after, afterStates)
  }

  /** The completion of an interrupted departure: a leave wrote the shrunken rotation and stopped before deleting the seat's state row. */
  function deleteDepartedSeats() {
    const rotation = (session.turn_order as string[] | undefined) ?? []
    const keep = states.filter((st) => hasId(rotation, st.player_id))
    states.splice(0, states.length, ...keep)
  }

  // the patch is an object AND the write list an array, judged together before any entry (SQL: `payload_shape`); `state_write` is reserved
  // for a malformed entry or an invalid target
  const outerShapeProblem = (patch: unknown, writes: unknown): 'payload_shape' | null =>
    !patch || typeof patch !== 'object' || Array.isArray(patch) || !Array.isArray(writes) ? 'payload_shape' : null

  // mirrors the conversion of a supplied rotation (jsonb_populate_record into uuid[]) and the one-dimensional, one-based rule: an array
  // (not empty, not nested) whose entries are null or uuid text; its EQUALITY with the stored rotation is judged separately
  function turnOrderShapeProblem(patch: Row): boolean {
    if (!('turn_order' in patch) || patch.turn_order === null) return false
    const t = patch.turn_order
    if (!Array.isArray(t) || t.length === 0) return true
    return t.some((e) => e !== null && !(typeof e === 'string' && (UUID_RE.test(e) || seatIds.has(e))))
  }

  function patchProblem(patch: unknown, checkWinner = true): string | null {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return 'payload_shape'
    for (const k of Object.keys(patch as Row)) {
      if (FORBIDDEN_PATCH_KEYS.includes(k) || !(k in session)) return `patch_column: ${k}`
    }
    if (nullsRequiredColumn(patch as Row)) return 'null_required_column'
    if (shapeProblem(patch as Row)) return 'json_shape'
    if (scalarProblem(patch as Row)) return 'patch_value'
    if (turnOrderShapeProblem(patch as Row)) return 'patch_value'
    if (checkWinner && winnerOutsideRotation(session, patch as Row, players)) return 'winner'
    return null
  }

  function rpc(name: string, args: Row): { data: unknown; error: { message: string; code?: string } | null } {
    rpcCalls.push({ name, args })
    hooks.beforeRpc?.(name, args)
    const answer = rpcAnswer(name, args)
    hooks.afterRpc?.(name, args)
    return answer
  }

  function rpcAnswer(name: string, args: Row): { data: unknown; error: { message: string; code?: string } | null } {
    if (hooks.rpcError) return { data: null, error: { message: hooks.rpcError, code: hooks.rpcErrorCode } }
    if (hooks.rpcResult) return { data: hooks.rpcResult, error: null }
    // both functions upper-case the id and answer `invalid/game_missing` for a game that does not exist, before anything is read or written
    if (String(args.p_game_id ?? '').toUpperCase() !== game.id)
      return ok({
        status: 'invalid',
        reason: 'game_missing',
        ...(name === 'finish_scrabble_session' ? { games_flipped: false } : {}),
      })
    // the session must still belong to THIS game (a write after the host's read can move it): both functions answer
    // `invalid/session_missing` for a game whose session is gone
    if (session.game_id !== game.id)
      return ok({
        status: 'invalid',
        reason: 'session_missing',
        ...(name === 'finish_scrabble_session' ? { games_flipped: false } : {}),
      })
    if (name === 'apply_scrabble_move') {
      if (session.phase === 'finished' || session.updated_at !== args.p_expected_updated_at)
        return ok({ status: 'lost' })
      if (game.status === 'waiting') return ok({ status: 'invalid', reason: 'game_waiting' })
      if (game.status !== 'active') return ok({ status: 'lost' })
      const outer = outerShapeProblem(args.p_session_patch, args.p_state_writes)
      if (outer) return ok({ status: 'invalid', reason: outer })
      const problem = patchProblem(args.p_session_patch)
      if (problem) return ok({ status: 'invalid', reason: problem })
      const patch = normalizeScalars(args.p_session_patch as Row)
      const writeProblem = writesProblem(args.p_state_writes, true)
      if (writeProblem) return ok({ status: 'invalid', reason: writeProblem })
      const writes = args.p_state_writes as Row[]
      if (writesOutsideRotation(writes)) return ok({ status: 'invalid', reason: 'state_write' })
      const prevIndex = session.current_turn_index
      const next = { ...session, ...patch }
      const order = next.turn_order as string[]
      if (JSON.stringify(order) !== JSON.stringify(session.turn_order))
        return ok({ status: 'invalid', reason: 'turn_order' })
      const idx = next.current_turn_index as number
      if (!(idx >= 0 && idx < order.length) || order.some((seat) => seat === null))
        return ok({ status: 'invalid', reason: 'turn_index' })
      if (!tilesConserved(patch, writes)) return ok({ status: 'invalid', reason: 'tiles' })
      applyStateWrites(writes)
      Object.assign(session, patch)
      if (args.p_start_turn_clock === true || next.current_turn_index !== prevIndex) {
        const timer = Number(game.timer_seconds ?? 0)
        session.turn_deadline_at =
          session.clock_mode !== 'chess' && timer > 0 ? new Date(Date.now() + timer * 1000).toISOString() : null
        session.turn_started_at = session.clock_mode === 'chess' ? new Date().toISOString() : null
      }
      session.updated_at = bump(session.updated_at)
      return ok({ status: 'applied' })
    }
    if (name === 'finish_scrabble_session') {
      const round = args.p_round as Row | null
      if (round !== null && round !== undefined) {
        // mirrors the function: an object with only the three supported keys, each of its type (null allowed), is validated BEFORE any
        // value is compared; anything else is `invalid/round`, never published
        if (roundProblem(round)) return ok({ status: 'invalid', reason: 'round', games_flipped: false })
        if (
          ('sessions_played' in round && round.sessions_played !== game.sessions_played) ||
          ('session_started_at' in round && !sameInstant(round.session_started_at, game.session_started_at)) ||
          ('game_duration_seconds' in round && round.game_duration_seconds !== game.game_duration_seconds)
        )
          return ok({ status: 'lost', reason: 'round', games_flipped: false })
      }
      // a finished round is never re-tallied or published again; a stale version lost its claim (both checked before the payload)
      const malformed =
        outerShapeProblem(args.p_session_patch, args.p_state_writes) ??
        patchProblem(args.p_session_patch, false) ??
        writesProblem(args.p_state_writes, false)
      if (malformed) return ok({ status: 'invalid', reason: malformed, games_flipped: false })
      if (session.phase === 'finished' || session.updated_at !== args.p_expected_updated_at)
        return ok({ status: 'lost', games_flipped: false })
      // every write must name a player with a state row (SQL checks this right after the version guard, before the winner, the waiting and the game-status checks)
      if (writesProblem(args.p_state_writes, true))
        return ok({ status: 'invalid', reason: 'state_write', games_flipped: false })
      const writes = args.p_state_writes as Row[]
      // the winner is judged against the LOCKED rotation only once the call is known to be current (a seat that left and published
      // the finish makes this call `lost`, not `invalid`)
      if (winnerOutsideRotation(session, args.p_session_patch as Row, players))
        return ok({ status: 'invalid', reason: 'winner', games_flipped: false })
      if (game.status === 'waiting') return ok({ status: 'invalid', reason: 'game_waiting', games_flipped: false })
      const patch = normalizeScalars((args.p_session_patch ?? {}) as Row)
      if (game.status !== 'active' && (Object.keys(patch ?? {}).length > 0 || (writes ?? []).length > 0))
        return ok({ status: 'lost', reason: 'game_ended', games_flipped: false })
      const problem = patchProblem(args.p_session_patch)
      if (problem) return ok({ status: 'invalid', reason: problem, games_flipped: false })
      if (writesOutsideRotation(writes)) return ok({ status: 'invalid', reason: 'state_write', games_flipped: false })
      if ('turn_order' in patch && JSON.stringify(patch.turn_order) !== JSON.stringify(session.turn_order))
        return ok({ status: 'invalid', reason: 'turn_order', games_flipped: false })
      if (!tilesConserved(patch, writes)) return ok({ status: 'invalid', reason: 'tiles', games_flipped: false })
      Object.assign(session, patch, { phase: 'finished', turn_deadline_at: null, turn_started_at: null })
      session.updated_at = bump(session.updated_at)
      applyStateWrites(writes)
      deleteDepartedSeats()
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
      // the requested row only: a session exists while its game does (an admin delete cascades it), and a filter that names another
      // game matches nothing
      if (table === 'scrabble_sessions')
        return {
          data:
            session.game_id === game.id && (filters.game_id === undefined || filters.game_id === session.game_id)
              ? { ...session }
              : null,
          error: null,
        }
      if (table === 'games')
        return { data: filters.id === undefined || filters.id === game.id ? { ...game } : null, error: null }
      return { data: null, error: null }
    }
    function many(): Row {
      // a read names its game: another game's rows are none of these
      const ofThisGame = filters.game_id === undefined || filters.game_id === game.id
      if (op === 'select' && table === 'scrabble_player_state')
        return { data: ofThisGame ? states.map((s) => ({ ...s })) : [], error: null }
      if (op === 'select' && table === 'players')
        return { data: ofThisGame ? players.map((p) => ({ ...p })) : [], error: null }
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
        const before = session.updated_at
        Object.assign(session, payload as Row)
        // the database trigger advances the version on EVERY write from the version the row held, whatever timestamp the write supplied
        session.updated_at = bump(before)
        return { data: [{ id: session.id }], error: null }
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
    players,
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
