import { afterEach, describe, it, expect, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import {
  removeUnoPlayer,
  processUnoExpireTurn,
  processUnoPlay,
  processUnoPass,
  processUnoSwap,
  processUnoPlayMulti,
  processUnoDraw,
  processUnoChallenge,
  processUnoTeamLeaveDecision,
  processUnoCall,
  finishExpiredUnoGame,
  initializeUnoGame,
  UNO_REMOVE_CONFLICT_ERROR,
} from './uno'
import { BOOKKEEPING_PENDING_ERROR, refuseWhileBookkeepingOwed } from './finish-session'
import { INTERNAL_ERROR_MESSAGE } from './api-errors'
import { recoverFinishBookkeeping } from './game-finish'
import { completePendingFinishedLeave } from './pending-leave'
import {
  removeScrabblePlayer,
  processScrabblePass,
  processScrabbleExchange,
  processScrabbleExpireTurn,
  finishScrabbleGameEarly,
  finishExpiredScrabbleGame,
  initializeScrabbleGame,
  SCRABBLE_REMOVE_CONFLICT_ERROR,
} from './scrabble'

/**
 * Concurrent leaves read the same session snapshot. A leave that writes the session without an
 * `updated_at` compare-and-swap lets the second writer drop the first removal (dead seat left in
 * turn_order) or clobber a concurrent turn. These tests run the real functions against a tiny
 * stateful in-memory Supabase stand-in whose `.eq('updated_at', ...)` filter really gates updates.
 */

type Row = Record<string, unknown>
type Tables = Record<string, Row[]>

/**
 * In-memory stand-in for the transactional finish functions (finish_uno_session / finish_scrabble_session). The
 * real ones are tested against the migrated schema in supabase/tests; this mirrors their contract (already
 * finished -> only the games flip; stale version -> lost; otherwise the whole payload at once) so the app's
 * mapping of the outcomes is exercised.
 */
/** The next turn's timing the database stamps under its locks when a move / leave asks for it (p_restart_turn_timer / p_start_turn_clock). */
function stampTurnClock(tables: Tables, gameId: string, sess: Row, args: Record<string, unknown>) {
  const game = tables.games.find((g) => g.id === gameId)
  const timer = Number(game?.timer_seconds ?? 0)
  const now = Date.now()
  if (args.p_restart_turn_timer === true)
    sess.turn_deadline_at = timer > 0 ? new Date(now + timer * 1000).toISOString() : null
  if (args.p_start_turn_clock === true) {
    if (sess.clock_mode === 'chess') {
      sess.turn_started_at = new Date(now).toISOString()
      sess.turn_deadline_at = null
    } else {
      sess.turn_deadline_at = timer > 0 ? new Date(now + timer * 1000).toISOString() : null
      sess.turn_started_at = null
    }
  }
}

/**
 * The lease functions of the owed post-finish bookkeeping (claim / renew / release / complete / fail_finish_bookkeeping), as the
 * database applies them to `games.finish_bookkeeping`: every call is decided against the LOCKED marker, a call from any other lease
 * owner is `not_owner`, and the marker's `leaver` (the seat of a finishing leave) is deleted together with the marker
 * (complete) or when the bookkeeping gives up (fail), never earlier.
 */
function bookkeepingRpc(tables: Tables, name: string, args: Record<string, unknown>): unknown {
  const game = tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())
  const marker = (game?.finish_bookkeeping ?? null) as Row | null
  if (!game || !marker) return name === 'claim_finish_bookkeeping' ? { status: 'none' } : 'none'
  const removeLeaver = () => {
    const leaver = marker.leaver as string | undefined
    if (leaver && (game.status === 'finished' || game.status === 'waiting'))
      tables.players = tables.players.filter((p) => !(p.id === leaver && p.game_id === game.id))
  }
  if (name === 'claim_finish_bookkeeping') {
    if (marker.owner !== undefined && marker.lease_until === 'live') return { status: 'held' }
    game.finish_bookkeeping = { ...marker, owner: args.p_owner, lease_until: 'live' }
    return { status: 'claimed', finished_at: marker.finished_at, attempts: marker.attempts ?? 0 }
  }
  const p_owner = args.p_owner
  if (marker.owner !== p_owner) return 'not_owner'
  if (name === 'renew_finish_bookkeeping') return 'renewed'
  if (name === 'release_finish_bookkeeping') {
    const { owner: _o, lease_until: _l, ...rest } = marker
    void _o
    void _l
    game.finish_bookkeeping = rest
    return 'released'
  }
  if (name === 'complete_finish_bookkeeping') {
    removeLeaver()
    game.finish_bookkeeping = null
    return 'completed'
  }
  const attempts = Number(marker.attempts ?? 0) + 1
  if (attempts >= Number(args.p_max_attempts)) {
    removeLeaver()
    game.finish_bookkeeping = null
    return 'gave_up'
  }
  const { owner: _o, lease_until: _l, ...rest } = marker
  void _o
  void _l
  game.finish_bookkeeping = { ...rest, attempts }
  return 'retry'
}

/** The columns a session patch may never name (the database functions answer `invalid` BEFORE writing anything). */
const PROTECTED_PATCH_COLUMNS = ['id', 'game_id', 'created_at', 'updated_at']
function protectedPatchColumn(patch: unknown): string | null {
  return Object.keys((patch as Row | null) ?? {}).find((k) => PROTECTED_PATCH_COLUMNS.includes(k)) ?? null
}

function finishRpc(tables: Tables, name: string, args: Record<string, unknown>): unknown {
  if (
    name === 'claim_finish_bookkeeping' ||
    name === 'renew_finish_bookkeeping' ||
    name === 'release_finish_bookkeeping' ||
    name === 'complete_finish_bookkeeping' ||
    name === 'fail_finish_bookkeeping'
  )
    return bookkeepingRpc(tables, name, args)
  if (name === 'remove_scrabble_lobby_seat') {
    // One transaction under the games lock: a round that is playing and lists the player is a live leave (nothing
    // deleted); a published result keeps its seat; otherwise the seat leaves turn_order and its rows go.
    const pid = args.p_player_id as string
    const sess = tables.scrabble_sessions.find((r) => r.game_id === String(args.p_game_id).toUpperCase())
    const game = tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())
    const order = ((sess?.turn_order as string[] | undefined) ?? []) as string[]
    if (sess && sess.phase === 'playing' && order.includes(pid) && game?.status !== 'waiting') return { status: 'live' }
    if (sess && sess.phase === 'finished' && order.includes(pid) && game?.status !== 'waiting')
      return { status: 'retained' }
    // the finished round's bookkeeping still reads the seat: nothing is removed while the marker is owed
    if (sess && sess.phase === 'finished' && game?.finish_bookkeeping) return { status: 'bookkeeping_pending' }
    if (sess && order.includes(pid)) sess.turn_order = order.filter((id) => id !== pid)
    tables.scrabble_player_state = tables.scrabble_player_state.filter((x) => x.player_id !== pid)
    tables.players = tables.players.filter((x) => x.id !== pid)
    return { status: 'removed' }
  }
  if (name === 'leave_scrabble_seat' || name === 'leave_uno_seat') {
    // The live leave: claim + patch + the leaver's rows in ONE step.
    const isUno = name === 'leave_uno_seat'
    const sess = tables[isUno ? 'uno_sessions' : 'scrabble_sessions'].find(
      (r) => r.game_id === String(args.p_game_id).toUpperCase()
    )
    // a `waiting` game has no live round: its seat is a lobby seat (the caller removes it through the lobby function)
    if (tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())?.status === 'waiting')
      return { status: 'waiting' }
    // a game ended otherwise (Admin End): the result is published, the seat is retained
    if (tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())?.status === 'finished')
      return { status: 'retained' }
    if (!sess) return { status: 'invalid', reason: 'session_missing' }
    if (sess.phase === 'finished' || sess.updated_at !== args.p_expected_updated_at) return { status: 'lost' }
    // like the SQL: a patch that names a protected column (updated_at, ...) is `invalid` BEFORE any row is changed or deleted
    const leaveBad = protectedPatchColumn(args.p_session_patch)
    if (leaveBad) return { status: 'invalid', reason: `patch_column: ${leaveBad}` }
    Object.assign(sess, args.p_session_patch as Row)
    stampTurnClock(tables, String(args.p_game_id).toUpperCase(), sess, args)
    sess.updated_at = `${String(args.p_expected_updated_at)}+leave`
    const pid = args.p_player_id as string
    tables[isUno ? 'uno_player_hands' : 'scrabble_player_state'] = tables[
      isUno ? 'uno_player_hands' : 'scrabble_player_state'
    ].filter((x) => x.player_id !== pid)
    tables.players = tables.players.filter((x) => x.id !== pid)
    return { status: 'left' }
  }
  if (name === 'remove_uno_lobby_seat') {
    const pid = args.p_player_id as string
    const sess = tables.uno_sessions.find((r) => r.game_id === String(args.p_game_id).toUpperCase())
    const game = tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())
    const order = ((sess?.turn_order as string[] | undefined) ?? []) as string[]
    const marked = ((sess?.left_player_ids as string[] | undefined) ?? []).includes(pid)
    // a player who already went out keeps the placement locked in finish_order (published game only)
    if (sess && ((sess.finish_order as string[] | undefined) ?? []).includes(pid) && game?.status !== 'waiting')
      return { status: 'retained' }
    if (sess && order.includes(pid) && sess.phase !== 'finished' && game?.status !== 'waiting')
      return { status: 'live' }
    if (sess && order.includes(pid) && game?.status !== 'waiting' && !marked) return { status: 'retained' }
    // the finished round's bookkeeping still reads the seat: nothing is removed while the marker is owed
    if (sess && sess.phase === 'finished' && game?.finish_bookkeeping) return { status: 'bookkeeping_pending' }
    if (sess && order.includes(pid) && game?.status === 'waiting') sess.turn_order = order.filter((id) => id !== pid)
    tables.uno_player_hands = tables.uno_player_hands.filter((x) => x.player_id !== pid)
    tables.players = tables.players.filter((x) => x.id !== pid)
    return { status: 'removed' }
  }
  if (name === 'complete_uno_departure') {
    const pid = args.p_player_id as string
    const sess = tables.uno_sessions.find((r) => r.game_id === String(args.p_game_id).toUpperCase())
    // like the SQL: a marked leaver whose seat still exists is cleaned up (whatever the phase); anything else is `none`
    if (!sess || !((sess.left_player_ids as string[] | undefined) ?? []).includes(pid)) {
      const g = tables.games.find((x) => x.id === String(args.p_game_id).toUpperCase())
      return { status: g?.status === 'finished' ? 'none' : 'not_published' }
    }
    // like the SQL: a marker identifies its round only while the game is the published (finished) or running (active) one; a
    // `waiting` game keeps the previous round's marked session and its seat may already be a lobby seat
    if (
      !['finished', 'active'].includes(
        String(tables.games.find((x) => x.id === String(args.p_game_id).toUpperCase())?.status)
      )
    )
      return { status: 'not_published' }
    if (!tables.players.some((x) => x.id === pid)) return { status: 'already_removed' }
    // like the SQL: the finished round's bookkeeping still reads the seat, so neither the hand nor the seat is deleted while owed
    if (tables.games.find((x) => x.id === String(args.p_game_id).toUpperCase())?.finish_bookkeeping)
      return { status: 'bookkeeping_pending' }
    tables.uno_player_hands = tables.uno_player_hands.filter((x) => x.player_id !== pid)
    tables.players = tables.players.filter((x) => x.id !== pid)
    return { status: 'completed' }
  }
  if (name === 'start_uno_game' || name === 'start_scrabble_game') {
    // ONE transaction under the games lock, decided against the LOCKED row BEFORE anything is written: the lobby must be
    // `waiting`, at the round counter the caller read, with NO post-finish bookkeeping owed; then the previous deal is replaced and
    // the game is activated together with it.
    const isUno = name === 'start_uno_game'
    const gameId = String(args.p_game_id).toUpperCase()
    const game = tables.games.find((g) => g.id === gameId)
    if (!game) return { status: 'invalid', reason: 'game_missing' }
    if (game.status !== 'waiting') return { status: 'not_waiting' }
    if (args.p_sessions_played != null && Number(game.sessions_played ?? 0) !== args.p_sessions_played)
      return { status: 'round_changed' }
    if (game.finish_bookkeeping) return { status: 'bookkeeping_pending' }
    const dealt = (isUno ? args.p_hand_rows : args.p_state_rows) as Row[]
    const seated = tables.players.filter((p) => p.game_id === gameId && p.spectator !== true)
    const everySeatDealt = isUno || args.p_require_full_roster !== false
    if (
      dealt.some((d) => !seated.some((p) => p.id === d.player_id)) ||
      (everySeatDealt && seated.some((p) => !dealt.some((d) => d.player_id === p.id)))
    )
      return { status: 'invalid', reason: 'roster_changed' }
    const sessions = isUno ? 'uno_sessions' : 'scrabble_sessions'
    const rowsTable = isUno ? 'uno_player_hands' : 'scrabble_player_state'
    tables[sessions] = tables[sessions].filter((r) => r.game_id !== gameId)
    tables[rowsTable] = tables[rowsTable].filter((r) => r.game_id !== gameId)
    tables[sessions].push({ ...(args.p_session_row as Row), game_id: gameId, updated_at: T0 })
    for (const d of dealt) tables[rowsTable].push({ ...d, game_id: gameId })
    Object.assign(game, { status: 'active', session_started_at: new Date().toISOString(), replay_pending: false })
    return { status: 'started' }
  }
  if (name === 'apply_uno_move' || name === 'apply_scrabble_move') {
    // The non-finishing move: the session claim and the move's hand / state writes in one step.
    const isUno = name === 'apply_uno_move'
    const sess = tables[isUno ? 'uno_sessions' : 'scrabble_sessions'].find(
      (r) => r.game_id === String(args.p_game_id).toUpperCase()
    )
    if (!sess) return { status: 'invalid', reason: 'session_missing' }
    if (sess.phase === 'finished' || sess.updated_at !== args.p_expected_updated_at) return { status: 'lost' }
    // a move applies only to an ACTIVE game (a game ended otherwise by Admin End answers `lost`, a waiting one is invalid)
    const moveGame = tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())
    if (moveGame?.status === 'waiting') return { status: 'invalid', reason: 'game_waiting' }
    if (moveGame && moveGame.status !== 'active') return { status: 'lost' }
    const moveBad = protectedPatchColumn(args.p_session_patch)
    if (moveBad) return { status: 'invalid', reason: `patch_column: ${moveBad}` }
    Object.assign(sess, args.p_session_patch as Row)
    stampTurnClock(tables, String(args.p_game_id).toUpperCase(), sess, args)
    sess.updated_at = `${String(args.p_expected_updated_at)}+move`
    const rowsTable = isUno ? 'uno_player_hands' : 'scrabble_player_state'
    for (const w of (isUno ? args.p_hand_writes : args.p_state_writes) as Row[]) {
      const row = tables[rowsTable].find((r) => r.game_id === sess.game_id && r.player_id === w.player_id)
      if (row) Object.assign(row, { ...w, player_id: row.player_id })
    }
    for (const id of (args.p_spectator_ids as string[] | null | undefined) ?? []) {
      const player = tables.players.find((p) => p.id === id)
      if (player) player.spectator = true
    }
    return { status: 'applied' }
  }
  if (name === 'award_room_game_points_fenced' || name === 'upsert_round_facts_fenced') {
    // the lease-fenced writers: decided against the LOCKED marker (a call from another lease owner writes nothing)
    const game = tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())
    const marker = (game?.finish_bookkeeping ?? null) as Row | null
    if (!marker || marker.owner !== args.p_owner) return 'not_owner'
    if (name === 'upsert_round_facts_fenced') return 'written'
    const roomGame = (tables.room_games ?? []).find((r) => r.game_id === game?.id)
    if (!roomGame) return 'no_room_game'
    if (roomGame.points_awarded_at) return 'already_awarded'
    for (const award of args.p_awards as { member_id: string; points: number }[]) {
      const member = (tables.room_members ?? []).find((m) => m.id === award.member_id)
      if (member) {
        member.room_points = Number(member.room_points ?? 0) + award.points
        member.games_played = Number(member.games_played ?? 0) + 1
      }
    }
    roomGame.points_awarded_at = '2026-01-01T00:00:01.000Z'
    return 'awarded'
  }
  // Only the two finish functions are emulated below: an unknown RPC name must never pass as a Scrabble finish.
  if (name !== 'finish_uno_session' && name !== 'finish_scrabble_session') {
    return { status: 'invalid', reason: `unknown rpc ${name}`, games_flipped: false }
  }
  const uno = name === 'finish_uno_session'
  const sessions = uno ? 'uno_sessions' : 'scrabble_sessions'
  const rows = uno ? 'uno_player_hands' : 'scrabble_player_state'
  const gameId = String(args.p_game_id).toUpperCase()
  const game = tables.games.find((g) => g.id === gameId)
  const session = tables[sessions].find((r) => r.game_id === gameId)
  // like the SQL: a missing GAME and a missing SESSION (Play Again cleared it) are distinct answers; the app maps the latter to a lost claim
  if (!game) return { status: 'invalid', reason: 'game_missing', games_flipped: false }
  if (!session) return { status: 'invalid', reason: 'session_missing', games_flipped: false }
  const flip = (onlyActive: boolean) => {
    if (game.status !== 'active' && (onlyActive || game.status !== 'waiting')) return false
    game.status = 'finished'
    return true
  }
  const round = args.p_round as
    | { session_started_at?: unknown; sessions_played?: unknown; game_duration_seconds?: unknown }
    | null
    | undefined
  if (
    round &&
    (('sessions_played' in round && (game.sessions_played ?? null) !== round.sessions_played) ||
      ('session_started_at' in round && (game.session_started_at ?? null) !== round.session_started_at) ||
      // every supplied field is compared, a missing fixture value as null (as the SQL does)
      ('game_duration_seconds' in round && (game.game_duration_seconds ?? null) !== round.game_duration_seconds))
  ) {
    return { status: 'lost', reason: 'round', games_flipped: false }
  }
  // The leaver's hand / score row goes with the finish; the SEAT is carried in the marker the flip writes and deleted by the
  // bookkeeping that reads it (complete_finish_bookkeeping), or at once when this call writes no marker.
  const remove = (flipped: boolean) => {
    const id = (args.p_remove_player_id as string | null) ?? null
    if (!id) return
    tables[rows] = tables[rows].filter((r) => r.player_id !== id)
    if (flipped) game.finish_bookkeeping = { ...((game.finish_bookkeeping as Row | null) ?? {}), leaver: id }
    else tables.players = tables.players.filter((p) => p.id !== id)
  }
  {
    // The function rejects a payload that names a player twice (nothing is written).
    const ids = ((uno ? args.p_hand_writes : args.p_state_writes) as { player_id: string }[]).map((w) => w.player_id)
    if (new Set(ids).size !== ids.length) return { status: 'invalid', reason: 'duplicate_player', games_flipped: false }
  }
  if (session.phase === 'finished') {
    // Never removes anyone from a published result; only an ACTIVE game is flipped.
    const completed = flip(true)
    if (completed) game.finish_bookkeeping = { finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }
    return { status: 'already_finished', games_flipped: completed }
  }
  if (session.updated_at !== args.p_expected_updated_at) return { status: 'lost', games_flipped: false }
  // a `waiting` game has no live round: nothing is published for it
  if (game.status === 'waiting') return { status: 'invalid', reason: 'game_waiting', games_flipped: false }
  // a game ended otherwise (Admin End) keeps the leaver's seat: nothing is applied (a finish WITHOUT a removal still lands)
  if (args.p_remove_player_id && game.status === 'finished') return { status: 'retained', games_flipped: false }
  // a game that is no longer active has published its result: only the bare finalization of the session lands
  if (
    game.status !== 'active' &&
    (Object.keys((args.p_session_patch as Row) ?? {}).length > 0 ||
      ((uno ? args.p_hand_writes : args.p_state_writes) as unknown[]).length > 0)
  )
    return { status: 'lost', reason: 'game_ended', games_flipped: false }
  // every write target must exist for THIS game: the function rejects the whole call before changing anything
  for (const w of (uno ? args.p_hand_writes : args.p_state_writes) as Row[]) {
    if (!tables[rows].some((r) => r.game_id === gameId && r.player_id === w.player_id))
      return { status: 'invalid', reason: uno ? 'hand_write' : 'state_write', games_flipped: false }
  }
  Object.assign(session, args.p_session_patch as Row, { phase: 'finished', turn_deadline_at: null })
  session.updated_at = `${String(args.p_expected_updated_at)}+finished`
  for (const w of (uno ? args.p_hand_writes : args.p_state_writes) as Row[]) {
    const row = tables[rows].find((r) => r.player_id === w.player_id)
    if (row) Object.assign(row, { ...w, player_id: row.player_id })
  }
  const series = args.p_series as { winner_id: string; points: number } | null | undefined
  if (uno && series && game.uno_series_scoring === true && !game.uno_series_winner_id) {
    const totals = { ...((game.uno_series_scores as Record<string, number> | undefined) ?? {}) }
    totals[series.winner_id] = (totals[series.winner_id] ?? 0) + series.points
    game.uno_series_scores = totals
  }
  for (const id of (args.p_spectator_ids as string[] | null | undefined) ?? []) {
    const player = tables.players.find((p) => p.id === id)
    if (player) player.spectator = true
  }
  const flipped = flip(false)
  if (flipped) game.finish_bookkeeping = { finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }
  remove(flipped)
  return { status: 'finished', games_flipped: flipped }
}

function makeDb(
  tables: Tables,
  hooks: {
    afterSessionRead?: (table: string) => void
    failUpdates?: (table: string) => boolean
    failSelect?: (table: string) => boolean
    failDeletes?: (table: string) => boolean
    failRpc?: (name: string) => boolean
  } = {}
) {
  function builder(table: string) {
    let op: 'select' | 'update' | 'delete' = 'select'
    let vals: Row = {}
    const filters: [string, unknown][] = []
    const notFilters: [string, unknown][] = []
    let selectAfter = false
    let single = false

    const exec = (): { data: unknown; error: { message: string } | null } => {
      const rows = (tables[table] ?? []).filter(
        (r) => filters.every(([k, v]) => r[k] === v) && notFilters.every(([k, v]) => r[k] !== v)
      )
      if (op === 'update') {
        if (hooks.failUpdates?.(table)) return { data: null, error: { message: 'boom' } }
        for (const r of rows) Object.assign(r, vals)
        return { data: selectAfter ? rows.map((r) => ({ ...r })) : null, error: null }
      }
      if (op === 'delete') {
        if (hooks.failDeletes?.(table)) return { data: null, error: { message: 'secret db detail' } }
        tables[table] = (tables[table] ?? []).filter((r) => !rows.includes(r))
        return { data: null, error: null }
      }
      if (hooks.failSelect?.(table)) return { data: null, error: { message: 'boom' } }
      const copy = rows.map((r) => ({ ...r }))
      hooks.afterSessionRead?.(table)
      return { data: single ? (copy[0] ?? null) : copy, error: null }
    }

    const b: Record<string, unknown> = {
      select: () => {
        if (op === 'update') selectAfter = true
        return b
      },
      update: (v: Row) => {
        op = 'update'
        vals = v
        return b
      },
      delete: () => {
        op = 'delete'
        return b
      },
      eq: (k: string, v: unknown) => {
        filters.push([k, v])
        return b
      },
      neq: (k: string, v: unknown) => {
        notFilters.push([k, v])
        return b
      },
      in: () => b,
      order: () => b,
      maybeSingle: () => {
        single = true
        return Promise.resolve(exec())
      },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(exec()).then(res, rej),
    }
    return b
  }

  return {
    supabase: {
      from: (t: string) => builder(t),
      rpc: (name: string, args: Record<string, unknown>) =>
        Promise.resolve(
          hooks.failRpc?.(name)
            ? { data: null, error: { message: 'boom' } }
            : { data: finishRpc(tables, name, args), error: null }
        ),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    tables,
  }
}

const T0 = '2026-01-01T00:00:00.000Z'
const names = ['A', 'B', 'C', 'D'].map((id) => ({ id, game_id: 'G', name: id }))

function unoTables(): Tables {
  return {
    games: [
      {
        id: 'G',
        timer_seconds: 0,
        uno_team_mode: false,
        status: 'active',
        session_started_at: '2020-01-01T00:00:00.000Z',
        sessions_played: 1,
      },
    ],
    players: names.map((p) => ({ ...p })),
    uno_player_hands: names.map((p, i) => ({
      game_id: 'G',
      player_id: p.id,
      player_order: i,
      cards: [{ id: `${p.id}1`, color: 'red', value: '5' }],
    })),
    uno_sessions: [
      {
        game_id: 'G',
        phase: 'playing',
        turn_order: ['A', 'B', 'C', 'D'],
        current_turn_index: 0,
        direction: 1,
        finish_order: [],
        eliminated_player_ids: [],
        uno_pending_player: null,
        top_card: { id: 't', color: 'red', value: '3' },
        updated_at: T0,
      },
    ],
  }
}

// every Math.random spy is undone after each test, also when an assertion in the middle of it fails
afterEach(() => {
  vi.restoreAllMocks()
})

describe('removeUnoPlayer — concurrent leaves', () => {
  it('retries on a lost CAS so neither removal is dropped', async () => {
    const t = unoTables()
    let raced = false
    const db = makeDb(t, {
      // After the first leaver has read the session, a second leave commits first.
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || raced) return
        raced = true
        const s = t.uno_sessions[0]
        s.turn_order = ['A', 'C', 'D']
        s.updated_at = '2026-01-01T00:00:01.000Z'
        t.players = t.players.filter((p) => p.id !== 'B')
        // a committed leave_uno_seat removes the rotation entry, the seat AND the hand together
        t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id !== 'B')
      },
    })
    const res = await removeUnoPlayer(db.supabase, 'G', 'C', 'C')
    expect(res.error).toBeNull()
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'D'])
    expect(t.players.map((p) => p.id)).toEqual(['A', 'D'])
    // C's retry leaves only A and D anywhere: no orphaned hand of either leaver
    expect(t.uno_player_hands.map((h) => h.player_id).sort()).toEqual(['A', 'D'])
  })

  it('does not delete the players row and reports a conflict when the session keeps changing', async () => {
    const t = unoTables()
    let n = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions') return
        t.uno_sessions[0].updated_at = `2026-01-01T00:00:${String(++n).padStart(2, '0')}.000Z`
      },
    })
    const res = await removeUnoPlayer(db.supabase, 'G', 'C', 'C')
    expect(res.error).toBe(UNO_REMOVE_CONFLICT_ERROR)
    expect(n).toBe(4)
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.uno_player_hands.map((h) => h.player_id)).toContain('C')
  })
})

describe('removeUnoPlayer — pending decisions', () => {
  // C's leave reads phase 'playing'; A then plays a Wild (phase -> choose_color) before the write lands.
  function raceToChooseColor(t: Tables) {
    let raced = false
    return makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || raced) return
        raced = true
        const s = t.uno_sessions[0]
        s.phase = 'choose_color'
        s.status_message = 'A played a Wild — choose a colour'
        s.updated_at = '2026-01-01T00:00:01.000Z'
      },
    })
  }

  it("keeps another player's pending colour choice when someone else leaves", async () => {
    const t = unoTables()
    const db = raceToChooseColor(t)
    const res = await removeUnoPlayer(db.supabase, 'G', 'C', 'C')
    expect(res.error).toBeNull()
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'D'])
    expect(t.uno_sessions[0].phase).toBe('choose_color')
    expect(t.uno_sessions[0].status_message).toBe('A played a Wild — choose a colour')
  })

  it('cancels the pending decision when the decision owner is the one who leaves', async () => {
    const t = unoTables()
    const db = raceToChooseColor(t)
    const res = await removeUnoPlayer(db.supabase, 'G', 'A', 'A')
    expect(res.error).toBeNull()
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.uno_sessions[0].turn_order).toEqual(['B', 'C', 'D'])
  })
})

describe('removeUnoPlayer — pending decision keeps its deadline', () => {
  const DEADLINE = '2030-01-01T00:00:00.000Z'
  it("another player's leave does not restart the decision owner's timer", async () => {
    const t = unoTables()
    t.games[0].timer_seconds = 30
    Object.assign(t.uno_sessions[0], { phase: 'choose_color', turn_deadline_at: DEADLINE })
    const res = await removeUnoPlayer(makeDb(t).supabase, 'G', 'C', 'C')
    expect(res.error).toBeNull()
    expect(t.uno_sessions[0].phase).toBe('choose_color')
    expect(t.uno_sessions[0].turn_deadline_at).toBe(DEADLINE)
  })

  it("the decision owner's own leave starts the next player's timer", async () => {
    const t = unoTables()
    t.games[0].timer_seconds = 30
    Object.assign(t.uno_sessions[0], { phase: 'choose_color', turn_deadline_at: DEADLINE })
    const res = await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')
    expect(res.error).toBeNull()
    expect(t.uno_sessions[0].turn_deadline_at).not.toBe(DEADLINE)
    expect(t.uno_sessions[0].turn_deadline_at).toBeTruthy()
  })
})

describe('processUnoExpireTurn — concurrent expiry', () => {
  it('returns skipped (not an error) when another caller already handled the turn', async () => {
    const t = unoTables()
    const s = t.uno_sessions[0]
    s.turn_deadline_at = '2020-01-01T00:00:00.000Z'
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions') return
        // Read #1 is the expire handler's load; right after it, the winner auto-plays and advances.
        if (++reads !== 1) return
        s.current_turn_index = 1
        s.updated_at = '2026-01-01T00:00:05.000Z'
      },
    })
    const res = await processUnoExpireTurn(db.supabase, 'G')
    expect(res.error).toBeUndefined()
    expect(res.skipped).toBe(true)
  })
})

describe('uno actions — a competing write (e.g. a leave) after the load', () => {
  // The leave commits between the action's read and its write: the action's CAS must lose and report
  // `skipped` (the routes answer 409) instead of reporting success for a write that never landed.
  const leaveAfterRead = (t: Tables) => {
    let raced = false
    return makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || raced) return
        raced = true
        const s = t.uno_sessions[0]
        s.turn_order = ['A', 'B', 'D']
        s.updated_at = '2026-01-01T00:00:01.000Z'
      },
    })
  }

  it('processUnoPlay reports skipped and leaves the leaver-updated session untouched', async () => {
    const t = unoTables()
    const db = leaveAfterRead(t)
    const res = await processUnoPlay(db.supabase, 'G', 'A', 'A1')
    expect(res).toEqual({ skipped: true })
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'D'])
    expect(t.uno_sessions[0].current_turn_index).toBe(0)
  })

  it('processUnoPass reports skipped', async () => {
    const t = unoTables()
    t.uno_sessions[0].drawn_card_id = 'A1'
    const db = leaveAfterRead(t)
    const res = await processUnoPass(db.supabase, 'G', 'A')
    expect(res).toEqual({ skipped: true })
  })

  it('processUnoSwap reports skipped (not success) when the CAS loses', async () => {
    const t = unoTables()
    t.uno_sessions[0].phase = 'swap_target'
    const db = leaveAfterRead(t)
    const res = await processUnoSwap(db.supabase, 'G', 'A', 'B')
    expect(res).toEqual({ skipped: true })
    // Nothing was swapped.
    expect(t.uno_player_hands[0].cards).toEqual([{ id: 'A1', color: 'red', value: '5' }])
  })

  it('processUnoSwap still swaps when nothing raced', async () => {
    const t = unoTables()
    t.uno_sessions[0].phase = 'swap_target'
    const res = await processUnoSwap(makeDb(t).supabase, 'G', 'A', 'B')
    expect(res).toEqual({})
    expect(t.uno_player_hands[0].cards).toEqual([{ id: 'B1', color: 'red', value: '5' }])
  })

  it('processUnoPlay still lands when nothing raced', async () => {
    const t = unoTables()
    const db = makeDb(t)
    const res = await processUnoPlay(db.supabase, 'G', 'A', 'A1')
    expect(res.skipped).toBeUndefined()
    expect(t.uno_sessions[0].updated_at).not.toBe(T0)
  })
})

describe('processUnoExpireTurn — settlement of the delegated result', () => {
  const expiredTables = () => {
    const t = unoTables()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    return t
  }

  it('keeps a database error from the delegated play even when the session version also moved', async () => {
    const t = expiredTables()
    let reads = 0
    const db = makeDb(t, {
      failUpdates: (table) => table === 'uno_sessions',
      failRpc: (name) => name === 'finish_uno_session',
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions') return
        // Read #1 is the expire load, read #2 the delegate's: a later write bumps the version after it.
        if (++reads === 2) t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
      },
    })
    const res = await processUnoExpireTurn(db.supabase, 'G')
    expect(res.skipped).toBeUndefined()
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
  })

  it('an early version mismatch is a conflict before the delegate applies anything', async () => {
    const t = expiredTables()
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || ++reads !== 1) return
        t.uno_sessions[0].current_turn_index = 1
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:05.000Z'
      },
    })
    // A lost claim is a conflict (409 at the route); a not-yet-due poke is a plain skip.
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
  })

  it('settlement still converts a stale validation error to a conflict when the version moves AFTER the delegate loaded', async () => {
    const t = expiredTables()
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        // a competing move commits the hand AND the version together right after the DELEGATE's session copy (read #2): the delegate
        // still passes its version check, reads the new hand and fails validation; the settlement reread sees the new token
        if (table !== 'uno_sessions' || ++reads !== 2) return
        t.uno_player_hands[0].cards = [{ id: 'zzz', color: 'red', value: '5' }]
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:05.000Z'
      },
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
    // and with an UNCHANGED version the validation error is a real error, not a skip
    const same = expiredTables()
    let h2 = 0
    const db2 = makeDb(same, {
      afterSessionRead: (table) => {
        if (table === 'uno_player_hands' && ++h2 === 1)
          same.uno_player_hands[0].cards = [{ id: 'zzz', color: 'red', value: '5' }]
      },
    })
    expect((await processUnoExpireTurn(db2.supabase, 'G')).error).toBe('Card not in hand')
  })

  it('a round reset after the read (its session row is gone) is a lost claim, not a validation error', async () => {
    const t = expiredTables()
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        // Play Again deletes the session after the delegate's load; the next deal has not committed yet
        if (tb === 'uno_sessions' && ++reads === 2) {
          t.uno_sessions = []
          t.uno_player_hands = []
        }
      },
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
    // and a poke that finds NO session at all (reset, not yet re-dealt) just has nothing to expire
    expect(await processUnoExpireTurn(makeDb(t).supabase, 'G')).toEqual({ skipped: true })
  })

  it('a failed settlement reread is an internal error, never a 400-style validation error', async () => {
    const t = expiredTables()
    let reads = 0
    let sessionSelects = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        // a competing move commits the hand AND the version together, right after the delegate's session copy (read #2): the
        // delegate still passes its version check, then loads the new hand and answers "Card not in hand"
        if (tb !== 'uno_sessions' || ++reads !== 2) return
        t.uno_player_hands[0].cards = [{ id: 'zzz', color: 'red', value: '5' }]
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:05.000Z'
      },
      // loads #1 (expiry) and #2 (delegate) work; only the settlement's one-column reread (#3) fails
      failSelect: (tb) => tb === 'uno_sessions' && ++sessionSelects >= 3,
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })

  it('a delegated auto-play is bound to the session version whose deadline expired', async () => {
    const t = expiredTables()
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || ++reads !== 1) return
        // the seat on turn played a card that RENEWED its turn (new version, fresh deadline) after the expiry read
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:05.000Z'
        t.uno_sessions[0].turn_deadline_at = new Date(Date.now() + 60_000).toISOString()
      },
    })
    const calls: string[] = []
    const realRpc = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      calls.push(name)
      return realRpc(name, args)
    }
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
    expect(calls).toEqual([])
    expect(t.uno_player_hands[0].cards).toHaveLength(1)
    // a truly expired turn (nothing moved) still auto-plays
    const fresh = expiredTables()
    expect(await processUnoExpireTurn(makeDb(fresh).supabase, 'G')).toEqual({})
    expect(fresh.uno_player_hands[0].cards).toEqual([])
  })

  it('the draw delegate is bound to the expired version too', async () => {
    const t = expiredTables()
    t.uno_player_hands[0].cards = [{ id: 'A1', color: 'blue', kind: 'number', value: 9 }]
    t.uno_sessions[0].draw_pile = [{ id: 'd1', color: 'green', kind: 'number', value: 1 }]
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || ++reads !== 1) return
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:05.000Z'
        t.uno_sessions[0].turn_deadline_at = new Date(Date.now() + 60_000).toISOString()
      },
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
    expect(t.uno_player_hands[0].cards).toHaveLength(1)
  })

  it('a poke before the turn is due is a plain skip, not a conflict', async () => {
    const t = expiredTables()
    t.uno_sessions[0].turn_deadline_at = new Date(Date.now() + 60_000).toISOString()
    expect(await processUnoExpireTurn(makeDb(t).supabase, 'G')).toEqual({ skipped: true })
    t.uno_sessions[0].phase = 'finished'
    expect(await processUnoExpireTurn(makeDb(t).supabase, 'G')).toEqual({ skipped: true })
  })
})

describe('expiry and call outcomes are not mislabelled', () => {
  const bumpAfterFirstRead = (t: Tables) => {
    let raced = false
    return makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
  }
  const expiredGame = {
    id: 'G',
    status: 'active',
    session_started_at: '2020-01-01T00:00:00.000Z',
    game_duration_seconds: 60,
    uno_team_mode: false,
  } as unknown as Parameters<typeof finishExpiredUnoGame>[1]

  it('finishExpiredUnoGame reports false (not a finished round) when its finish CAS loses', async () => {
    const t = unoTables()
    t.games[0].game_duration_seconds = 60 // the snapshot's limit: every supplied round field is compared
    expect(await finishExpiredUnoGame(bumpAfterFirstRead(t).supabase, expiredGame)).toEqual({ won: false })
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it('finishExpiredUnoGame reports true when the finish lands', async () => {
    const t = unoTables()
    t.games[0].game_duration_seconds = 60
    expect(await finishExpiredUnoGame(makeDb(t).supabase, expiredGame)).toEqual({ won: true })
    expect(t.uno_sessions[0].phase).toBe('finished')
  })

  // Team-Up is disabled in No Mercy, but a lobby can still store the flag: an expiry ranks INDIVIDUALLY there (hand totals
  // A=1, B=2, C=9, D=3: team ranking would pick B from the lower-scoring team B+D, individual ranking picks A)
  const expiryTotals = (t: Tables) => {
    const hand = (i: number, value: number) =>
      (t.uno_player_hands[i].cards = [{ id: `v${i}`, color: 'blue', kind: 'number', value }])
    hand(0, 1)
    hand(1, 2)
    hand(2, 9)
    hand(3, 3)
    Object.assign(t.games[0], {
      game_duration_seconds: 60,
      uno_series_scoring: true,
      uno_series_target: 100000,
      uno_series_scores: {},
    })
  }
  const expired = (mode: string) =>
    ({ ...expiredGame, uno_team_mode: true, uno_mode: mode }) as unknown as Parameters<typeof finishExpiredUnoGame>[1]

  it('a No Mercy expiry with a stored Team-Up flag ranks individually and scores the series for that winner', async () => {
    const t = unoTables()
    expiryTotals(t)
    expect(await finishExpiredUnoGame(makeDb(t).supabase, expired('no_mercy'))).toEqual({ won: true })
    expect(t.uno_sessions[0].winner_player_id).toBe('A')
    expect(Object.keys(t.games[0].uno_series_scores as Record<string, number>)).toEqual(['A'])
  })

  it('a Classic Team-Up expiry keeps the team ranking', async () => {
    const t = unoTables()
    expiryTotals(t)
    expect(await finishExpiredUnoGame(makeDb(t).supabase, expired('classic'))).toEqual({ won: true })
    expect(t.uno_sessions[0].winner_player_id).toBe('B')
  })

  it('a "nobody can play" finish that loses its CAS reports skipped, not success', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 't', color: 'blue', kind: 'skip' },
      draw_pile: [],
      discard_pile: [],
    })
    expect(await processUnoDraw(bumpAfterFirstRead(t).supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(t.uno_sessions[0].phase).toBe('playing')
    const t2 = unoTables()
    Object.assign(t2.uno_sessions[0], {
      top_card: { id: 't', color: 'blue', kind: 'skip' },
      draw_pile: [],
      discard_pile: [],
    })
    expect(await processUnoDraw(makeDb(t2).supabase, 'G', 'A')).toEqual({})
    expect(t2.uno_sessions[0].phase).toBe('finished')
  })

  // The current player holds no cards: expiry just advances the turn, and that write can lose its CAS.
  const emptyHandTables = () => {
    const t = unoTables()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    t.uno_player_hands[0].cards = []
    return t
  }

  it('expiry of an empty-handed seat reports skipped, not success, when its write loses the CAS', async () => {
    const t = emptyHandTables()
    const res = await processUnoExpireTurn(bumpAfterFirstRead(t).supabase, 'G')
    expect(res).toEqual({ skipped: true, conflict: true })
    expect(t.uno_sessions[0].current_turn_index).toBe(0)
  })

  it('expiry of an empty-handed seat reports a database error instead of success', async () => {
    const t = emptyHandTables()
    const res = await processUnoExpireTurn(makeDb(t, { failRpc: (n) => n === 'apply_uno_move' }).supabase, 'G')
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
  })

  it('expiry of an empty-handed seat still advances the turn when nothing raced', async () => {
    const t = emptyHandTables()
    expect(await processUnoExpireTurn(makeDb(t).supabase, 'G')).toEqual({})
    expect(t.uno_sessions[0].current_turn_index).toBe(1)
  })

  it('processUnoCall: a failed stats read does not block the call (only the credit is skipped)', async () => {
    const t = unoTables()
    t.uno_sessions[0].uno_pending_player = 'A'
    const db = makeDb(t, { failSelect: (tb) => tb === 'uno_player_hands' })
    expect(await processUnoCall(db.supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].uno_called).toBe(true)
    // no stats were written (nothing to overwrite a concurrent move's counters with)
    expect(t.uno_player_hands[0].stats ?? {}).toEqual({})
  })

  it('processUnoCall reports skipped when the CAS loses, an error when the write fails, success otherwise', async () => {
    const mk = () => {
      const t = unoTables()
      t.uno_sessions[0].uno_pending_player = 'A'
      return t
    }
    const lost = mk()
    expect(await processUnoCall(bumpAfterFirstRead(lost).supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(lost.uno_sessions[0].uno_called).toBeUndefined()
    // a call that lost to a move credits nothing: the move's counters are not replaced by an older object
    expect(lost.uno_player_hands[0].stats ?? {}).toEqual({})
    const failed = await processUnoCall(makeDb(mk(), { failRpc: (n) => n === 'apply_uno_move' }).supabase, 'G', 'A')
    expect(failed.error).toBe(INTERNAL_ERROR_MESSAGE)
    const ok = mk()
    const okDb = makeDb(ok)
    const okRec = recordWrites(okDb)
    expect(await processUnoCall(okDb.supabase, 'G', 'A')).toEqual({})
    expect(ok.uno_sessions[0].uno_called).toBe(true)
    // ONE move call carries A's credit; no separate write credits the stat
    const callMoves = okRec.rpcs.filter((c) => c.name === 'apply_uno_move')
    expect(callMoves).toHaveLength(1)
    expect(
      (callMoves[0].args.p_hand_writes as { player_id: string; stats?: Record<string, number> }[]).find(
        (w) => w.player_id === 'A'
      )?.stats?.uno_uno_calls
    ).toBe(1)
    expect(okRec.mutations).toEqual([])
    // the credit rides in the same version-checked write as the call itself
    expect((ok.uno_player_hands[0].stats as Record<string, number>).uno_uno_calls).toBe(1)
  })
})

describe('processUnoCall — counters committed by a move in between are never restored', () => {
  it('a Jump-In that commits new counters after the call read them makes the call lose; the counters stay those of the move', async () => {
    const t = unoTables()
    t.uno_sessions[0].uno_pending_player = 'A'
    t.uno_player_hands[0].stats = { uno_uno_calls: 0 }
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        // after the call has READ its counters (the snapshot it would fold into)
        if (tb !== 'uno_player_hands' || raced) return
        raced = true
        // the other move committed its counters and a new session version
        t.uno_player_hands[0].stats = { uno_uno_calls: 0, uno_jump_ins: 1 }
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
      },
    })
    expect(await processUnoCall(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(t.uno_player_hands[0].stats).toEqual({ uno_uno_calls: 0, uno_jump_ins: 1 })
  })
})

describe('removeUnoPlayer — stacked Wild Draw Four penalty (phase playing)', () => {
  // Stacking on: A played +4, B stacked +4 (total 8) ... here C is the target holding the pending +8,
  // played last by A. Penalty stays in phase 'playing' on the current player (index 2 = C).
  function stackedTables() {
    const t = unoTables()
    t.games[0].uno_stacking = true
    const s = t.uno_sessions[0]
    s.phase = 'playing'
    s.current_turn_index = 2
    s.wd4_player_id = 'A'
    s.challenge_prev_color = 'red'
    s.draw_penalty = 8
    s.draw_penalty_kind = 'wild_draw4'
    s.draw_pile = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, color: 'blue', value: '1' }))
    s.discard_pile = []
    return t
  }
  const handCount = (t: Tables, id: string) =>
    ((t.uno_player_hands.find((h) => h.player_id === id)?.cards as unknown[]) ?? []).length

  it('a challenge after the +4 player leaves is a plain accept: target draws exactly the stack and is skipped', async () => {
    const t = stackedTables()
    const db = makeDb(t)
    const res = await removeUnoPlayer(db.supabase, 'G', 'A', 'A')
    expect(res.error).toBeNull()
    expect(t.uno_sessions[0].wd4_player_id).toBeNull()
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.uno_sessions[0].draw_penalty).toBe(8)
    // turn_order is now [B, C, D]; C (the target) sits at index 1.
    expect(t.uno_sessions[0].turn_order).toEqual(['B', 'C', 'D'])
    expect(t.uno_sessions[0].current_turn_index).toBe(1)

    const before = handCount(t, 'C')
    const out = await processUnoChallenge(db.supabase, 'G', 'C', true)
    expect(out.error).toBeUndefined()
    // Exactly the pending stack (8): no failed-challenge extra.
    expect(handCount(t, 'C') - before).toBe(8)
    const s = t.uno_sessions[0]
    expect(s.draw_penalty).toBe(0)
    expect(s.draw_penalty_kind).toBeNull()
    expect(s.current_turn_index).toBe(2) // skipped past C to D
  })

  it('reports the cards actually drawn, not the pending stack, when the deck runs short', async () => {
    const t = stackedTables()
    t.uno_sessions[0].draw_pile = [
      { id: 'p0', color: 'blue', value: '1' },
      { id: 'p1', color: 'blue', value: '2' },
    ]
    const db = makeDb(t)
    await removeUnoPlayer(db.supabase, 'G', 'A', 'A')
    const before = handCount(t, 'C')
    const out = await processUnoChallenge(db.supabase, 'G', 'C', true)
    expect(out.error).toBeUndefined()
    expect(handCount(t, 'C') - before).toBe(2)
    expect(String(t.uno_sessions[0].status_message)).toContain('drew 2 ')
  })

  it('still refuses a challenge from a player who is not the current player', async () => {
    const t = stackedTables()
    const db = makeDb(t)
    await removeUnoPlayer(db.supabase, 'G', 'A', 'A')
    const out = await processUnoChallenge(db.supabase, 'G', 'D', true)
    expect(out.error).toBe('Not your decision')
    expect(t.uno_sessions[0].draw_penalty).toBe(8)
  })

  it('refuses a challenge when no stacked penalty is pending', async () => {
    const t = stackedTables()
    t.uno_sessions[0].draw_penalty = 0
    t.uno_sessions[0].wd4_player_id = null
    const db = makeDb(t)
    const out = await processUnoChallenge(db.supabase, 'G', 'C', true)
    expect(out.error).toBe('No Wild Draw Four to challenge')
  })

  it('non-leaver case unchanged: challenge is adjudicated against the +4 player real hand', async () => {
    const t = stackedTables()
    t.uno_player_hands.find((h) => h.player_id === 'A')!.cards = [{ id: 'A1', color: 'red', value: '5' }]
    const db = makeDb(t)
    const beforeA = handCount(t, 'A')
    const out = await processUnoChallenge(db.supabase, 'G', 'C', true)
    expect(out.error).toBeUndefined()
    // A held red (prev colour): challenge succeeds, A draws the stack.
    expect(handCount(t, 'A') - beforeA).toBe(8)
  })
})

describe('removeUnoPlayer — Wild Draw Four challenge', () => {
  // A (index 0) played a Wild Draw Four; B (index 1) owns the challenge window.
  function wd4Tables(handOfA: Row[]) {
    const t = unoTables()
    const s = t.uno_sessions[0]
    s.phase = 'challenge_window'
    s.current_turn_index = 1
    s.wd4_player_id = 'A'
    s.challenge_prev_color = 'red'
    s.draw_penalty = 4
    s.draw_penalty_kind = 'wild_draw4'
    s.draw_pile = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, color: 'blue', value: '1' }))
    s.discard_pile = []
    t.uno_player_hands.find((h) => h.player_id === 'A')!.cards = handOfA
    return t
  }
  const handCount = (t: Tables, id: string) =>
    ((t.uno_player_hands.find((h) => h.player_id === id)?.cards as unknown[]) ?? []).length

  it('drops the challenge when the +4 player leaves, so a later challenge is a plain accept (no failed-challenge penalty)', async () => {
    // A held a red card (the challenge would have WON); either way B must not be punished.
    const t = wd4Tables([{ id: 'A1', color: 'red', value: '5' }])
    const db = makeDb(t)
    const res = await removeUnoPlayer(db.supabase, 'G', 'A', 'A')
    expect(res.error).toBeNull()
    const s = t.uno_sessions[0]
    expect(s.turn_order).toEqual(['B', 'C', 'D'])
    expect(s.phase).toBe('challenge_window')
    expect(s.wd4_player_id).toBeNull()
    expect(s.challenge_prev_color).toBeNull()

    const before = handCount(t, 'B')
    const out = await processUnoChallenge(db.supabase, 'G', 'B', true)
    expect(out.error).toBeUndefined()
    // Exactly the +4, not +6 (failed-challenge extra).
    expect(handCount(t, 'B') - before).toBe(4)
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it('a won challenge reports the cards the bluffer ACTUALLY draws when the deck runs short', async () => {
    const t = wd4Tables([{ id: 'A1', color: 'red', value: '5' }])
    t.uno_sessions[0].draw_pile = [
      { id: 'p0', color: 'blue', value: '1' },
      { id: 'p1', color: 'blue', value: '2' },
    ]
    const before = handCount(t, 'A')
    expect((await processUnoChallenge(makeDb(t).supabase, 'G', 'B', true)).error).toBeUndefined()
    const drawn = handCount(t, 'A') - before
    expect(drawn).toBe(2)
    expect(String(t.uno_sessions[0].status_message)).toContain('draws 2.')
    expect(String(t.uno_sessions[0].status_message)).not.toContain('draws 4')
  })

  it('Team-Up: the +4 player leaving also drops the challenge', async () => {
    const t = wd4Tables([{ id: 'A1', color: 'red', value: '5' }])
    t.games[0].uno_team_mode = true
    const res = await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')
    expect(res.error).toBeNull()
    const s = t.uno_sessions[0]
    expect(s.left_player_ids).toEqual(['A'])
    expect(s.wd4_player_id).toBeNull()
    expect(s.challenge_prev_color).toBeNull()
  })

  it('keeps the challenge intact when an unrelated player leaves', async () => {
    const t = wd4Tables([{ id: 'A1', color: 'red', value: '5' }])
    const db = makeDb(t)
    const res = await removeUnoPlayer(db.supabase, 'G', 'D', 'D')
    expect(res.error).toBeNull()
    const s = t.uno_sessions[0]
    expect(s.phase).toBe('challenge_window')
    expect(s.wd4_player_id).toBe('A')
    expect(s.challenge_prev_color).toBe('red')
    const before = handCount(t, 'A')
    const out = await processUnoChallenge(db.supabase, 'G', 'B', true)
    expect(out.error).toBeUndefined()
    // Challenge still adjudicated against A's real hand: A held red, so A draws 4.
    expect(handCount(t, 'A') - before).toBe(4)
  })
})

describe('session lookup errors on leave', () => {
  it('uno: a failed lookup returns the internal error and deletes nothing', async () => {
    const t = unoTables()
    const res = await removeUnoPlayer(makeDb(t, { failSelect: (tb) => tb === 'uno_sessions' }).supabase, 'G', 'C', 'C')
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.uno_player_hands.map((h) => h.player_id)).toContain('C')
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'C', 'D'])
  })

  it('uno: a successful lookup with no session row still cleans up', async () => {
    const t = unoTables()
    t.uno_sessions = []
    expect((await removeUnoPlayer(makeDb(t).supabase, 'G', 'C', 'C')).error).toBeNull()
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })
})

describe('uno draw — deck runs out in No Mercy', () => {
  const light = (id: string) => ({ id, color: 'red', kind: 'number', value: 5 })
  function noMercy(): Tables {
    const t = unoTables()
    t.games[0].uno_mode = 'no_mercy'
    t.uno_player_hands.forEach((h) => {
      h.cards = [light(`${h.player_id}1`)]
    })
    return t
  }
  const lostCas = (t: Tables) => {
    let raced = false
    return makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
  }

  const midPenalty = () => {
    const t = noMercy()
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [{ id: 'w1', color: 'wild', kind: 'wild' }],
      discard_pile: [],
      draw_penalty: 6,
      draw_penalty_kind: 'draw2',
      draw_stack_chain: 0,
    })
    return t
  }

  it('mid-penalty: a finish that loses its CAS reports skipped, one that lands reports success', async () => {
    const lost = midPenalty()
    const before = JSON.stringify({ hands: lost.uno_player_hands, pile: lost.uno_sessions[0].draw_pile })
    expect(await processUnoDraw(lostCas(lost).supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(lost.uno_sessions[0].phase).toBe('playing')
    // Nothing was written before the claim: A's hand and the stored pile are exactly what they were.
    expect(JSON.stringify({ hands: lost.uno_player_hands, pile: lost.uno_sessions[0].draw_pile })).toBe(before)
    const won = midPenalty()
    expect(await processUnoDraw(makeDb(won).supabase, 'G', 'A')).toEqual({})
    expect(won.uno_sessions[0].phase).toBe('finished')
    // The Wild reached A's hand exactly once, and the stored pile no longer holds it.
    const aCards = won.uno_player_hands[0].cards as { id: string }[]
    expect(aCards.filter((c) => c.id === 'w1')).toHaveLength(1)
    expect(won.uno_sessions[0].draw_pile).toEqual([])
  })

  it('mid-penalty: a database error on the finish claim writes nothing either', async () => {
    const t = midPenalty()
    const before = JSON.stringify({ hands: t.uno_player_hands, pile: t.uno_sessions[0].draw_pile })
    // Only the finish is made to fail: a regression that sent this through apply_uno_move would then WRITE and be caught.
    const db = makeDb(t, { failRpc: (n) => n === 'finish_uno_session' })
    const calls: string[] = []
    const realRpc = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      calls.push(name)
      return realRpc(name, args)
    }
    const res = await processUnoDraw(db.supabase, 'G', 'A')
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(calls.filter((c) => c === 'finish_uno_session')).toHaveLength(1)
    expect(calls).not.toContain('apply_uno_move')
    expect(JSON.stringify({ hands: t.uno_player_hands, pile: t.uno_sessions[0].draw_pile })).toBe(before)
  })

  const roulette = () => {
    const t = noMercy()
    Object.assign(t.uno_sessions[0], {
      phase: 'color_roulette',
      color_roulette_player_id: 'A',
      required_color: 'blue',
      draw_pile: [],
      discard_pile: [],
    })
    return t
  }

  it('roulette: a finish that loses its CAS reports skipped, one that lands reports success', async () => {
    const lost = roulette()
    expect(await processUnoDraw(lostCas(lost).supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(lost.uno_sessions[0].phase).toBe('color_roulette')
    const won = roulette()
    expect(await processUnoDraw(makeDb(won).supabase, 'G', 'A')).toEqual({})
    expect(won.uno_sessions[0].phase).toBe('finished')
  })
})

function scrabbleTables(): Tables {
  return {
    games: [
      {
        id: 'G',
        timer_seconds: 0,
        status: 'active',
        session_started_at: '2020-01-01T00:00:00.000Z',
        sessions_played: 1,
      },
    ],
    players: names.slice(0, 3).map((p) => ({ ...p })),
    scrabble_player_state: names
      .slice(0, 3)
      .map((p) => ({ id: `st-${p.id}`, game_id: 'G', player_id: p.id, score: 0, timed_out: false })),
    scrabble_sessions: [
      {
        game_id: 'G',
        phase: 'playing',
        turn_order: ['A', 'B', 'C'],
        current_turn_index: 0,
        consecutive_passes: 0,
        clock_mode: 'turn',
        updated_at: T0,
      },
    ],
  }
}

describe('Team-Up leave hardening', () => {
  const teamTables = () => {
    const t = unoTables()
    t.games[0].uno_team_mode = true
    return t
  }

  it('a failed game-settings read stops the leave: nothing changes (never read as "not Team-Up")', async () => {
    const t = teamTables()
    const before = JSON.stringify([t.uno_sessions, t.players, t.uno_player_hands])
    let sessionReads = 0
    const db = makeDb(t, {
      // the session lookup works; only the games settings read fails
      failSelect: (tb) => tb === 'games' && ++sessionReads >= 1,
    })
    expect(await removeUnoPlayer(db.supabase, 'G', 'A', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(JSON.stringify([t.uno_sessions, t.players, t.uno_player_hands])).toBe(before)
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'C', 'D'])
  })

  it('a retry of an already-committed Team-Up departure is cleanup only and never reopens the resolved decision', async () => {
    const t = teamTables()
    // A's departure committed and C already chose Continue: play is back on, A is marked left, A's rows remain
    Object.assign(t.uno_sessions[0], { phase: 'playing', left_player_ids: ['A'], current_turn_index: 3 })
    const before = t.uno_sessions[0].updated_at
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.uno_sessions[0].team_decider_id ?? null).toBeNull()
    expect(t.uno_sessions[0].updated_at).toBe(before)
    // the function deletes a marked leaver's rows whatever the phase: the retry completes the departure, and the session
    // (its phase, its decider, its version) is left exactly as it was
    expect(t.players.map((p) => p.id)).not.toContain('A')
    expect(t.uno_player_hands.map((h) => h.player_id)).not.toContain('A')
    expect(t.uno_sessions[0].left_player_ids).toEqual(['A'])
  })

  it('a marked leaver holding a playable card does not keep an empty-deck round alive', async () => {
    const t = teamTables()
    Object.assign(t.uno_sessions[0], {
      left_player_ids: ['C'],
      top_card: { id: 't', color: 'blue', kind: 'skip' },
      draw_pile: [],
      discard_pile: [],
    })
    t.uno_player_hands[0].cards = [{ id: 'A1', color: 'red', kind: 'number', value: 5 }]
    t.uno_player_hands[1].cards = [{ id: 'B1', color: 'red', kind: 'number', value: 7 }]
    t.uno_player_hands[2].cards = [{ id: 'C1', color: 'blue', kind: 'number', value: 1 }] // playable, but C has left
    t.uno_player_hands[3].cards = [{ id: 'D1', color: 'red', kind: 'number', value: 9 }]
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('finished')
  })

  it('a hand row of a seat that already left turn_order (hand not yet deleted) does not keep the round alive', async () => {
    const t = teamTables()
    t.games[0].uno_team_mode = false
    Object.assign(t.uno_sessions[0], {
      turn_order: ['A', 'B', 'C'],
      top_card: { id: 't', color: 'blue', kind: 'skip' },
      draw_pile: [],
      discard_pile: [],
    })
    t.uno_player_hands[0].cards = [{ id: 'A1', color: 'red', kind: 'number', value: 5 }]
    t.uno_player_hands[1].cards = [{ id: 'B1', color: 'red', kind: 'number', value: 7 }]
    t.uno_player_hands[2].cards = [{ id: 'C1', color: 'red', kind: 'number', value: 9 }]
    // D left (the seat is out of turn_order) but D's hand row, with the only playable card, is still there
    t.uno_player_hands[3].cards = [{ id: 'D1', color: 'blue', kind: 'number', value: 1 }]
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('finished')
  })

  it('a marked leaver cannot be a 7-swap target', async () => {
    const t = teamTables()
    Object.assign(t.uno_sessions[0], { phase: 'swap_target', left_player_ids: ['C'] })
    expect(await processUnoSwap(makeDb(t).supabase, 'G', 'A', 'C')).toEqual({ error: 'That player is not in the game' })
  })

  it('a marked leaver does not count as standing: the Mercy knockout that leaves one live seat ends the round', async () => {
    const t = teamTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_team_mode: false, uno_no_mercy_win: 'last_standing' })
    Object.assign(t.uno_sessions[0], {
      left_player_ids: ['C', 'D'],
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [
        { id: 'd1', color: 'red', kind: 'number', value: 4 },
        { id: 'd2', color: 'red', kind: 'number', value: 4 },
      ],
      draw_penalty: 2,
      draw_penalty_kind: 'draw2',
    })
    t.uno_player_hands[0].cards = Array.from({ length: 23 }, (_, i) => ({
      id: `A${i}`,
      color: 'blue',
      kind: 'number',
      value: 5,
    }))
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('B')
  })

  it('a marked leaver is out of the 0 rotation before and after the hand row is deleted', async () => {
    for (const handDeleted of [false, true]) {
      const t = teamTables()
      Object.assign(t.games[0], { uno_mode: 'classic', uno_zero_seven: true })
      Object.assign(t.uno_sessions[0], {
        left_player_ids: ['A'],
        current_turn_index: 3,
        top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      })
      t.uno_player_hands[0].cards = [{ id: 'A1', color: 'red', kind: 'number', value: 8 }]
      t.uno_player_hands[1].cards = [{ id: 'B1', color: 'red', kind: 'number', value: 4 }]
      t.uno_player_hands[2].cards = [{ id: 'C1', color: 'red', kind: 'number', value: 5 }]
      t.uno_player_hands[3].cards = [
        { id: 'zero', color: 'red', kind: 'number', value: 0 },
        { id: 'D2', color: 'blue', kind: 'number', value: 6 },
      ]
      if (handDeleted) t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id !== 'A')
      expect(await processUnoPlay(makeDb(t).supabase, 'G', 'D', 'zero')).toEqual({})
      // B, C and D rotate among themselves: A's hand never moves and nobody receives it
      const byId = (id: string) =>
        (t.uno_player_hands.find((h) => h.player_id === id)?.cards as { id: string }[] | undefined) ?? []
      const all = ['B', 'C', 'D'].flatMap((id) => byId(id).map((c) => c.id))
      expect(all).not.toContain('A1')
      expect([...all].sort()).toEqual(['B1', 'C1', 'D2'])
      // ownership: each hand moved one seat forward (B -> C, C -> D, D -> B)
      expect(byId('B').map((c) => c.id)).toEqual(['D2'])
      expect(byId('C').map((c) => c.id)).toEqual(['B1'])
      expect(byId('D').map((c) => c.id)).toEqual(['C1'])
      if (!handDeleted) expect(byId('A').map((c) => c.id)).toEqual(['A1'])
    }
  })
})

describe('a Team-Up leaver is skipped as soon as the marker commits', () => {
  it('a normal play from D in [A,B,C,D] selects B both before and after A hand row is deleted', async () => {
    for (const handDeleted of [false, true]) {
      const t = unoTables()
      // Team-Up in Classic: the leaver stays in the rotation (seat parity), so the skip is what moves the turn
      Object.assign(t.games[0], { uno_mode: 'classic', uno_team_mode: true })
      Object.assign(t.uno_sessions[0], {
        left_player_ids: ['A'],
        current_turn_index: 3,
        top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      })
      t.uno_player_hands[3].cards = [
        { id: 'D1', color: 'red', kind: 'number', value: 5 },
        { id: 'D2', color: 'blue', kind: 'number', value: 9 },
      ]
      if (handDeleted) t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id !== 'A')
      expect(await processUnoPlay(makeDb(t).supabase, 'G', 'D', 'D1')).toEqual({})
      expect(t.uno_sessions[0].current_turn_index).toBe(1)
    }
  })
})

describe('a move with several knockout candidates plans every one before the round ends', () => {
  const cards = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, color: 'blue', kind: 'number', value: 5 }))

  it('a 7-swap that pushes BOTH swappers over the limit knocks both out (last_standing): neither keeps its cards or its seat', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_team_mode: false, uno_no_mercy_win: 'last_standing' })
    Object.assign(t.uno_sessions[0], {
      phase: 'swap_target',
      left_player_ids: ['C', 'D'],
      current_turn_index: 0,
      draw_pile: [{ id: 'd1', color: 'red', kind: 'number', value: 4 }],
    })
    t.uno_player_hands[0].cards = cards('A', 26)
    t.uno_player_hands[1].cards = cards('B', 27)
    expect(await processUnoSwap(makeDb(t).supabase, 'G', 'A', 'B')).toEqual({})
    // the first candidate alone would have left B "last standing"; B is a candidate of the SAME move
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A', 'B'])
    expect(t.uno_player_hands.find((h) => h.player_id === 'A')?.cards).toEqual([])
    expect(t.uno_player_hands.find((h) => h.player_id === 'B')?.cards).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBeNull()
    expect(t.players.filter((p) => p.spectator === true).map((p) => p.id)).toEqual(['A', 'B'])
  })
})

describe('planMercyKnockout end conditions (first_out and last_standing)', () => {
  const card = (id: string) => ({ id, color: 'blue', kind: 'number', value: 5 })
  const lastSeat = (winCondition: string, finishOrder: string[] = []) => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_no_mercy_win: winCondition })
    // B, C and D are already knocked out; A is the last seat and is knocked out by this forced draw
    Object.assign(t.uno_sessions[0], {
      eliminated_player_ids: ['B', 'C', 'D'],
      finish_order: finishOrder,
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [
        { ...card('d1'), color: 'red' },
        { ...card('d2'), color: 'red' },
      ],
      draw_penalty: 2,
      draw_penalty_kind: 'draw2',
    })
    t.uno_player_hands[0].cards = Array.from({ length: 23 }, (_, i) => card(`A${i}`))
    for (const i of [1, 2, 3]) t.uno_player_hands[i].cards = []
    return t
  }

  it.each(['first_out', 'last_standing'])('%s: knocking out the last standing seat ends the round', async (mode) => {
    const t = lastSeat(mode)
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['B', 'C', 'D', 'A'])
  })

  it('first_out with a survivor still standing: the round continues', async () => {
    const t = lastSeat('first_out')
    t.uno_sessions[0].eliminated_player_ids = ['C', 'D']
    t.uno_player_hands[1].cards = [card('B1')]
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('playing')
  })
})

describe('removeUnoPlayer — retention applies to a published game only', () => {
  it('a reopened lobby (game waiting) whose old finished session still lists the player drops the seat', async () => {
    const t = unoTables()
    t.games[0].status = 'waiting'
    t.uno_sessions[0].phase = 'finished'
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('C')
    expect(t.uno_player_hands.map((h) => h.player_id)).not.toContain('C')
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'D'])
  })

  it('the finish_order guard keeps a finisher only while the game is published', async () => {
    const published = unoTables()
    Object.assign(published.uno_sessions[0], { phase: 'finished', finish_order: ['C'] })
    published.games[0].status = 'finished'
    expect(await removeUnoPlayer(makeDb(published).supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(published.players.map((p) => p.id)).toContain('C')
    const reopened = unoTables()
    Object.assign(reopened.uno_sessions[0], { phase: 'finished', finish_order: ['C'] })
    reopened.games[0].status = 'waiting'
    expect(await removeUnoPlayer(makeDb(reopened).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(reopened.players.map((p) => p.id)).not.toContain('C')
  })

  it('a failed lobby decision stops the leave and removes nothing', async () => {
    const t = unoTables()
    t.uno_sessions[0].phase = 'finished'
    const res = await removeUnoPlayer(
      makeDb(t, { failRpc: (n) => n === 'remove_uno_lobby_seat' }).supabase,
      'G',
      'C',
      'C'
    )
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(t.players.map((p) => p.id)).toContain('C')
  })

  it('retention is never decided from the app reads: the games row is not consulted by the leave', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { phase: 'finished' })
    t.games[0].status = 'finished'
    const db = makeDb(t, { failSelect: (tb) => tb === 'games' })
    // a games read would fail the leave; the locked function decides alone
    expect(await removeUnoPlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
  })
})

describe('the turn passes in the DIRECTION of play, skipping seats that are out, when the seat on turn leaves', () => {
  it('forward play: the next seat after the leaver takes the turn', async () => {
    const t = unoTables()
    t.uno_sessions[0].current_turn_index = 1
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'C', 'D'])
    expect(t.uno_sessions[0].current_turn_index).toBe(1) // C
  })

  it('reverse play: the seat BEFORE the leaver takes the turn', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { current_turn_index: 2, direction: -1 })
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'D'])
    expect(t.uno_sessions[0].current_turn_index).toBe(1) // B, not D
  })

  it('a seat that already went out (no cards) is skipped', async () => {
    const t = unoTables()
    t.uno_sessions[0].current_turn_index = 1
    t.uno_player_hands.find((h) => h.player_id === 'C')!.cards = []
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'C', 'D'])
    expect(t.uno_sessions[0].current_turn_index).toBe(2) // D, because C is out
  })

  it('the draw the leaver made does not follow the turn: the next seat starts clean; an unrelated leave keeps it', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { current_turn_index: 2, direction: -1, drawn_card_id: 'C-drawn' })
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.uno_sessions[0].drawn_card_id ?? null).toBeNull()
    const keep = unoTables()
    Object.assign(keep.uno_sessions[0], { current_turn_index: 2, drawn_card_id: 'C-drawn' })
    expect(await removeUnoPlayer(makeDb(keep).supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(keep.uno_sessions[0].drawn_card_id).toBe('C-drawn')
  })

  it('a leaver who is not on turn does not move the turn', async () => {
    const t = unoTables()
    t.uno_sessions[0].current_turn_index = 2
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.uno_sessions[0].current_turn_index).toBe(1) // still C
  })
})

describe('an old deal under a game that never activated (waiting) is a lobby, not a live round', () => {
  it('the last standing seat leaving a round of knocked-out seats records no winner (never turn_order[0])', async () => {
    const t = unoTables()
    // B, C and D were knocked out and stay in turn_order; A is the lone survivor and leaves
    t.uno_sessions[0].eliminated_player_ids = ['B', 'C', 'D']
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id ?? null).toBeNull()
  })

  it('a two-seat Uno leave removes the seat and publishes no winner', async () => {
    const t = unoTables()
    t.games[0].status = 'waiting'
    t.uno_sessions[0].turn_order = ['A', 'B']
    t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).toEqual(['A'])
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.uno_sessions[0].winner_player_id).toBeUndefined()
    expect(t.games[0].status).toBe('waiting')
  })

  it('a two-seat Scrabble leave removes the seat and publishes no winner', async () => {
    const t = scrabbleTables()
    t.games[0].status = 'waiting'
    t.scrabble_sessions[0].turn_order = ['A', 'B']
    t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
    t.scrabble_player_state = t.scrabble_player_state.filter((x) => x.player_id === 'A' || x.player_id === 'B')
    expect(await removeScrabblePlayer(makeDb(t).supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).toEqual(['A'])
    expect(t.scrabble_player_state.map((x) => x.player_id)).toEqual(['A'])
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('waiting')
  })
})

describe('a three-seat leave from a waiting game with an orphan live session is a lobby leave', () => {
  it('uno: the seat is removed as a lobby seat, the orphan session is not patched', async () => {
    const t = unoTables()
    t.games[0].status = 'waiting'
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await removeUnoPlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('C')
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'D'])
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.uno_sessions[0].status_message ?? '').not.toMatch(/left/)
    expect(rec.rpcs.map((c) => c.name)).toEqual(['leave_uno_seat', 'remove_uno_lobby_seat'])
  })

  it('scrabble: the seat is removed as a lobby seat, the orphan session is not patched', async () => {
    const t = scrabbleTables()
    t.games[0].status = 'waiting'
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('C')
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B'])
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(rec.rpcs.map((c) => c.name)).toEqual(['leave_scrabble_seat', 'remove_scrabble_lobby_seat'])
  })
})

describe('a reopened-lobby leave while the finished round still owes its bookkeeping', () => {
  /**
   * The lobby function answers `bookkeeping_pending` for as long as the marker is owed. The marker is cleared only when the
   * fake bookkeeping (`claim_finish_bookkeeping`) is allowed to complete; with `canComplete` false it stays owed.
   */
  const owed = (db: ReturnType<typeof makeDb>, lobbyRpc: string, canComplete: boolean) => {
    const names: string[] = []
    const real = db.supabase.rpc
    let pending = true
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      names.push(name)
      // the lease is claimed and the job runs; the marker clears only when the fake observes its COMPLETION
      if (name === 'claim_finish_bookkeeping')
        return Promise.resolve({
          data: canComplete
            ? { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }
            : { status: 'held' },
          error: null,
        })
      if (name === 'renew_finish_bookkeeping') return Promise.resolve({ data: 'renewed', error: null })
      if (name === 'complete_finish_bookkeeping') {
        pending = false
        return Promise.resolve({ data: 'completed', error: null })
      }
      if (name === lobbyRpc && pending) return Promise.resolve({ data: { status: 'bookkeeping_pending' }, error: null })
      return real(name, args)
    }
    return names
  }

  it('uno: the owed bookkeeping is run, nothing is removed meanwhile, then the leave is decided again', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { phase: 'finished' })
    t.games[0].status = 'waiting'
    const db = makeDb(t)
    const names = owed(db, 'remove_uno_lobby_seat', true)
    expect(await removeUnoPlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    // the job really ran (claimed, heartbeats, completed) BEFORE the leave was decided again
    expect(names.filter((n) => n !== 'renew_finish_bookkeeping')).toEqual([
      'remove_uno_lobby_seat',
      'claim_finish_bookkeeping',
      'complete_finish_bookkeeping',
      'remove_uno_lobby_seat',
    ])
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })

  it('uno: while the bookkeeping cannot be completed the seat stays and the leave is a retryable conflict', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { phase: 'finished' })
    t.games[0].status = 'waiting'
    const db = makeDb(t)
    owed(db, 'remove_uno_lobby_seat', false)
    expect(await removeUnoPlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: UNO_REMOVE_CONFLICT_ERROR })
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.uno_player_hands.map((h) => h.player_id)).toContain('C')
  })

  it('scrabble: the owed bookkeeping is run, nothing is removed meanwhile, then the leave is decided again', async () => {
    const t = scrabbleTables()
    Object.assign(t.scrabble_sessions[0], { phase: 'finished' })
    t.games[0].status = 'waiting'
    const db = makeDb(t)
    const names = owed(db, 'remove_scrabble_lobby_seat', true)
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    // the job really ran (claimed, heartbeats, completed) BEFORE the leave was decided again
    expect(names.filter((n) => n !== 'renew_finish_bookkeeping')).toEqual([
      'remove_scrabble_lobby_seat',
      'claim_finish_bookkeeping',
      'complete_finish_bookkeeping',
      'remove_scrabble_lobby_seat',
    ])
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })

  it('scrabble: while the bookkeeping cannot be completed the seat and its score row stay', async () => {
    const t = scrabbleTables()
    Object.assign(t.scrabble_sessions[0], { phase: 'finished' })
    t.games[0].status = 'waiting'
    const db = makeDb(t)
    owed(db, 'remove_scrabble_lobby_seat', false)
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: SCRABBLE_REMOVE_CONFLICT_ERROR })
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.scrabble_player_state.map((x) => x.player_id)).toContain('C')
  })
})

describe('a Team-Up departure cleanup that deleted nothing is not reported as a completed leave', () => {
  const team = () => {
    const t = unoTables()
    t.games[0].uno_team_mode = true
    return t
  }

  it('the round that carried the marker was replaced and the leaver still has a row: the leave is decided again', async () => {
    const t = team()
    t.uno_sessions[0].left_player_ids = ['A']
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        // a finish and a rematch replaced the round: the marker is gone, A is dealt in again
        t.uno_sessions[0].left_player_ids = []
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
      },
    })
    expect(await removeUnoPlayer(db.supabase, 'G', 'A', 'A')).toEqual({ error: null })
    // the retry took the live Team-Up path against the new round: the leaver is marked, not silently kept as "left"
    expect(t.uno_sessions[0].left_player_ids).toContain('A')
  })

  it('a marker still on the round while the leaver has no seat left (`none`) is a completed departure: success, nothing reopened', async () => {
    const t = team()
    Object.assign(t.uno_sessions[0], { phase: 'team_leave_decision', team_decider_id: 'C', left_player_ids: ['A'] })
    // the seat is already gone (an earlier cleanup deleted it): the function answers `none`
    t.players = t.players.filter((p) => p.id !== 'A')
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id !== 'A')
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await removeUnoPlayer(db.supabase, 'G', 'A', 'A')).toEqual({ error: null })
    // the marker was reread, nothing was written, and the teammate decision stays exactly as it was
    expect(rec.rpcs.map((c) => c.name)).toEqual(['complete_uno_departure'])
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0]).toMatchObject({
      phase: 'team_leave_decision',
      team_decider_id: 'C',
      left_player_ids: ['A'],
    })
  })

  it('a marked leaver on a LIVE round is cleaned up too (the teammate decision is not reopened)', async () => {
    const t = team()
    Object.assign(t.uno_sessions[0], { phase: 'team_leave_decision', team_decider_id: 'C', left_player_ids: ['A'] })
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('A')
    expect(t.uno_sessions[0]).toMatchObject({ phase: 'team_leave_decision', team_decider_id: 'C' })
  })

  it('a marked leaver whose lobby was reopened is a LOBBY seat: the locked lobby function decides, the stale marker never reports a cleaned-up seat', async () => {
    const t = team()
    Object.assign(t.uno_sessions[0], { phase: 'playing', left_player_ids: ['A'] })
    const db = makeDb(t)
    const realRpc = db.supabase.rpc.bind(db.supabase)
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      // the round ended and Play Again reopened the lobby after the leave read the running round (the marked session is kept until the next deal)
      if (name === 'complete_uno_departure') t.games[0].status = 'waiting'
      return realRpc(name, args)
    }
    const rec = recordWrites(db)
    expect(await removeUnoPlayer(db.supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(rec.rpcs.map((c) => c.name)).toEqual(['complete_uno_departure', 'remove_uno_lobby_seat'])
    // the seat really left (through the lobby function), it was not just reported as done
    expect(t.players.map((p) => p.id)).not.toContain('A')
  })

  it('a marked leaver of a FINISHED round is cleaned up (completed)', async () => {
    const t = team()
    Object.assign(t.uno_sessions[0], { phase: 'finished', left_player_ids: ['A'] })
    t.games[0].status = 'finished'
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('A')
    expect(t.uno_player_hands.map((h) => h.player_id)).not.toContain('A')
  })
})

describe('removeUnoPlayer — lobby paths are decided under the lock', () => {
  const noSessionAtLookup = (t: ReturnType<typeof unoTables>, then: (row: Record<string, unknown>) => void) => {
    const row = { ...t.uno_sessions[0] }
    t.uno_sessions = []
    let done = false
    return makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || done) return
        done = true
        then(row)
      },
    })
  }

  it('a start that landed after the lookup and lists the leaver makes the leave retry on the live path', async () => {
    const t = unoTables()
    const db = noSessionAtLookup(t, (row) => {
      t.uno_sessions = [{ ...row }]
    })
    expect(await removeUnoPlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    // the retry took the live leave: the seat left the turn order through the claim, rows removed with it
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'D'])
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })

  it('a lookup that missed a round which finished meanwhile keeps the seat (retained)', async () => {
    const t = unoTables()
    const db = noSessionAtLookup(t, (row) => {
      t.uno_sessions = [{ ...row, phase: 'finished' }]
      t.games[0].status = 'finished'
    })
    expect(await removeUnoPlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.uno_player_hands.map((h) => h.player_id)).toContain('C')
  })
})

describe('removeUnoPlayer — a finished round', () => {
  it('a Team-Up leaver whose departure committed (left_player_ids) but whose rows remain gets its cleanup', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { phase: 'finished', left_player_ids: ['A'] })
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('A')
    expect(t.uno_player_hands.map((h) => h.player_id)).not.toContain('A')
  })

  it('a seat that never left stays retained in a finished round', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { phase: 'finished', left_player_ids: ['A'] })
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'B', 'B')).toEqual({ error: null, retained: true })
    expect(t.players.map((p) => p.id)).toContain('B')
  })
})

describe('removeScrabblePlayer — no session at lookup', () => {
  it('a first deal that commits after the lookup (and listed the leaver) makes the leave retry on the live path', async () => {
    const t = scrabbleTables()
    const row = t.scrabble_sessions[0]
    t.scrabble_sessions = []
    let dealt = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || dealt) return
        dealt = true
        // the deal commits right after the lookup returned no session
        t.scrabble_sessions = [{ ...row }]
      },
    })
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B'])
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })

  it('without a session anywhere the leave simply removes the rows', async () => {
    const t = scrabbleTables()
    t.scrabble_sessions = []
    expect(await removeScrabblePlayer(makeDb(t).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })
})

describe('removeScrabblePlayer — a published result is decided under the lock', () => {
  it('a lookup that missed a round which finished meanwhile keeps the seat and its rows (retained)', async () => {
    const t = scrabbleTables()
    const row = t.scrabble_sessions[0]
    t.scrabble_sessions = []
    let published = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || published) return
        published = true
        // after the lookup (no session) a round was dealt AND finished: the published result lists the leaver
        t.scrabble_sessions = [{ ...row, phase: 'finished' }]
        t.games[0].status = 'finished'
      },
    })
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.scrabble_player_state.map((x) => x.player_id)).toContain('C')
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B', 'C'])
  })
})

describe('removeScrabblePlayer — a reopened lobby', () => {
  it('deletes the seat of a leaver in a waiting lobby whose finished session is still around', async () => {
    const t = scrabbleTables()
    t.games[0].status = 'waiting'
    t.scrabble_sessions[0].phase = 'finished'
    expect(await removeScrabblePlayer(makeDb(t).supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('B')
    expect(t.scrabble_player_state.map((x) => x.player_id)).not.toContain('B')
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'C'])
    // a repeated leave is still fine
    expect(await removeScrabblePlayer(makeDb(t).supabase, 'G', 'B', 'B')).toEqual({ error: null })
  })

  it('two leaves of a reopened lobby racing each other: both seats are removed from the CURRENT lobby state under the lock', async () => {
    const t = scrabbleTables()
    t.games[0].status = 'waiting'
    t.scrabble_sessions[0].phase = 'finished'
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || raced) return
        raced = true
        // B's leave commits its seat removal (new version) after C's leave read the session
        t.scrabble_sessions[0].turn_order = ['A', 'C']
        t.scrabble_sessions[0].updated_at = '2026-01-01T00:00:05.000Z'
        t.players = t.players.filter((p) => p.id !== 'B')
        t.scrabble_player_state = t.scrabble_player_state.filter((x) => x.player_id !== 'B')
      },
    })
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A'])
    expect(t.players.map((p) => p.id)).toEqual(['A'])
  })

  it('a finished (not reopened) game keeps its seats', async () => {
    const t = scrabbleTables()
    t.games[0].status = 'finished'
    t.scrabble_sessions[0].phase = 'finished'
    expect(await removeScrabblePlayer(makeDb(t).supabase, 'G', 'B', 'B')).toEqual({ error: null, retained: true })
    expect(t.players.map((p) => p.id)).toContain('B')
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B', 'C'])
  })
})

describe('removeScrabblePlayer — races with concurrent writes', () => {
  it('does not clobber a concurrent play: recomputes the turn from the fresh session', async () => {
    const t = scrabbleTables()
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'scrabble_sessions' || raced) return
        raced = true
        // A plays and the turn moves to B before C's leave write lands.
        const s = t.scrabble_sessions[0]
        s.current_turn_index = 1
        s.updated_at = '2026-01-01T00:00:01.000Z'
      },
    })
    const res = await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')
    expect(res.error).toBeNull()
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B'])
    // A stale snapshot would put the turn back on A (a second turn); the fresh one keeps B.
    expect(t.scrabble_sessions[0].current_turn_index).toBe(1)
  })

  it('does not drop a concurrent leave', async () => {
    const t = scrabbleTables()
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'scrabble_sessions' || raced) return
        raced = true
        const s = t.scrabble_sessions[0]
        s.turn_order = ['B', 'C']
        s.current_turn_index = 0
        s.updated_at = '2026-01-01T00:00:01.000Z'
        // A's leave is ONE transaction: the seat, its player row and its state row go together
        t.players = t.players.filter((p) => p.id !== 'A')
        t.scrabble_player_state = t.scrabble_player_state.filter((x) => x.player_id !== 'A')
      },
    })
    // C leaves from a snapshot that still lists A; A's leave commits first.
    const res = await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')
    expect(res.error).toBeNull()
    expect(t.scrabble_sessions[0].turn_order).toEqual(['B'])
    expect(t.scrabble_sessions[0].phase).toBe('finished')
    // the only remaining player wins outright, not a tie with the departed seat
    expect(t.scrabble_sessions[0].winner_player_id).toBe('B')
    expect(t.scrabble_sessions[0].is_tie).toBe(false)
  })

  it('a stale state row of a seat that is not in the turn order is never ranked', async () => {
    const t = scrabbleTables()
    Object.assign(t.scrabble_sessions[0], { turn_order: ['B', 'C'], current_turn_index: 0 })
    t.scrabble_player_state.find((x) => x.player_id === 'A')!.score = 999
    expect(await removeScrabblePlayer(makeDb(t).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.scrabble_sessions[0].winner_player_id).toBe('B')
    expect(t.scrabble_sessions[0].is_tie).toBe(false)
  })

  it('reports a conflict and keeps the players row when the session keeps changing', async () => {
    const t = scrabbleTables()
    let n = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'scrabble_sessions') return
        t.scrabble_sessions[0].updated_at = `2026-01-01T00:00:${String(++n).padStart(2, '0')}.000Z`
      },
    })
    const res = await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')
    expect(res.error).toBe(SCRABBLE_REMOVE_CONFLICT_ERROR)
    expect(t.players.map((p) => p.id)).toContain('C')
  })
})

describe('removeScrabblePlayer — session lookup error', () => {
  it('returns the internal error and keeps the player rows', async () => {
    const t = scrabbleTables()
    const res = await removeScrabblePlayer(
      makeDb(t, { failSelect: (tb) => tb === 'scrabble_sessions' }).supabase,
      'G',
      'C',
      'C'
    )
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.scrabble_player_state.map((x) => x.player_id)).toContain('C')
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B', 'C'])
  })

  it('a successful lookup with no session row still cleans up', async () => {
    const t = scrabbleTables()
    t.scrabble_sessions = []
    expect((await removeScrabblePlayer(makeDb(t).supabase, 'G', 'C', 'C')).error).toBeNull()
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })
})

describe('leave — a failed leave write is not echoed to the client', () => {
  const failing = {
    failRpc: (n: string) => n === 'leave_uno_seat' || n === 'leave_scrabble_seat' || n.startsWith('remove_'),
  }

  it('uno: returns the generic internal message and changes nothing', async () => {
    const t = unoTables()
    const before = JSON.stringify([t.uno_sessions, t.players, t.uno_player_hands])
    const res = await removeUnoPlayer(makeDb(t, failing).supabase, 'G', 'C', 'C')
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(JSON.stringify([t.uno_sessions, t.players, t.uno_player_hands])).toBe(before)
  })

  it('uno Team-Up and no-session cleanup paths: the generic internal message too', async () => {
    const team = unoTables()
    team.games[0].uno_team_mode = true
    expect((await removeUnoPlayer(makeDb(team, failing).supabase, 'G', 'C', 'C')).error).toBe(INTERNAL_ERROR_MESSAGE)
    const none = unoTables()
    none.uno_sessions = []
    expect((await removeUnoPlayer(makeDb(none, failing).supabase, 'G', 'C', 'C')).error).toBe(INTERNAL_ERROR_MESSAGE)
  })

  it('scrabble: returns the generic internal message and changes nothing', async () => {
    const t = scrabbleTables()
    const before = JSON.stringify([t.scrabble_sessions, t.players, t.scrabble_player_state])
    const res = await removeScrabblePlayer(makeDb(t, failing).supabase, 'G', 'C', 'C')
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(JSON.stringify([t.scrabble_sessions, t.players, t.scrabble_player_state])).toBe(before)
  })

  it('a live leave is ONE call: the claim, the patch and the rows go together (never delete-after-claim)', async () => {
    for (const kind of ['uno', 'scrabble'] as const) {
      const t = kind === 'uno' ? unoTables() : scrabbleTables()
      const db = makeDb(t)
      const rec = recordWrites(db)
      const calls = rec.rpcs
      const res =
        kind === 'uno'
          ? await removeUnoPlayer(db.supabase, 'G', 'C', 'C')
          : await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')
      expect(res.error).toBeNull()
      expect(calls.map((c) => c.name)).toEqual([kind === 'uno' ? 'leave_uno_seat' : 'leave_scrabble_seat'])
      // nothing is written outside the one call: no direct delete after the rpc removed the rows
      expect(rec.mutations).toEqual([])
      expect(t.players.map((p) => p.id)).not.toContain('C')
    }
  })

  it('a rematch that landed between the lookup and the leave makes the claim lose: the new round keeps its rows', async () => {
    const t = scrabbleTables()
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || raced) return
        raced = true
        // a finished round was re-dealt: new version, new state rows (new ids) for the same player
        t.scrabble_sessions[0].updated_at = '2026-03-01T00:00:00.000Z'
        t.scrabble_player_state = t.scrabble_player_state.map((x, i) => ({ ...x, id: `round2-${i}` }))
      },
    })
    expect((await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).error).toBeNull()
    // the leave retried against the NEW round and removed the seat through the claim (not by a stale delete)
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B'])
    expect(t.scrabble_player_state.map((x) => x.player_id)).toEqual(['A', 'B'])
  })
})

describe('processUnoTeamLeaveDecision — lost CAS is skipped', () => {
  const pausedTables = () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { phase: 'team_leave_decision', team_decider_id: 'C', left_player_ids: ['A'] })
    return t
  }
  const lostAfterRead = (t: Tables) => {
    let raced = false
    return makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
  }

  it.each(['continue', 'forfeit'] as const)('%s reports skipped and leaves the phase paused', async (decision) => {
    const t = pausedTables()
    expect(await processUnoTeamLeaveDecision(lostAfterRead(t).supabase, 'G', 'C', decision)).toEqual({ skipped: true })
    expect(t.uno_sessions[0].phase).toBe('team_leave_decision')
  })

  it('continue still commits when nothing raced', async () => {
    const t = pausedTables()
    expect(await processUnoTeamLeaveDecision(makeDb(t).supabase, 'G', 'C', 'continue')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('playing')
  })
})

describe('finish write outcomes are three-state (landed / lost / failed)', () => {
  const expiredGame = {
    id: 'G',
    status: 'active',
    session_started_at: '2020-01-01T00:00:00.000Z',
    game_duration_seconds: 60,
    uno_team_mode: false,
  } as unknown as Parameters<typeof finishExpiredUnoGame>[1]

  it('finishExpiredUnoGame reports a failed finish write as an error, not a lost race', async () => {
    const t = unoTables()
    t.games[0].game_duration_seconds = 60 // the snapshot's limit, so the same request lands when the failure is removed
    // ONLY the transactional finish fails: a regression that wrote the session directly would not return this error
    const db = makeDb(t, { failRpc: (n) => n === 'finish_uno_session' })
    const rec = recordWrites(db)
    expect(await finishExpiredUnoGame(db.supabase, expiredGame)).toEqual({ won: false, error: INTERNAL_ERROR_MESSAGE })
    expect(rec.rpcs.filter((c) => c.name === 'finish_uno_session')).toHaveLength(1)
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('playing')
    // and the same request succeeds once the failure is gone
    expect(await finishExpiredUnoGame(makeDb(t).supabase, expiredGame)).toEqual({ won: true })
    expect(t.uno_sessions[0].phase).toBe('finished')
  })

  it('finishExpiredUnoGame reports a failed session read as an error', async () => {
    const t = unoTables()
    const res = await finishExpiredUnoGame(
      makeDb(t, { failSelect: (tb) => tb === 'uno_sessions' }).supabase,
      expiredGame
    )
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
  })

  const expiredRound = () => {
    const t = unoTables()
    t.games[0].session_started_at = '2020-01-01T00:00:00.000Z'
    t.games[0].game_duration_seconds = 60
    return t
  }

  it('a move on an expired round returns the finish error (and does not move) when the finish write fails', async () => {
    const t = expiredRound()
    // A holds a SECOND card, so an ordinary play would be a plain move (apply_uno_move), not a finish: if the failed
    // timeout finish were ignored the play would land. Only the timeout finish call is made to fail.
    t.uno_player_hands[0].cards = [
      { id: 'A1', color: 'red', value: '5' },
      { id: 'A2', color: 'blue', value: '9' },
    ]
    const db = makeDb(t, { failRpc: (n) => n === 'finish_uno_session' })
    const calls: string[] = []
    const realRpc = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      calls.push(name)
      return realRpc(name, args)
    }
    const res = await processUnoPlay(db.supabase, 'G', 'A', 'A1')
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(calls).not.toContain('apply_uno_move')
    expect(t.uno_player_hands[0].cards).toHaveLength(2)
    expect(t.uno_sessions[0].current_turn_index).toBe(0)
  })

  it('a move on an expired round reports skipped when the finish loses its CAS, "Time\'s up" when it lands', async () => {
    const lost = expiredRound()
    let raced = false
    const db = makeDb(lost, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        lost.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ skipped: true })
    const won = expiredRound()
    expect((await processUnoPlay(makeDb(won).supabase, 'G', 'A', 'A1')).error).toContain("Time's up")
  })

  it('a pass (no hand writes) after an Admin End is skipped: the locked move rejects it', async () => {
    const mk = () => {
      const t = unoTables()
      Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' })
      return t
    }
    const ended = mk()
    let done = false
    const db = makeDb(ended, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || done) return
        done = true
        ended.games[0].status = 'finished' // Admin End: the session row and its version are untouched
      },
    })
    const rec = recordWrites(db)
    expect(await processUnoPass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(ended.uno_sessions[0].current_turn_index).toBe(0)
    expect(rec.mutations).toEqual([])
    // control: in an active game the same pass advances the turn
    const active = mk()
    expect(await processUnoPass(makeDb(active).supabase, 'G', 'A')).toEqual({})
    expect(active.uno_sessions[0].current_turn_index).toBe(1)
  })

  it('an action-triggered expiry names the time limit it was decided with (a host extension makes it lost)', async () => {
    const t = expiredRound()
    const db = makeDb(t)
    const rec = recordWrites(db)
    await processUnoPlay(db.supabase, 'G', 'A', 'A1')
    const finish = rec.rpcs.find((c) => c.name === 'finish_uno_session')
    expect(finish?.args.p_round).toMatchObject({ game_duration_seconds: 60 })
    expect(t.uno_sessions[0].phase).toBe('finished') // the unchanged 60-second round expires: the success control
    // a host extension that lands after the decision (the stored limit becomes 120 s) makes the expiry lost: the round goes on
    const extended = expiredRound()
    const extDb = makeDb(extended)
    const realRpc = extDb.supabase.rpc.bind(extDb.supabase)
    extDb.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      if (name === 'finish_uno_session') extended.games[0].game_duration_seconds = 120
      return realRpc(name, args)
    }
    expect(await processUnoPlay(extDb.supabase, 'G', 'A', 'A1')).toEqual({ skipped: true })
    expect(extended.uno_sessions[0].phase).toBe('playing')
  })

  it('a move or finish whose session vanished after the read (Play Again cleared it) is a lost claim, never a server error', async () => {
    const mk = () => {
      const t = unoTables()
      Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' })
      return t
    }
    const t = mk()
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb === 'uno_sessions' && ++reads === 1) {
          t.uno_sessions = []
          t.uno_player_hands = []
        }
      },
    })
    expect(await processUnoPass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    // the finish RPC answering invalid/session_missing is the same lost claim: ONLY the session is cleared (immediately before the finish
    // call is forwarded), the game row stays, so the double itself answers the distinct session_missing reason (not game_missing)
    const fin = mk()
    const finDb = makeDb(fin)
    const realRpc = finDb.supabase.rpc.bind(finDb.supabase)
    let finishAnswer: unknown = null
    finDb.supabase.rpc = async (name: string, args: Record<string, unknown>) => {
      if (name !== 'finish_uno_session') return realRpc(name, args)
      fin.uno_sessions = []
      fin.uno_player_hands = []
      const answered = await realRpc(name, args)
      finishAnswer = (answered as { data: unknown }).data
      return answered
    }
    const res = await finishExpiredUnoGame(finDb.supabase, { ...expiredGame, game_duration_seconds: 60 })
    expect(res).toEqual({ won: false })
    expect(finishAnswer).toEqual({ status: 'invalid', reason: 'session_missing', games_flipped: false })
    expect(fin.games).toHaveLength(1)
  })

  it('a database error inside a draw-path finish is an error, not skipped', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 't', color: 'blue', kind: 'skip' },
      draw_pile: [],
      discard_pile: [],
    })
    // Only the finish is made to fail: an ordinary move attempted instead would WRITE and be caught.
    const db = makeDb(t, { failRpc: (n) => n === 'finish_uno_session' })
    const calls: string[] = []
    const realRpc = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      calls.push(name)
      return realRpc(name, args)
    }
    const res = await processUnoDraw(db.supabase, 'G', 'A')
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(calls.filter((c) => c === 'finish_uno_session')).toHaveLength(1)
    expect(calls).not.toContain('apply_uno_move')
  })
})

describe('processUnoDraw — empty pile: no derived write before the session write lands', () => {
  // Nobody holds a card A can match, but B can play: the draw just passes the turn.
  const emptyPileTables = () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 't', color: 'blue', kind: 'skip' },
      // Exactly two cards: B's missed-UNO penalty consumes the whole pile, so A's own draw is empty.
      draw_pile: [
        { id: 'p1', color: 'green', kind: 'number', value: 1 },
        { id: 'p2', color: 'green', kind: 'number', value: 2 },
      ],
      discard_pile: [],
      uno_pending_player: 'B',
      uno_called: false,
    })
    t.uno_player_hands[1].cards = [{ id: 'B1', color: 'blue', kind: 'skip' }]
    return t
  }
  const bHand = (t: Tables) => (t.uno_player_hands[1].cards as unknown[]).length

  it('a lost CAS reports skipped, leaves the turn alone and does not give B the penalty cards', async () => {
    const t = emptyPileTables()
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(t.uno_sessions[0].current_turn_index).toBe(0)
    expect(bHand(t)).toBe(1)
  })

  it('a database error reports the error and writes no hand', async () => {
    const t = emptyPileTables()
    // Only the ordinary move is made to fail: a regression that finished the round instead would then WRITE.
    const db = makeDb(t, { failRpc: (n) => n === 'apply_uno_move' })
    const calls: string[] = []
    const realRpc = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      calls.push(name)
      return realRpc(name, args)
    }
    const res = await processUnoDraw(db.supabase, 'G', 'A')
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(calls.filter((c) => c === 'apply_uno_move')).toHaveLength(1)
    expect(calls).not.toContain('finish_uno_session')
    expect(bHand(t)).toBe(1)
  })

  it('still passes the turn when nothing raced, and B receives both penalty cards', async () => {
    const t = emptyPileTables()
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].current_turn_index).toBe(1)
    expect(bHand(t)).toBe(3)
  })
})

describe('Mercy knockout — committed in the same transaction as the move that causes it', () => {
  const card = (id: string) => ({ id, color: 'red', kind: 'number', value: 5 })
  const swapTables = () => {
    const t = unoTables()
    t.games[0].uno_mode = 'no_mercy'
    t.uno_sessions[0].phase = 'swap_target'
    t.uno_player_hands[1].cards = Array.from({ length: 25 }, (_, i) => card(`B${i}`))
    return t
  }
  const spy = (db: ReturnType<typeof makeDb>) => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const realRpc = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args })
      return realRpc(name, args)
    }
    return calls
  }

  it('the swap and the knockout it causes are ONE move call', async () => {
    const t = swapTables()
    const db = makeDb(t)
    const calls = spy(db)
    const rec = recordWrites(db)
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({})
    expect(calls.filter((c) => c.name === 'apply_uno_move')).toHaveLength(1)
    // the knockout's spectator flag travels IN the move call: a separate players update could not make the same final state atomic
    expect(rec.rpcs.find((c) => c.name === 'apply_uno_move')!.args.p_spectator_ids).toEqual(['A'])
    expect(rec.mutations).toEqual([])
    expect(t.uno_player_hands[0].cards).toEqual([])
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
    expect(t.players.find((p) => p.id === 'A')!.spectator).toBe(true)
    // the knocked-out cards went back to the draw pile with the same write
    expect(((t.uno_sessions[0].draw_pile as unknown[]) ?? []).length).toBe(25)
  })

  it('a competing write that wins the claim leaves neither the swap nor the knockout written', async () => {
    const t = swapTables()
    const before = JSON.stringify(t.uno_player_hands)
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb === 'uno_sessions' && ++reads === 1) t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({ skipped: true })
    expect(JSON.stringify(t.uno_player_hands)).toBe(before)
    expect(t.players.find((p) => p.id === 'A')!.spectator).toBeUndefined()
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual([])
  })

  it('a failed write leaves neither the move nor the knockout (the move is simply retried, never half-applied)', async () => {
    const t = swapTables()
    const before = JSON.stringify(t.uno_player_hands)
    const db = makeDb(t, { failRpc: (n) => n === 'apply_uno_move' })
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(JSON.stringify(t.uno_player_hands)).toBe(before)
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('swap_target')
  })

  it('a Roulette caster who has left does not block the Mercy finish: no write names the departed caster', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
    // A cast the Roulette and left (seat and hand row gone); B reveals the matching card as their 25th.
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'B' || h.player_id === 'C')
    Object.assign(t.uno_sessions[0], {
      turn_order: ['B', 'C'],
      current_turn_index: 0,
      phase: 'color_roulette',
      color_roulette_player_id: 'B',
      required_color: 'red',
      last_play_player_id: 'A',
      draw_pile: [card('hit')],
    })
    t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => ({ ...card(`B${i}`), color: 'blue' }))
    const db = makeDb(t)
    const calls = spy(db)
    expect(await processUnoDraw(db.supabase, 'G', 'B')).toEqual({})
    const finish = calls.filter((c) => c.name === 'finish_uno_session')
    expect(finish).toHaveLength(1)
    expect((finish[0].args.p_hand_writes as { player_id: string }[]).map((w) => w.player_id)).not.toContain('A')
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('C')
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['B'])
  })

  it('a caster who already left the claimed session seats (hand row still there) is neither credited nor written', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
    // A's leave committed (turn_order shrank) but A's hand row has not been deleted yet: a hand-row check alone would
    // still credit A, and the cleanup deleting the row before the finish validates would reject the whole payload.
    t.uno_player_hands = t.uno_player_hands.filter((h) => ['A', 'B', 'C'].includes(h.player_id as string))
    Object.assign(t.uno_sessions[0], {
      turn_order: ['B', 'C'],
      current_turn_index: 0,
      phase: 'color_roulette',
      color_roulette_player_id: 'B',
      required_color: 'red',
      last_play_player_id: 'A',
      draw_pile: [card('hit')],
    })
    t.uno_player_hands.find((h) => h.player_id === 'B')!.cards = Array.from({ length: 24 }, (_, i) => ({
      ...card(`B${i}`),
      color: 'blue',
    }))
    const db = makeDb(t)
    const calls = spy(db)
    expect(await processUnoDraw(db.supabase, 'G', 'B')).toEqual({})
    const finish = calls.filter((c) => c.name === 'finish_uno_session')
    expect(finish).toHaveLength(1)
    expect((finish[0].args.p_hand_writes as { player_id: string }[]).map((w) => w.player_id)).not.toContain('A')
    expect(t.uno_player_hands.find((h) => h.player_id === 'A')!.stats).toBeUndefined()
  })

  it('a continuing Roulette reveal that knocks the revealer out passes the turn on and clears the decision', async () => {
    const t = unoTables()
    t.games[0].uno_mode = 'no_mercy'
    Object.assign(t.uno_sessions[0], {
      phase: 'color_roulette',
      color_roulette_player_id: 'B',
      color_roulette_reveals: 3,
      current_turn_index: 1,
      required_color: 'red',
      last_play_player_id: 'A',
      // a non-matching card (blue) is revealed: the hunt would continue with B, who is knocked out by it
      draw_pile: [{ ...card('miss'), color: 'blue' }],
    })
    t.uno_player_hands[1].cards = Array.from({ length: 24 }, (_, i) => ({ ...card(`B${i}`), color: 'blue' }))
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'B')).toEqual({})
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['B'])
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.uno_sessions[0].color_roulette_player_id).toBeNull()
    expect(t.uno_sessions[0].current_turn_index).toBe(2)
  })

  it('a voluntary draw that knocks the drawer out does not leave the turn (or the drawn card) on them', async () => {
    const t = unoTables()
    t.games[0].uno_mode = 'no_mercy'
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('playable')],
    })
    t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => ({ ...card(`A${i}`), color: 'blue' }))
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
    expect(t.uno_sessions[0].drawn_card_id ?? null).toBeNull()
    expect(t.uno_sessions[0].current_turn_index).toBe(1)
  })

  it('a zero-card No Mercy penalty draw ends the round by lowest hand even when the drawer holds a playable card', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy' })
    // +6 is pending and the deck holds nothing: the same underfunded penalty as a partial draw, whatever A holds
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [],
      discard_pile: [],
      draw_penalty: 6,
      draw_penalty_kind: 'draw6',
      last_play_player_id: 'D',
    })
    // A holds a Draw 6: it could stack on the pending +6, which is what used to turn the unpayable penalty into a refusal
    t.uno_player_hands[0].cards = [{ id: 'A1', color: 'red', kind: 'draw6' }]
    t.uno_player_hands[1].cards = [card('B1'), card('B2')]
    t.uno_player_hands[2].cards = [{ id: 'C1', color: 'blue', kind: 'number', value: 1 }]
    t.uno_player_hands[3].cards = [card('D1'), card('D2'), card('D3')]
    const res = await processUnoDraw(makeDb(t).supabase, 'G', 'A')
    expect(res.error).toBeUndefined()
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('C')
  })

  it('a partial-draw finish applies the Mercy limit BEFORE ranking: the knocked-out drawer cannot win', async () => {
    const t = unoTables()
    Object.assign(t.games[0], {
      uno_mode: 'no_mercy',
      uno_series_scoring: true,
      uno_series_target: 100000,
      uno_series_scores: {},
    })
    // A holds 24 cards (all zero-point), owes six, and only one card is left: A reaches 25 and is eliminated
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [{ id: 'last', color: 'blue', kind: 'number', value: 0 }],
      discard_pile: [],
      draw_penalty: 6,
      draw_penalty_kind: 'draw6',
      last_play_player_id: 'C',
    })
    t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => ({
      id: `A${i}`,
      color: 'blue',
      kind: 'number',
      value: 0,
    }))
    t.uno_player_hands[1].cards = [card('B1'), card('B2')]
    t.uno_player_hands[2].cards = [card('C1')]
    t.uno_player_hands[3].cards = [card('D1'), card('D2'), card('D3')]
    const db = makeDb(t)
    const calls = spy(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    const finish = calls.filter((c) => c.name === 'finish_uno_session')
    expect(finish).toHaveLength(1)
    expect(t.uno_sessions[0].phase).toBe('finished')
    // on raw totals A (0 points) would have won; the knocked-out drawer ranks behind everyone
    expect(t.uno_sessions[0].winner_player_id).toBe('C')
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
    expect(t.players.find((p) => p.id === 'A')!.spectator).toBe(true)
    expect((t.uno_player_hands[0].cards as unknown[]).length).toBe(0)
    expect((t.uno_player_hands[2].stats as Record<string, number>).uno_hs_knockouts).toBe(1)
    // the knocked-out hand went back to the pile: the finished snapshot keeps all 25 cards
    expect((t.uno_sessions[0].draw_pile as unknown[]).length).toBe(25)
  })

  it('a partial draw that knocks out the LAST standing seat records no winner and awards no series points to an eliminated seat', async () => {
    const t = unoTables()
    Object.assign(t.games[0], {
      uno_mode: 'no_mercy',
      uno_no_mercy_win: 'first_out',
      uno_series_scoring: true,
      uno_series_target: 100000,
      uno_series_scores: {},
    })
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [{ id: 'last', color: 'blue', kind: 'number', value: 0 }],
      discard_pile: [],
      draw_penalty: 6,
      draw_penalty_kind: 'draw6',
      last_play_player_id: 'C',
      eliminated_player_ids: ['B', 'C', 'D'],
    })
    t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => ({
      id: `A${i}`,
      color: 'blue',
      kind: 'number',
      value: 0,
    }))
    t.uno_player_hands[1].cards = []
    t.uno_player_hands[2].cards = []
    t.uno_player_hands[3].cards = []
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['B', 'C', 'D', 'A'])
    // nobody is left standing: no winner (an eliminated seat never wins), no award, no winner named in the message
    expect(t.uno_sessions[0].winner_player_id ?? null).toBeNull()
    expect(t.games[0].uno_series_scores).toEqual({})
    expect(String(t.uno_sessions[0].status_message)).toMatch(/everyone knocked out/)
    expect((t.uno_player_hands[0].cards as unknown[]).length).toBe(0)
  })

  it('a knockout of the last standing seat after another seat went out names that seat the first out, not the last standing', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_no_mercy_win: 'first_out' })
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, color: 'blue', kind: 'number', value: 0 })),
      discard_pile: [],
      draw_penalty: 6,
      draw_penalty_kind: 'draw6',
      last_play_player_id: 'B',
      finish_order: ['B'],
      eliminated_player_ids: ['C', 'D'],
    })
    t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => ({
      id: `A${i}`,
      color: 'blue',
      kind: 'number',
      value: 0,
    }))
    t.uno_player_hands[1].cards = []
    t.uno_player_hands[2].cards = []
    t.uno_player_hands[3].cards = []
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('B')
    expect(String(t.uno_sessions[0].status_message)).toMatch(/went out first/)
    expect(String(t.uno_sessions[0].status_message)).not.toMatch(/last standing/)
  })

  it('a finish names each player once: a missed-UNO penalty hand and a knockout credit for the same seat are merged', async () => {
    const t = unoTables()
    t.games[0].uno_mode = 'no_mercy'
    // A played the Draw Six without calling UNO (one card left) and is the setter; B (24 cards) draws the last cards.
    Object.assign(t.uno_sessions[0], {
      current_turn_index: 1,
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('p1'), card('p2'), card('p3')],
      discard_pile: [],
      draw_penalty: 6,
      draw_penalty_kind: 'draw6',
      last_play_player_id: 'A',
      uno_pending_player: 'A',
      uno_called: false,
    })
    t.uno_player_hands[0].cards = [card('A1')]
    t.uno_player_hands[1].cards = Array.from({ length: 24 }, (_, i) => ({ ...card(`B${i}`), color: 'blue' }))
    const db = makeDb(t)
    const calls = spy(db)
    expect(await processUnoDraw(db.supabase, 'G', 'B')).toEqual({})
    const finish = calls.filter((c) => c.name === 'finish_uno_session')
    expect(finish).toHaveLength(1)
    const ids = (finish[0].args.p_hand_writes as { player_id: string }[]).map((w) => w.player_id)
    expect(new Set(ids).size).toBe(ids.length)
    const a = (finish[0].args.p_hand_writes as { player_id: string; cards?: unknown[]; stats?: object }[]).find(
      (w) => w.player_id === 'A'
    )!
    // both the penalty cards and the knockout credit survive in the one entry
    expect((a.cards as { id: string }[]).map((c) => c.id).sort()).toEqual(['A1', 'p2', 'p3'])
    expect((a.stats as Record<string, number>).uno_hs_knockouts).toBe(1)
    expect(t.uno_sessions[0].phase).toBe('finished')
  })

  it('the UNO-call stat follows the final Multi-Play hand: no credit when the chain made the mover draw, credit for one card', async () => {
    const chain = () => {
      const t = unoTables()
      Object.assign(t.games[0], { uno_multi_play_mode: 'same_color' })
      t.uno_sessions[0].turn_order = ['A', 'B']
      t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
      Object.assign(t.uno_sessions[0], {
        top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
        draw_pile: [card('d1'), card('d2'), card('d3')],
      })
      t.uno_player_hands[0].cards = [
        { id: 's1', color: 'red', kind: 'skip' },
        { id: 'x2', color: 'red', kind: 'draw2' },
        { id: 's2', color: 'red', kind: 'skip' },
        card('keep'),
      ]
      return t
    }
    const drew = chain()
    expect(await processUnoPlayMulti(makeDb(drew).supabase, 'G', 'A', ['s1', 'x2', 's2'], true)).toEqual({})
    expect(((drew.uno_player_hands[0].stats as Record<string, number> | undefined) ?? {}).uno_uno_calls ?? 0).toBe(0)
    // a plain two-card set that leaves one card: the call counts
    const plain = unoTables()
    Object.assign(plain.games[0], { uno_multi_play_mode: 'same_color' })
    Object.assign(plain.uno_sessions[0], { top_card: { id: 'top', color: 'red', kind: 'number', value: 3 } })
    plain.uno_player_hands[0].cards = [card('p1'), card('p2'), card('p3')]
    expect(await processUnoPlayMulti(makeDb(plain).supabase, 'G', 'A', ['p1', 'p2'], true)).toEqual({})
    expect((plain.uno_player_hands[0].stats as Record<string, number>).uno_uno_calls).toBe(1)
  })

  it('a partial-draw finish that leaves the drawer below the limit keeps the plain lowest-hand finish', async () => {
    const t = unoTables()
    t.games[0].uno_mode = 'no_mercy'
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [{ id: 'last', color: 'blue', kind: 'number', value: 0 }],
      discard_pile: [],
      draw_penalty: 6,
      draw_penalty_kind: 'draw6',
      last_play_player_id: 'D',
    })
    t.uno_player_hands[0].cards = [{ id: 'A0', color: 'blue', kind: 'number', value: 0 }]
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    // the drawer's forced-draw stats ride in the same finish call (the cards actually drawn, the hand size after)
    const handWrite = (
      rec.rpcs.find((c) => c.name === 'finish_uno_session')!.args.p_hand_writes as {
        player_id: string
        stats?: Record<string, number>
      }[]
    ).find((w) => w.player_id === 'A')
    expect(handWrite?.stats).toMatchObject({ uno_cards_drawn: 1, uno_forced_hits: 1, uno_peak_hand_size: 2 })
    // the penalty setter (D) is credited for the card actually drawn, as on the fully funded path
    const setterWrite = (
      rec.rpcs.find((c) => c.name === 'finish_uno_session')!.args.p_hand_writes as {
        player_id: string
        stats?: Record<string, number>
      }[]
    ).find((w) => w.player_id === 'D')
    expect(setterWrite?.stats).toMatchObject({ uno_hs_forced_of_A: 1, uno_hs_max_stack_sent: 1 })
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual([])
    expect(t.uno_sessions[0].winner_player_id).toBe('A')
  })

  it('a Multi-Play chain that makes the mover draw clears the UNO-call marker when the final hand has more than one card', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_multi_play_mode: 'same_color' })
    t.uno_sessions[0].turn_order = ['A', 'B']
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('d1'), card('d2'), card('d3')],
    })
    // one card is left after the play (an UNO call would be owed) but the chain makes A draw two
    t.uno_player_hands[0].cards = [
      { id: 's1', color: 'red', kind: 'skip' },
      { id: 'x2', color: 'red', kind: 'draw2' },
      { id: 's2', color: 'red', kind: 'skip' },
      card('keep'),
    ]
    expect(await processUnoPlayMulti(makeDb(t).supabase, 'G', 'A', ['s1', 'x2', 's2'])).toEqual({})
    expect(t.uno_sessions[0].uno_pending_player ?? null).toBeNull()
    expect(t.uno_sessions[0].uno_called ?? false).toBe(false)
  })

  const kind = (id: string, k: string) => ({ id, color: 'red', kind: k })

  it('a Multi-Play chain that makes the MOVER draw builds the draw on the post-play hand', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_multi_play_mode: 'same_color' })
    // Two seats: Skip, Draw Two, Skip skips the other seat, so the Draw Two lands back on the mover.
    t.uno_sessions[0].turn_order = ['A', 'B']
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('d1'), card('d2'), card('d3')],
    })
    t.uno_player_hands[0].cards = [kind('s1', 'skip'), kind('x2', 'draw2'), kind('s2', 'skip'), card('keep')]
    expect(await processUnoPlayMulti(makeDb(t).supabase, 'G', 'A', ['s1', 'x2', 's2'])).toEqual({})
    const ids = (t.uno_player_hands[0].cards as { id: string }[]).map((c) => c.id).sort()
    // the played cards are NOT restored to the hand: it is the kept card plus the two drawn ones
    expect(ids).toContain('keep')
    expect(ids).toHaveLength(3)
    expect(ids).not.toContain('s1')
    expect(ids).not.toContain('x2')
    expect(ids).not.toContain('s2')
  })

  it('a Multi-Play Draw Two chain that pushes the drawer to the limit knocks them out in the same move', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_multi_play_mode: 'same_color' })
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('d1'), card('d2'), card('d3')],
    })
    t.uno_player_hands[0].cards = [kind('x2', 'draw2'), kind('s2', 'skip'), card('keep')]
    // B is next: Draw Two lands on B (23 cards + 2 = 25), the trailing Skip skips the seat after.
    t.uno_player_hands[1].cards = Array.from({ length: 23 }, (_, i) => ({ ...card(`B${i}`), color: 'blue' }))
    const db = makeDb(t)
    const calls = spy(db)
    expect(await processUnoPlayMulti(db.supabase, 'G', 'A', ['x2', 's2'])).toEqual({})
    expect(calls.filter((c) => c.name === 'apply_uno_move')).toHaveLength(1)
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['B'])
    expect(t.uno_player_hands[1].cards).toEqual([])
    expect(t.players.find((p) => p.id === 'B')!.spectator).toBe(true)
    // a draw that stays below the limit is the ordinary move: no knockout
    const small = unoTables()
    Object.assign(small.games[0], { uno_mode: 'no_mercy', uno_multi_play_mode: 'same_color' })
    Object.assign(small.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('d1'), card('d2'), card('d3')],
    })
    small.uno_player_hands[0].cards = [kind('x2', 'draw2'), kind('s2', 'skip'), card('keep')]
    expect(await processUnoPlayMulti(makeDb(small).supabase, 'G', 'A', ['x2', 's2'])).toEqual({})
    expect(small.uno_sessions[0].eliminated_player_ids).toEqual([])
  })

  it('a 0-rotation that hands a seat 25 cards commits the rotation and the knockout together', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_zero_seven: true })
    Object.assign(t.uno_sessions[0], { top_card: { id: 'top', color: 'red', kind: 'number', value: 3 } })
    t.uno_player_hands[0].cards = [
      { id: 'zero', color: 'red', kind: 'number', value: 0 },
      ...Array.from({ length: 25 }, (_, i) => card(`A${i}`)),
    ]
    const db = makeDb(t)
    const calls = spy(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'zero')).toEqual({})
    expect(calls.filter((c) => c.name === 'apply_uno_move')).toHaveLength(1)
    // direction 1: every hand moves to the next seat, so B received A's 25 cards and is knocked out
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['B'])
    expect(t.uno_player_hands[1].cards).toEqual([])
    expect(t.players.find((p) => p.id === 'B')!.spectator).toBe(true)
  })

  it('two knockouts from one swap both land, and both hands return to the pile', async () => {
    const t = swapTables()
    t.uno_player_hands[0].cards = Array.from({ length: 25 }, (_, i) => card(`A${i}`))
    expect(await processUnoSwap(makeDb(t).supabase, 'G', 'A', 'B')).toEqual({})
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A', 'B'])
    expect((t.uno_sessions[0].draw_pile as unknown[]).length).toBe(50)
  })

  it('a forced draw that crosses the limit commits the draw and the knockout together, crediting the setter', async () => {
    const t = unoTables()
    t.games[0].uno_mode = 'no_mercy'
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('d1'), card('d2')],
      draw_penalty: 2,
      draw_penalty_kind: 'draw2',
      last_play_player_id: 'C',
    })
    t.uno_player_hands[0].cards = Array.from({ length: 23 }, (_, i) => ({ ...card(`A${i}`), color: 'blue' }))
    const db = makeDb(t)
    const calls = spy(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    expect(calls.filter((c) => c.name === 'apply_uno_move')).toHaveLength(1)
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
    expect(t.uno_player_hands[0].cards).toEqual([])
    expect(t.players.find((p) => p.id === 'A')!.spectator).toBe(true)
    expect((t.uno_sessions[0].draw_pile as unknown[]).length).toBe(25)
    expect(t.uno_sessions[0].current_turn_index).toBe(1)
    expect((t.uno_player_hands[2].stats as Record<string, number>).uno_hs_knockouts).toBe(1)
  })

  it('a forced draw that crosses the limit loses cleanly: no draw, no knockout, no stats', async () => {
    const t = unoTables()
    t.games[0].uno_mode = 'no_mercy'
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('d1'), card('d2')],
      draw_penalty: 2,
      draw_penalty_kind: 'draw2',
      last_play_player_id: 'C',
    })
    t.uno_player_hands[0].cards = Array.from({ length: 23 }, (_, i) => ({ ...card(`A${i}`), color: 'blue' }))
    const before = JSON.stringify(t.uno_player_hands)
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(JSON.stringify(t.uno_player_hands)).toBe(before)
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual([])
  })

  it('a knockout that ends the round is part of the draw finish (one finish call, setter who left is not written)', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
    // Three seats became two when C left earlier (C's hand row and seat are gone); C set the pending penalty.
    t.uno_sessions[0].turn_order = ['A', 'B']
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [card('d1'), card('d2')],
      draw_penalty: 2,
      draw_penalty_kind: 'draw2',
      last_play_player_id: 'C',
    })
    t.uno_player_hands[0].cards = Array.from({ length: 23 }, (_, i) => ({ ...card(`A${i}`), color: 'blue' }))
    const db = makeDb(t)
    const calls = spy(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    expect(calls.filter((c) => c.name === 'apply_uno_move')).toHaveLength(0)
    const finish = calls.filter((c) => c.name === 'finish_uno_session')
    expect(finish).toHaveLength(1)
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('B')
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
    expect(t.games[0].status).toBe('finished')
    expect((finish[0].args.p_hand_writes as { player_id: string }[]).map((w) => w.player_id)).not.toContain('C')
  })
})

describe('failed state reads are internal errors, not "not found"', () => {
  it('uno: processUnoDraw and processUnoCall', async () => {
    const t = unoTables()
    const failing = makeDb(t, { failSelect: (tb) => tb === 'uno_sessions' }).supabase
    expect(await processUnoDraw(failing, 'G', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(await processUnoCall(failing, 'G', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })

  it('uno: a successful read with no row is still "Session not found"', async () => {
    const t = unoTables()
    t.uno_sessions = []
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({ error: 'Session not found' })
  })

  it('scrabble: a failed session read is an internal error', async () => {
    const t = scrabbleTables()
    const res = await processScrabblePass(
      makeDb(t, { failSelect: (tb) => tb === 'scrabble_sessions' }).supabase,
      'G',
      'A'
    )
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })
})

describe('scrabble session writes: lost CAS is skipped, database error is an error', () => {
  const passTables = () => {
    const t = scrabbleTables()
    t.scrabble_sessions[0].bag = []
    return t
  }

  it('processScrabblePass', async () => {
    const lost = passTables()
    let raced = false
    const db = makeDb(lost, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || raced) return
        raced = true
        lost.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(lost.scrabble_sessions[0].current_turn_index).toBe(0)

    const failed = passTables()
    const res = await processScrabblePass(
      makeDb(failed, { failRpc: (n) => n === 'apply_scrabble_move' }).supabase,
      'G',
      'A'
    )
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })

    const ok = passTables()
    expect(await processScrabblePass(makeDb(ok).supabase, 'G', 'A')).toEqual({})
    expect(ok.scrabble_sessions[0].current_turn_index).toBe(1)
  })

  it('processScrabbleExpireTurn: a database error is an error (a lost race stays a benign success)', async () => {
    const t = passTables()
    t.scrabble_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    const res = await processScrabbleExpireTurn(
      makeDb(t, { failRpc: (n) => n === 'apply_scrabble_move' }).supabase,
      'G'
    )
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })
})

describe('remaining session writes follow the same rule', () => {
  it('classic roulette with an empty pile: lost CAS is skipped, database error is an error', async () => {
    const mk = () => {
      const t = unoTables()
      Object.assign(t.uno_sessions[0], {
        phase: 'color_roulette',
        color_roulette_player_id: 'A',
        required_color: 'blue',
        draw_pile: [],
        discard_pile: [],
      })
      return t
    }
    const lost = mk()
    let raced = false
    const db = makeDb(lost, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        lost.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    const failed = await processUnoDraw(makeDb(mk(), { failRpc: (n) => n === 'apply_uno_move' }).supabase, 'G', 'A')
    expect(failed).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(await processUnoDraw(makeDb(mk()).supabase, 'G', 'A')).toEqual({})
  })

  it('scrabble early finish: a failed session read is an error, not "Session not found"', async () => {
    const t = scrabbleTables()
    const res = await finishScrabbleGameEarly(
      makeDb(t, { failSelect: (tb) => tb === 'scrabble_sessions' }).supabase,
      'G'
    )
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
  })
})

describe('a second expiry does not re-finalize a finished round', () => {
  const seriesTables = () => {
    const t = unoTables()
    Object.assign(t.games[0], {
      uno_series_scoring: true,
      uno_series_target: 100000,
      uno_series_scores: {},
      session_started_at: '2020-01-01T00:00:00.000Z',
      game_duration_seconds: 60,
    })
    return t
  }
  const game = () =>
    ({
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      game_duration_seconds: 60,
      uno_team_mode: false,
    }) as unknown as Parameters<typeof finishExpiredUnoGame>[1]

  it('two expiries award the round series points exactly once and flip the games row', async () => {
    const t = seriesTables()
    const db = makeDb(t)
    expect(await finishExpiredUnoGame(db.supabase, game())).toEqual({ won: true })
    const once = JSON.stringify(t.games[0].uno_series_scores)
    expect(once).not.toBe('{}')
    // The second expiry still holds a stale 'active' snapshot (game() above); the STORED row is already published.
    expect(t.games[0].status).toBe('finished')
    const second = await finishExpiredUnoGame(db.supabase, game())
    expect(second.error).toBeUndefined()
    expect(t.games[0].status).toBe('finished')
    expect(JSON.stringify(t.games[0].uno_series_scores)).toBe(once)
  })

  it('a stored game that is still active (the first finish never flipped it) is repaired by the second expiry without a second award', async () => {
    const t = seriesTables()
    const db = makeDb(t)
    expect(await finishExpiredUnoGame(db.supabase, game())).toEqual({ won: true })
    const once = JSON.stringify(t.games[0].uno_series_scores)
    t.games[0].status = 'active'
    expect((await finishExpiredUnoGame(db.supabase, game())).error).toBeUndefined()
    expect(t.games[0].status).toBe('finished')
    expect(JSON.stringify(t.games[0].uno_series_scores)).toBe(once)
  })

  it('a round a competing finisher already finished is never re-awarded: the function answers already_finished', async () => {
    const t = seriesTables()
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        // A competing finisher committed the round between our read and our call: BOTH rows are published.
        Object.assign(t.uno_sessions[0], { phase: 'finished', updated_at: '2026-01-01T00:00:09.000Z' })
        t.games[0].status = 'finished'
      },
    })
    const rec = recordWrites(db)
    expect(await finishExpiredUnoGame(db.supabase, game())).toEqual({ won: true })
    expect(t.games[0].uno_series_scores).toEqual({})
    expect(t.games[0].status).toBe('finished')
    // acknowledged, not repaired: the function flipped nothing itself
    expect(rec.mutations).toEqual([])
  })

  it('a finished session whose game row is still active is completed (the flip is repaired) without a second award', async () => {
    const t = seriesTables()
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].phase = 'finished'
      },
    })
    expect(await finishExpiredUnoGame(db.supabase, game())).toEqual({ won: true })
    expect(t.games[0].uno_series_scores).toEqual({})
    expect(t.games[0].status).toBe('finished')
  })
})

describe('scrabble host end-game and finished-session repair', () => {
  it('a host end that loses the claim to a play while the round is still running is skipped', async () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        // Read #1 is the finalize load; the play lands right after it (the round stays active).
        if (tb === 'scrabble_sessions' && ++reads === 1) t.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null, skipped: true })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
  })

  it('an expiry whose round was finished and reopened (the seats left) is skipped; the same live round with no seats stays an error', async () => {
    const changed = scrabbleTables()
    let reads = 0
    const db = makeDb(changed, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || ++reads !== 1) return
        // another request finished the round, Play Again reopened the lobby and the former seats left
        changed.scrabble_sessions[0].phase = 'finished'
        changed.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
        changed.games[0].status = 'waiting'
        changed.games[0].sessions_played = 2
        changed.scrabble_player_state = []
      },
    })
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null, skipped: true })
    // control: the SAME live round whose seats are all gone is a real problem
    const same = scrabbleTables()
    same.scrabble_player_state = []
    expect((await finishScrabbleGameEarly(makeDb(same).supabase, 'G')).error).toBe(INTERNAL_ERROR_MESSAGE)
  })

  it('a competing finish that committed (session and games row together) is a plain success', async () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || ++reads !== 1) return
        // The competing finish is ONE transaction: the session and the games row change together.
        t.scrabble_sessions[0].phase = 'finished'
        t.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
        t.games[0].status = 'finished'
      },
    })
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null })
    expect(t.games[0].status).toBe('finished')
  })

  it('a finished session with the games row still active completes the flip without re-tallying scores', async () => {
    const t = scrabbleTables()
    t.scrabble_sessions[0].phase = 'finished'
    t.games[0].status = 'active'
    const scoresBefore = JSON.stringify(t.scrabble_player_state)
    expect(await finishScrabbleGameEarly(makeDb(t).supabase, 'G')).toEqual({ error: null })
    expect(t.games[0].status).toBe('finished')
    expect(JSON.stringify(t.scrabble_player_state)).toBe(scoresBefore)
  })

  it('reports an unresolved games-row flip failure instead of success', async () => {
    const t = scrabbleTables()
    t.scrabble_sessions[0].phase = 'finished'
    t.games[0].status = 'active'
    const res = await finishScrabbleGameEarly(
      makeDb(t, { failRpc: (n) => n === 'finish_scrabble_session' }).supabase,
      'G'
    )
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
  })

  it('an expiry decided about round A reads an empty tally of round B: skipped; the same round stays an internal error', async () => {
    const mk = () => {
      const t = scrabbleTables()
      Object.assign(t.games[0], { session_started_at: '2026-02-01T00:00:00.000Z', game_duration_seconds: 60 })
      t.scrabble_player_state = []
      return t
    }
    const gameOf = (startedAt: string) =>
      ({
        id: 'G',
        status: 'active',
        session_started_at: startedAt,
        game_duration_seconds: 60,
      }) as unknown as Parameters<typeof finishExpiredScrabbleGame>[1]
    // the snapshot named another round than the live one: nothing to finish, nothing wrong
    const other = mk()
    expect(await finishExpiredScrabbleGame(makeDb(other).supabase, gameOf('2020-01-01T00:00:00.000Z'))).toEqual({
      finished: false,
    })
    // the snapshot IS the live round: an empty tally is an error
    const same = mk()
    expect((await finishExpiredScrabbleGame(makeDb(same).supabase, gameOf('2026-02-01T00:00:00.000Z'))).error).toBe(
      INTERNAL_ERROR_MESSAGE
    )
  })

  it('the timer path observes the same unresolved flip failure and repairs a healthy one', async () => {
    const mk = () => {
      const t = scrabbleTables()
      t.scrabble_sessions[0].phase = 'finished'
      t.games[0].status = 'active'
      t.games[0].game_duration_seconds = 60
      return t
    }
    const expiredGame = {
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      game_duration_seconds: 60,
    } as unknown as Parameters<typeof finishExpiredScrabbleGame>[1]
    expect(
      await finishExpiredScrabbleGame(
        makeDb(mk(), { failRpc: (n) => n === 'finish_scrabble_session' }).supabase,
        expiredGame
      )
    ).toEqual({ finished: false, error: INTERNAL_ERROR_MESSAGE })
    const healthy = mk()
    expect(await finishExpiredScrabbleGame(makeDb(healthy).supabase, expiredGame)).toEqual({ finished: true })
    expect(healthy.games[0].status).toBe('finished')
  })

  it('a leave whose player-state read fails writes nothing', async () => {
    const t = scrabbleTables()
    const res = await removeScrabblePlayer(
      makeDb(t, { failSelect: (tb) => tb === 'scrabble_player_state' }).supabase,
      'G',
      'C',
      'C'
    )
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B', 'C'])
    expect(t.players.map((p) => p.id)).toContain('C')
  })
})

describe('scrabble finish: seated players only, honest rereads and expiry results', () => {
  const rackless = () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    return t
  }

  it('a host finish does not rank a seat that already left the turn order (stale state row)', async () => {
    const t = rackless()
    t.scrabble_sessions[0].turn_order = ['B', 'C']
    t.scrabble_player_state.find((x) => x.player_id === 'A')!.score = 99
    expect(await finishScrabbleGameEarly(makeDb(t).supabase, 'G')).toEqual({ error: null })
    expect(t.scrabble_sessions[0].winner_player_id).not.toBe('A')
    // ...and the stale row's score is not rewritten either
    expect(t.scrabble_player_state.find((x) => x.player_id === 'A')!.score).toBe(99)
  })

  it('a failed reread after a lost claim is an error, not a conflict', async () => {
    const t = rackless()
    let reads = 0
    const db = makeDb(t, {
      failSelect: (tb) => tb === 'scrabble_sessions' && reads >= 1 && reads++ >= 1,
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || reads > 0) return
        reads = 1
        t.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })

  it('expiry whose claim lost to a running round is not finished (and not an error)', async () => {
    const t = rackless()
    // the stored limit equals the snapshot's (60): the expiry reaches the VERSION check instead of the limit check
    t.games[0].game_duration_seconds = 60
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || raced) return
        raced = true
        t.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    const expiredGame = {
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      game_duration_seconds: 60,
    } as unknown as Parameters<typeof finishExpiredScrabbleGame>[1]
    expect(await finishExpiredScrabbleGame(db.supabase, expiredGame)).toEqual({ finished: false })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    // control: the same expiry with an UNCHANGED version finishes the round
    const control = rackless()
    control.games[0].game_duration_seconds = 60
    expect(await finishExpiredScrabbleGame(makeDb(control).supabase, expiredGame)).toEqual({ finished: true })
    expect(control.scrabble_sessions[0].phase).toBe('finished')
  })
})

describe('every Uno finish site is one finish_uno_session call', () => {
  const num = (id: string, color: string, value: number) => ({ id, color, kind: 'number', value })
  const going = (extra: Record<string, unknown> = {}) => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_series_scoring: true, uno_series_target: 100000, uno_series_scores: {}, ...extra })
    Object.assign(t.uno_sessions[0], { top_card: num('top', 'red', 3) })
    t.uno_player_hands[0].cards = [num('A1', 'red', 5)]
    t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
    t.uno_player_hands[2].cards = [num('C1', 'blue', 4)]
    t.uno_player_hands[3].cards = [num('D1', 'blue', 6)]
    return t
  }

  it('a play that empties the last card finishes the round atomically', async () => {
    const t = going()
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({})
    // ONE finish call carries A's emptied hand; nothing is written before or after it
    const finishCalls = rec.rpcs.filter((c) => c.name === 'finish_uno_session')
    expect(finishCalls).toHaveLength(1)
    expect(
      (finishCalls[0].args.p_hand_writes as { player_id: string; cards?: unknown[] }[]).find((w) => w.player_id === 'A')
        ?.cards
    ).toEqual([])
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_player_hands[0].cards).toEqual([])
    expect(t.players.find((p) => p.id === 'A')!.spectator).toBe(true)
    expect(t.games[0].status).toBe('finished')
    // 9 + 4 + 6 left in the other hands
    expect(t.games[0].uno_series_scores).toEqual({ A: 19 })
  })

  it('the series award skips a seat that left (left_player_ids, or already out of turn_order) but still holds cards', async () => {
    // Team-Up style leaver: still in turn_order, marked left
    const left = going()
    left.uno_sessions[0].left_player_ids = ['C']
    expect(await processUnoPlay(makeDb(left).supabase, 'G', 'A', 'A1')).toEqual({})
    expect(left.games[0].uno_series_scores).toEqual({ A: 9 + 6 })
    // Standard leave: the turn_order change committed, the hand row not deleted yet
    const gone = going()
    gone.uno_sessions[0].turn_order = ['A', 'B', 'D']
    expect(await processUnoPlay(makeDb(gone).supabase, 'G', 'A', 'A1')).toEqual({})
    expect(gone.games[0].uno_series_scores).toEqual({ A: 9 + 6 })
  })

  it('hands are read only AFTER the session read resolved; a move committing in between makes the finish claim lose', async () => {
    const t = going()
    const db = makeDb(t)
    const log: string[] = []
    let releaseSession!: () => void
    const sessionGate = new Promise<void>((resolve) => (releaseSession = resolve))
    const realFrom = db.supabase.from
    db.supabase.from = (table: string) => {
      const b = realFrom(table) as unknown as {
        maybeSingle: () => Promise<unknown>
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => unknown
      }
      if (table === 'uno_sessions') {
        const realMaybe = b.maybeSingle.bind(b)
        // The session read stays pending on a deferred promise until the test releases it.
        b.maybeSingle = () => {
          log.push('session:start')
          return sessionGate.then(() => realMaybe()).then((out) => (log.push('session:done'), out))
        }
      }
      if (table === 'uno_player_hands') {
        const realThen = b.then.bind(b)
        b.then = (res, rej) => {
          log.push('hands:start')
          // another request's move commits its session version and its hands before this read returns
          t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
          t.uno_player_hands[1].cards = [num('B1', 'blue', 9), num('B2', 'blue', 20)]
          return realThen(res, rej)
        }
      }
      return b as never
    }
    const pending = processUnoPlay(db.supabase, 'G', 'A', 'A1')
    await new Promise((resolve) => setTimeout(resolve, 10))
    // While the session read is pending, a parallel implementation would already have started the hands read.
    expect(log).toEqual(['session:start'])
    releaseSession()
    expect(await pending).toEqual({ skipped: true })
    expect(log.indexOf('hands:start')).toBeGreaterThan(log.indexOf('session:done'))
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.games[0].uno_series_scores).toEqual({})
  })

  it('a play that loses the finish claim changes nothing', async () => {
    const t = going()
    const before = JSON.stringify({ players: t.players, hands: t.uno_player_hands, games: t.games })
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    const topBefore = JSON.stringify(t.uno_sessions[0].top_card)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ skipped: true })
    expect(t.uno_player_hands[0].cards).toEqual([num('A1', 'red', 5)])
    expect(t.games[0].status).toBe('active')
    expect(t.games[0].uno_series_scores).toEqual({})
    // every entity the rejected finish would have written is untouched (players incl. spectator flags, hands, games)
    expect(JSON.stringify({ players: t.players, hands: t.uno_player_hands, games: t.games })).toBe(before)
    expect(JSON.stringify(t.uno_sessions[0].top_card)).toBe(topBefore)
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it("a 0-rotation that hands the mover's last card to another seat does not credit the mover for the UNO call", async () => {
    const t = going({ uno_zero_seven: true })
    t.uno_sessions[0].top_card = num('top', 'red', 3)
    t.uno_player_hands[0].cards = [num('A0', 'red', 0), num('A2', 'blue', 9)]
    t.uno_player_hands[1].cards = [num('B1', 'blue', 1), num('B2', 'blue', 2), num('B3', 'blue', 3)]
    t.uno_player_hands[2].cards = [num('C1', 'blue', 4), num('C2', 'blue', 5), num('C3', 'blue', 6)]
    t.uno_player_hands[3].cards = [num('D1', 'blue', 6), num('D2', 'blue', 7), num('D3', 'blue', 8)]
    // every hand moves one seat: A (one card left after the 0) passes it on and receives D's three
    expect(await processUnoPlay(makeDb(t).supabase, 'G', 'A', 'A0', true)).toEqual({})
    const mover = t.uno_player_hands[0]
    expect((mover.cards as unknown[]).length).toBe(3)
    expect((mover.stats as Record<string, number> | undefined)?.uno_uno_calls ?? 0).toBe(0)
  })

  it('a 0-rotation that leaves the MOVER on the single card records the inline call in the session AND the stats', async () => {
    const t = going({ uno_zero_seven: true })
    t.uno_sessions[0].top_card = num('top', 'red', 3)
    t.uno_player_hands[0].cards = [num('A0', 'red', 0), num('A2', 'blue', 9), num('A3', 'blue', 8)]
    t.uno_player_hands[1].cards = [num('B1', 'blue', 1), num('B2', 'blue', 2)]
    t.uno_player_hands[2].cards = [num('C1', 'blue', 4), num('C2', 'blue', 5)]
    t.uno_player_hands[3].cards = [num('D1', 'blue', 6)]
    // rotation: A receives D's single card, so A owes (and has made) the call
    expect(await processUnoPlay(makeDb(t).supabase, 'G', 'A', 'A0', true)).toEqual({})
    expect((t.uno_player_hands[0].cards as unknown[]).length).toBe(1)
    expect(t.uno_sessions[0].uno_pending_player).toBe('A')
    expect(t.uno_sessions[0].uno_called).toBe(true)
    expect((t.uno_player_hands[0].stats as Record<string, number> | undefined)?.uno_uno_calls).toBe(1)
  })

  it('a marked Team-Up leaver (still in turn_order, legacy hand row) cannot jump in', async () => {
    const mk = (marked: boolean) => {
      const t = going({ uno_jump_in: true })
      Object.assign(t.uno_sessions[0], { current_turn_index: 1, left_player_ids: marked ? ['A'] : [] })
      t.uno_player_hands[0].cards = [num('A1', 'red', 3), num('A2', 'blue', 9)]
      return t
    }
    const marked = mk(true)
    expect((await processUnoPlay(makeDb(marked).supabase, 'G', 'A', 'A1', false, { jumpIn: true })).error).toBe(
      'You are not in this game'
    )
    expect(marked.uno_player_hands[0].cards).toHaveLength(2)
    // control: the same jump-in by a seated player is accepted
    const seated = mk(false)
    expect(await processUnoPlay(makeDb(seated).supabase, 'G', 'A', 'A1', false, { jumpIn: true })).toEqual({})
  })

  it('a multi-play that empties the hand finishes the round atomically', async () => {
    const t = going({ uno_multi_play_mode: 'same_color' })
    t.uno_player_hands[0].cards = [num('A1', 'red', 5), num('A2', 'red', 7)]
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlayMulti(db.supabase, 'G', 'A', ['A1', 'A2'])).toEqual({})
    // ONE finish call carries A's emptied hand; nothing is written before or after it
    const finishCalls = rec.rpcs.filter((c) => c.name === 'finish_uno_session')
    expect(finishCalls).toHaveLength(1)
    expect(
      (finishCalls[0].args.p_hand_writes as { player_id: string; cards?: unknown[] }[]).find((w) => w.player_id === 'A')
        ?.cards
    ).toEqual([])
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_player_hands[0].cards).toEqual([])
    expect(t.games[0].status).toBe('finished')
    expect(t.games[0].uno_series_scores).toEqual({ A: 19 })
  })

  it('a teammate forfeit finishes the round atomically', async () => {
    const t = going({ uno_team_mode: true })
    Object.assign(t.uno_sessions[0], { phase: 'team_leave_decision', team_decider_id: 'C', left_player_ids: ['A'] })
    expect(await processUnoTeamLeaveDecision(makeDb(t).supabase, 'G', 'C', 'forfeit')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.games[0].status).toBe('finished')
  })

  it('a leave that ends the round removes the leaver and finishes in one call (retried after a lost claim)', async () => {
    const t = going()
    // Three players, one already out: the second leave leaves a lone survivor.
    t.uno_sessions[0].turn_order = ['A', 'B']
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    const rec = recordWrites(db)
    expect(await removeUnoPlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.players.map((p) => p.id)).not.toContain('B')
    expect(t.uno_player_hands.map((h) => h.player_id)).not.toContain('B')
    expect(t.games[0].status).toBe('finished')
    // the lost claim was retried; the winning finish call CARRIES the removal, and nothing was written separately
    const finishes = rec.rpcs.filter((c) => c.name === 'finish_uno_session')
    expect(finishes).toHaveLength(2)
    expect(finishes[finishes.length - 1].args.p_remove_player_id).toBe('B')
    expect(rec.mutations).toEqual([])
  })

  it('a Team-Up leave that removes the whole team finishes the round and removes the leaver in one call', async () => {
    const t = going({ uno_team_mode: true })
    // A's partner (C) holds no cards, so no teammate decision is possible: the other team wins.
    t.uno_player_hands[2].cards = []
    const db = makeDb(t)
    const calls = recordWrites(db)
    expect(await removeUnoPlayer(db.supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.players.map((p) => p.id)).not.toContain('A')
    expect(t.games[0].status).toBe('finished')
    expect(calls.rpcs.filter((c) => c.name === 'finish_uno_session').map((c) => c.args.p_remove_player_id)).toEqual([
      'A',
    ])
    expect(calls.mutations).toEqual([])
  })

  it('a Team-Up finishing leave that loses the claim is retried against the fresh session', async () => {
    const t = going({ uno_team_mode: true })
    t.uno_player_hands[2].cards = []
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await removeUnoPlayer(db.supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.players.map((p) => p.id)).not.toContain('A')
  })

  it('a finishing leave that finds the round already published retains the leaver in the result', async () => {
    const t = going()
    t.uno_sessions[0].turn_order = ['A', 'B']
    // The competing finish lands between the leave's read and its finish call.
    let raced = false
    const hooked = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        // the competing finish published BOTH rows: the games row and the session (with its new version)
        t.uno_sessions[0].phase = 'finished'
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
        t.games[0].status = 'finished'
      },
    })
    expect(await removeUnoPlayer(hooked.supabase, 'G', 'B', 'B')).toEqual({ error: null, retained: true })
    expect(t.players.map((p) => p.id)).toContain('B')
    expect(t.uno_player_hands.map((h) => h.player_id)).toContain('B')
    expect(t.games[0].uno_series_scores).toEqual({})
  })
})

/** Records the rpc calls and every direct table mutation (delete / update / insert) made through a fake database. */
function recordWrites(db: ReturnType<typeof makeDb>) {
  const rpcs: { name: string; args: Record<string, unknown> }[] = []
  const mutations: string[] = []
  const realRpc = db.supabase.rpc.bind(db.supabase)
  db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
    rpcs.push({ name, args })
    return realRpc(name, args)
  }
  const realFrom = db.supabase.from.bind(db.supabase)
  db.supabase.from = (table: string) => {
    const builder = realFrom(table)
    return new Proxy(builder, {
      get(target, key, receiver) {
        if (key === 'delete' || key === 'update' || key === 'insert' || key === 'upsert')
          return (...args: unknown[]) => {
            mutations.push(`${String(key)}:${table}`)
            return (target as Record<string | symbol, (...a: unknown[]) => unknown>)[key](...args)
          }
        return Reflect.get(target, key, receiver)
      },
    })
  }
  return { rpcs, mutations }
}

describe('every Scrabble finish site is one finish_scrabble_session call', () => {
  it('a stalemate pass ends the round: scores, winner and the games flip land together', async () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    Object.assign(t.scrabble_sessions[0], { bag: [], consecutive_passes: 5 })
    t.scrabble_player_state.find((x) => x.player_id === 'B')!.score = 50
    // A is stuck with a Q (10 points): the finish must DEDUCT it, so the stored score differs from the pre-finish one
    const a = t.scrabble_player_state.find((x) => x.player_id === 'A')!
    a.rack = ['Q']
    a.score = 5
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
    expect(t.scrabble_sessions[0].phase).toBe('finished')
    expect(t.scrabble_sessions[0].winner_player_id).toBe('B')
    expect(t.games[0].status).toBe('finished')
    const finish = rec.rpcs.find((c) => c.name === 'finish_scrabble_session')!
    const writes = finish.args.p_state_writes as { player_id: string; score?: number }[]
    expect(writes.find((w) => w.player_id === 'A')?.score).toBe(-5)
    expect(a.score).toBe(-5)
    // the scores come from the finish call itself, never from a write made after it
    expect(rec.mutations).toEqual([])
  })

  it('a stalemate pass that loses the finish claim changes nothing', async () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    Object.assign(t.scrabble_sessions[0], { bag: [], consecutive_passes: 5 })
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || raced) return
        raced = true
        t.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
  })

  it('a leave that ends the round removes the leaver and finishes in one call', async () => {
    const t = scrabbleTables()
    t.scrabble_sessions[0].turn_order = ['A', 'B']
    const db = makeDb(t)
    const calls = recordWrites(db)
    expect(await removeScrabblePlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.scrabble_sessions[0].phase).toBe('finished')
    expect(t.players.map((p) => p.id)).not.toContain('B')
    expect(t.scrabble_player_state.map((x) => x.player_id)).not.toContain('B')
    expect(t.games[0].status).toBe('finished')
    expect(
      calls.rpcs.filter((c) => c.name === 'finish_scrabble_session').map((c) => c.args.p_remove_player_id)
    ).toEqual(['B'])
    expect(calls.mutations).toEqual([])
  })
})

describe('round identity and mover writes around a finish', () => {
  const rackless = () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    return t
  }
  const expiredFor = (over: Record<string, unknown> = {}) =>
    ({
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      sessions_played: 1,
      game_duration_seconds: 60,
      ...over,
    }) as unknown as Parameters<typeof finishExpiredScrabbleGame>[1]

  it.each([
    ['the round count alone', { sessions_played: 2 }],
    ['the round start alone', { session_started_at: '2026-02-01T00:00:00.000Z' }],
  ])('scrabble expiry: %s changing is enough to refuse the finish', async (_label, changed) => {
    const t = rackless()
    t.games[0].game_duration_seconds = 60
    Object.assign(t.games[0], changed)
    expect(await finishExpiredScrabbleGame(makeDb(t).supabase, expiredFor())).toEqual({ finished: false })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
  })

  it('scrabble expiry decided about an EARLIER round never finishes a later round', async () => {
    const t = rackless()
    t.games[0].game_duration_seconds = 60
    // A rematch installed round 2 after the expiry snapshot (round 1) was taken.
    t.games[0].sessions_played = 2
    t.games[0].session_started_at = '2026-02-01T00:00:00.000Z'
    const res = await finishExpiredScrabbleGame(makeDb(t).supabase, expiredFor())
    expect(res).toEqual({ finished: false })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
    // ...while the same round finishes.
    const same = rackless()
    same.games[0].game_duration_seconds = 60
    expect(await finishExpiredScrabbleGame(makeDb(same).supabase, expiredFor())).toEqual({ finished: true })
  })

  it('uno expiry decided about an EARLIER round never finishes a later round', async () => {
    const t = unoTables()
    // the stored limit matches the snapshot, so the changed round count is the ONLY mismatch
    t.games[0].game_duration_seconds = 60
    t.games[0].sessions_played = 2
    const res = await finishExpiredUnoGame(makeDb(t).supabase, expiredFor() as never)
    expect(res).toEqual({ won: false, roundMismatch: true })
    expect(t.uno_sessions[0].phase).toBe('playing')
    // ...while the same round (matching count AND limit) finishes
    const same = unoTables()
    same.games[0].game_duration_seconds = 60
    expect(await finishExpiredUnoGame(makeDb(same).supabase, expiredFor() as never)).toMatchObject({ won: true })
    expect(same.uno_sessions[0].phase).toBe('finished')
  })

  it('a move on a round that expired is not applied as a finish of a LATER round (rematch after the read)', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { session_started_at: '2020-01-01T00:00:00.000Z', game_duration_seconds: 60 })
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        // 'players' is the last read of the state load.
        if (tb !== 'players' || raced) return
        raced = true
        // A rematch started a new round between the read and the finish.
        t.games[0].session_started_at = '2026-02-01T00:00:00.000Z'
      },
    })
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ skipped: true })
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it('a host finish with no state rows (failed read / nobody seated) writes nothing', async () => {
    const t = rackless()
    const failed = await finishScrabbleGameEarly(
      makeDb(t, { failSelect: (tb) => tb === 'scrabble_player_state' }).supabase,
      'G'
    )
    expect(failed).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    t.scrabble_player_state = []
    expect(await finishScrabbleGameEarly(makeDb(t).supabase, 'G')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
  })

  // A chess-clock pass that does not end the round: the clock deduction commits WITH the session claim.
  const chessPass = () => {
    const t = rackless()
    t.scrabble_sessions[0].clock_mode = 'chess'
    t.scrabble_player_state.forEach((x) => (x.clock_ms_remaining = 100_000))
    t.scrabble_sessions[0].turn_started_at = new Date(Date.now() - 10_000).toISOString()
    t.scrabble_sessions[0].bag = []
    return t
  }
  const spyRpc = (db: ReturnType<typeof makeDb>, before?: (name: string) => void) => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const realRpc = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args })
      before?.(name)
      return realRpc(name, args)
    }
    return calls
  }
  const clockOf = (t: Tables) => t.scrabble_player_state.find((x) => x.player_id === 'A')!.clock_ms_remaining as number

  it('control: the session claim and the mover clock commit in ONE move call', async () => {
    const t = chessPass()
    const db = makeDb(t)
    const calls = spyRpc(db)
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
    const moves = calls.filter((c) => c.name === 'apply_scrabble_move')
    expect(moves).toHaveLength(1)
    const writes = moves[0].args.p_state_writes as { player_id: string; clock_ms_remaining: number }[]
    expect(writes[0].player_id).toBe('A')
    expect(writes[0].clock_ms_remaining).toBeLessThan(100_000)
    expect(clockOf(t)).toBeLessThan(100_000)
    expect(t.scrabble_sessions[0].current_turn_index).toBe(1)
  })

  it('a finish that published the round first makes the move lost: nothing of the move is written', async () => {
    const t = chessPass()
    const db = makeDb(t)
    spyRpc(db, (name) => {
      if (name === 'apply_scrabble_move') t.scrabble_sessions[0].phase = 'finished'
    })
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(clockOf(t)).toBe(100_000)
    expect(t.scrabble_sessions[0].current_turn_index).toBe(0)
  })

  it('a finish that published BOTH rows (session version and games row) makes the move lost too', async () => {
    const t = chessPass()
    const db = makeDb(t)
    spyRpc(db, (name) => {
      if (name !== 'apply_scrabble_move') return
      Object.assign(t.scrabble_sessions[0], { phase: 'finished', updated_at: '2026-01-01T00:00:09.000Z' })
      t.games[0].status = 'finished'
    })
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(clockOf(t)).toBe(100_000)
    expect(t.games[0].status).toBe('finished')
  })

  it('a delayed move of an earlier round cannot touch the rematch (the session version moved)', async () => {
    const t = chessPass()
    const db = makeDb(t)
    spyRpc(db, (name) => {
      if (name !== 'apply_scrabble_move') return
      // A finish AND a rematch landed after the move read the session: a new version, fresh state rows.
      t.scrabble_sessions[0].phase = 'playing'
      t.scrabble_sessions[0].updated_at = '2026-02-01T00:00:00.000Z'
      t.scrabble_player_state = t.scrabble_player_state.map((x, i) => ({
        ...x,
        id: `round2-${i}`,
        clock_ms_remaining: 300_000,
        score: 0,
      }))
    })
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(clockOf(t)).toBe(300_000)
  })

  it('an invalid answer from the move function is an error, not a clean move', async () => {
    const t = chessPass()
    const db = makeDb(t)
    const realRpc = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) =>
      name === 'apply_scrabble_move'
        ? Promise.resolve({ data: { status: 'invalid' }, error: null })
        : realRpc(name, args)
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })

  it('a delayed move whose mover left in between is lost (the leave committed a new session version first)', async () => {
    const t = chessPass()
    const db = makeDb(t)
    spyRpc(db, (name) => {
      if (name !== 'apply_scrabble_move') return
      // An active-game leave: the session is rewritten (turn order, turn, new version) BEFORE the state row is deleted.
      Object.assign(t.scrabble_sessions[0], {
        turn_order: ['B', 'C'],
        current_turn_index: 0,
        updated_at: '2026-02-01T00:00:00.000Z',
      })
      t.scrabble_player_state = t.scrabble_player_state.filter((x) => x.player_id !== 'A')
    })
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    // the leave's turn stands: the stale move advanced nothing
    expect(t.scrabble_sessions[0].current_turn_index).toBe(0)
    expect(t.scrabble_sessions[0].turn_order).toEqual(['B', 'C'])
  })

  it('a move for a player whose state row is gone (version unchanged) is ignored, not an error', async () => {
    const t = chessPass()
    const db = makeDb(t)
    spyRpc(db, (name) => {
      if (name === 'apply_scrabble_move')
        t.scrabble_player_state = t.scrabble_player_state.filter((x) => x.player_id !== 'A')
    })
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
  })

  it('a continuing pass / turn expiry is applied through the locked move (an Admin End after the read makes it skipped)', async () => {
    const adminEnds = (t: Tables) => {
      let ended = false
      return makeDb(t, {
        afterSessionRead: (tb) => {
          if (tb !== 'scrabble_sessions' || ended) return
          ended = true
          t.games[0].status = 'finished' // Admin End: the session row and its version are untouched
        },
      })
    }
    const ended = scrabbleTables()
    Object.assign(ended.scrabble_sessions[0], { bag: ['E', 'E', 'E'] })
    const endedDb = adminEnds(ended)
    const rec = recordWrites(endedDb)
    const turn = ended.scrabble_sessions[0].current_turn_index
    expect(await processScrabblePass(endedDb.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(ended.scrabble_sessions[0].current_turn_index).toBe(turn)
    expect(rec.mutations).toEqual([])
    expect(rec.rpcs.filter((c) => c.name === 'apply_scrabble_move')).toHaveLength(1)
    // control: the same pass in an active game advances the turn
    const active = scrabbleTables()
    Object.assign(active.scrabble_sessions[0], { bag: ['E', 'E', 'E'] })
    expect(await processScrabblePass(makeDb(active).supabase, 'G', 'A')).toEqual({})
    expect(active.scrabble_sessions[0].current_turn_index).not.toBe(turn)
  })

  it('the next turn clock is started by the database when the move commits, never sent from a time computed before the lock wait', async () => {
    const t = scrabbleTables()
    t.games[0].timer_seconds = 30
    Object.assign(t.scrabble_sessions[0], { bag: ['E', 'E', 'E'] })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
    const move = rec.rpcs.find((c) => c.name === 'apply_scrabble_move')!
    expect(move.args.p_start_turn_clock).toBe(true)
    // the patch carries NO caller-computed timing: the function stamps it under the lock
    expect(move.args.p_session_patch).not.toHaveProperty('turn_deadline_at')
    expect(move.args.p_session_patch).not.toHaveProperty('turn_started_at')
    // a chess clock is the same: the turn start is the database's
    const chess = scrabbleTables()
    Object.assign(chess.scrabble_sessions[0], {
      clock_mode: 'chess',
      bag: ['E', 'E', 'E'],
      turn_started_at: new Date(Date.now() - 5_000).toISOString(),
    })
    chess.scrabble_player_state.forEach((x) => (x.clock_ms_remaining = 600_000))
    const chessDb = makeDb(chess)
    const chessRec = recordWrites(chessDb)
    expect(await processScrabblePass(chessDb.supabase, 'G', 'A')).toEqual({})
    const chessMoves = chessRec.rpcs.filter((c) => c.name === 'apply_scrabble_move')
    expect(chessMoves).toHaveLength(1)
    expect(chessMoves[0].args.p_start_turn_clock).toBe(true)
    expect(chessMoves[0].args.p_session_patch).not.toHaveProperty('turn_started_at')
  })

  it("another seat leaving while the same player stays on turn does not restart that player's clock (Scrabble); a hand-off does", async () => {
    const mk = (turnIndex: number, mode: 'standard' | 'chess') => {
      const t = scrabbleTables()
      t.games[0].timer_seconds = 30
      Object.assign(t.scrabble_sessions[0], { current_turn_index: turnIndex, clock_mode: mode, bag: ['E', 'E', 'E'] })
      return t
    }
    for (const mode of ['standard', 'chess'] as const) {
      const same = mk(0, mode) // A is on turn, C leaves
      const db = makeDb(same)
      const rec = recordWrites(db)
      expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
      const leave = rec.rpcs.find((c) => c.name === 'leave_scrabble_seat')!
      expect(leave.args.p_start_turn_clock).toBe(false)
      expect(leave.args.p_session_patch).not.toHaveProperty('turn_started_at')
      expect(leave.args.p_session_patch).not.toHaveProperty('turn_deadline_at')
      const handoff = mk(2, mode) // C is on turn and leaves: the next seat gets a database-stamped start
      const hdb = makeDb(handoff)
      const hrec = recordWrites(hdb)
      expect(await removeScrabblePlayer(hdb.supabase, 'G', 'C', 'C')).toEqual({ error: null })
      expect(hrec.rpcs.find((c) => c.name === 'leave_scrabble_seat')!.args.p_start_turn_clock).toBe(true)
    }
  })

  it('a standard leave needs no settings read, hand-off or not (the database reads the timer under its lock)', async () => {
    const t = scrabbleTables()
    t.games[0].timer_seconds = 30
    Object.assign(t.scrabble_sessions[0], { current_turn_index: 0, bag: ['E', 'E', 'E'] })
    let settingsReads = 0
    const db = makeDb(t, {
      failSelect: (tb) => {
        if (tb === 'games') settingsReads += 1
        return false
      },
    })
    const rec = recordWrites(db)
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    const withoutSettings = settingsReads
    // the same-turn leave makes NO settings read at all (not merely fewer than a hand-off)
    expect(withoutSettings).toBe(0)
    // a hand-off (the player on turn leaves) needs none either: it sends the clock-start flag and the database picks the timer
    const handoff = scrabbleTables()
    handoff.games[0].timer_seconds = 30
    Object.assign(handoff.scrabble_sessions[0], { current_turn_index: 2, bag: ['E', 'E', 'E'] })
    let handoffReads = 0
    const hdb = makeDb(handoff, {
      failSelect: (tb) => {
        if (tb === 'games') handoffReads += 1
        return false
      },
    })
    const hrec = recordWrites(hdb)
    expect(await removeScrabblePlayer(hdb.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(handoffReads).toBe(0)
    expect(hrec.rpcs.find((c) => c.name === 'leave_scrabble_seat')!.args.p_start_turn_clock).toBe(true)
    // the same player staying on turn keeps their running deadline: no flag
    expect(rec.rpcs.find((c) => c.name === 'leave_scrabble_seat')!.args.p_start_turn_clock).toBe(false)
  })

  it('an expiry of an already-finished UNO round repairs the publication even when the hands cannot be read', async () => {
    const t = unoTables()
    t.games[0].game_duration_seconds = 60
    Object.assign(t.uno_sessions[0], { phase: 'finished' })
    const db = makeDb(t, { failSelect: (tb) => tb === 'uno_player_hands' })
    const rec = recordWrites(db)
    expect(
      await finishExpiredUnoGame(db.supabase, {
        id: 'G',
        status: 'active',
        session_started_at: '2020-01-01T00:00:00.000Z',
        game_duration_seconds: 60,
        uno_team_mode: false,
      } as unknown as Parameters<typeof finishExpiredUnoGame>[1])
    ).toEqual({ won: true })
    expect(t.games[0].status).toBe('finished')
    expect(rec.rpcs.find((c) => c.name === 'finish_uno_session')?.args.p_session_patch).toEqual({})
    // a LIVE round still needs the hands: a failed read is an error
    const live = unoTables()
    live.games[0].game_duration_seconds = 60
    const liveRes = await finishExpiredUnoGame(
      makeDb(live, { failSelect: (tb) => tb === 'uno_player_hands' }).supabase,
      {
        id: 'G',
        status: 'active',
        session_started_at: '2020-01-01T00:00:00.000Z',
        game_duration_seconds: 60,
        uno_team_mode: false,
      } as unknown as Parameters<typeof finishExpiredUnoGame>[1]
    )
    expect(liveRes.error).toBe(INTERNAL_ERROR_MESSAGE)
  })

  it('an untimed read still marks the handoff: the database decides the deadline (a timer set after the read gets one)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T12:00:00.000Z') })
    try {
      const deadline = new Date('2026-06-01T12:00:30.000Z').toISOString()
      // the timer is switched on AFTER every read the app makes (it was untimed then): right before the fake database handles
      // the move RPC, so the app's settings snapshot says 0 while the database reads 30
      const enableBeforeMove = (db: ReturnType<typeof makeDb>, t: Tables) => {
        const real = db.supabase.rpc
        db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
          if (name === 'apply_uno_move' || name === 'apply_scrabble_move') t.games[0].timer_seconds = 30
          return real(name, args)
        }
      }
      const t = scrabbleTables()
      t.games[0].timer_seconds = 0
      Object.assign(t.scrabble_sessions[0], { bag: ['E', 'E', 'E'] })
      const db = makeDb(t)
      enableBeforeMove(db, t)
      const rec = recordWrites(db)
      expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
      const move = rec.rpcs.find((c) => c.name === 'apply_scrabble_move')!
      expect(move.args.p_start_turn_clock).toBe(true)
      expect(t.scrabble_sessions[0].turn_deadline_at).toBe(deadline)
      const u = unoTables()
      u.games[0].timer_seconds = 0
      Object.assign(u.uno_sessions[0], { drawn_card_id: 'A1' })
      const udb = makeDb(u)
      enableBeforeMove(udb, u)
      const urec = recordWrites(udb)
      expect(await processUnoPass(udb.supabase, 'G', 'A')).toEqual({})
      expect(urec.rpcs.find((c) => c.name === 'apply_uno_move')!.args.p_restart_turn_timer).toBe(true)
      expect(u.uno_sessions[0].turn_deadline_at).toBe(deadline)
      // control: a timer that stays off leaves no deadline
      const c = scrabbleTables()
      c.games[0].timer_seconds = 0
      Object.assign(c.scrabble_sessions[0], { bag: ['E', 'E', 'E'] })
      expect(await processScrabblePass(makeDb(c).supabase, 'G', 'A')).toEqual({})
      expect(c.scrabble_sessions[0].turn_deadline_at ?? null).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('an UNO leave that hands the turn off asks for a timer restart even when the app read the timer as off (enabled after the read)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T12:00:00.000Z') })
    try {
      const t = unoTables()
      t.games[0].timer_seconds = 0
      t.uno_sessions[0].current_turn_index = 0 // A holds the turn and leaves
      const db = makeDb(t)
      const real = db.supabase.rpc
      db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
        // the host enables a 30 second timer after every read the app made, before the leave commits
        if (name === 'leave_uno_seat') t.games[0].timer_seconds = 30
        return real(name, args)
      }
      const rec = recordWrites(db)
      expect(await removeUnoPlayer(db.supabase, 'G', 'A', 'A')).toEqual({ error: null })
      const leave = rec.rpcs.find((c) => c.name === 'leave_uno_seat')!
      expect(leave.args.p_restart_turn_timer).toBe(true)
      expect(t.uno_sessions[0].turn_deadline_at).toBe(new Date('2026-06-01T12:00:30.000Z').toISOString())
      // control: someone ELSE leaving keeps the running deadline (no restart asked)
      const c = unoTables()
      c.games[0].timer_seconds = 30
      c.uno_sessions[0].current_turn_index = 0
      const cdb = makeDb(c)
      const crec = recordWrites(cdb)
      expect(await removeUnoPlayer(cdb.supabase, 'G', 'C', 'C')).toEqual({ error: null })
      expect(crec.rpcs.find((x) => x.name === 'leave_uno_seat')!.args.p_restart_turn_timer).toBeFalsy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('an UNO move asks the database to restart the turn timer; an explicit null deadline or a kept deadline is left alone', async () => {
    const t = unoTables()
    t.games[0].timer_seconds = 30
    Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPass(db.supabase, 'G', 'A')).toEqual({})
    const move = rec.rpcs.find((c) => c.name === 'apply_uno_move')!
    expect(move.args.p_restart_turn_timer).toBe(true)
    expect(move.args.p_session_patch).not.toHaveProperty('turn_deadline_at')
    // an ordinary move's stats writes are never best-effort (a failure rolls the move back so it can be retried)
    expect(move.args.p_best_effort_stats).toBe(false)
    // the UNO call keeps the running deadline: no restart, no deadline in the patch
    const call = unoTables()
    call.uno_sessions[0].uno_pending_player = 'A'
    const callDb = makeDb(call)
    const callRec = recordWrites(callDb)
    expect(await processUnoCall(callDb.supabase, 'G', 'A')).toEqual({})
    const callMove = callRec.rpcs.find((c) => c.name === 'apply_uno_move')!
    expect(callMove.args.p_restart_turn_timer).toBeFalsy()
    // ... and is the ONE move whose stats credit is best-effort
    expect(callMove.args.p_best_effort_stats).toBe(true)
    expect(callMove.args.p_session_patch).not.toHaveProperty('turn_deadline_at')
  })

  it('an exchange that ends the round ranks the NEW rack and writes it with the finish', async () => {
    const t = scrabbleTables()
    // Three seats, stalemate limit reached by this exchange.
    Object.assign(t.scrabble_sessions[0], { bag: Array.from({ length: 10 }, () => 'E'), consecutive_passes: 5 })
    t.scrabble_player_state.forEach((x) => (x.rack = ['E']))
    t.scrabble_player_state.find((x) => x.player_id === 'A')!.rack = ['Q']
    // shuffle() keeps its order for a Math.random just below 1, so the drawn tile is deterministic (the first E).
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999999)
    const db = makeDb(t)
    const rec = recordWrites(db)
    const res = await processScrabbleExchange(db.supabase, 'G', 'A', [0])
    random.mockRestore()
    expect(res).toEqual({})
    // the exchanged rack and its penalised score travel IN the finish call; nothing is written before or after it
    const finishes = rec.rpcs.filter((c) => c.name === 'finish_scrabble_session')
    expect(finishes).toHaveLength(1)
    const stateWrite = (
      finishes[0].args.p_state_writes as { player_id: string; rack?: string[]; score?: number }[]
    ).find((w) => w.player_id === 'A')
    expect(stateWrite).toMatchObject({ rack: ['E'], score: -1 })
    // the NEW bag (nine Es and the returned Q) is part of the same finish and is what is stored
    const nineEsAndQ = [...Array.from({ length: 9 }, () => 'E'), 'Q'].sort()
    expect([...((finishes[0].args.p_session_patch as { bag?: string[] }).bag ?? [])].sort()).toEqual(nineEsAndQ)
    expect([...(t.scrabble_sessions[0].bag as string[])].sort()).toEqual(nineEsAndQ)
    expect(rec.mutations).toEqual([])
    expect(t.scrabble_sessions[0].phase).toBe('finished')
    const a = t.scrabble_player_state.find((x) => x.player_id === 'A')!
    // A holds a freshly drawn tile (not the Q) in the published result, and was penalised for THAT rack only.
    expect(a.rack).not.toEqual(['Q'])
    // Final score = 0 minus the value of the NEW rack (E = 1), not the discarded Q (10).
    expect(a.score).toBe(-1)
    expect(t.games[0].status).toBe('finished')
  })

  it('an exchange that does not end the round writes the rack through the guarded mover write', async () => {
    const t = scrabbleTables()
    Object.assign(t.scrabble_sessions[0], { bag: Array.from({ length: 10 }, () => 'E') })
    t.scrabble_player_state.find((x) => x.player_id === 'A')!.rack = ['Q']
    // shuffle() keeps its order for a Math.random just below 1, so the drawn tile is deterministic (the first E).
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999999)
    const res = await processScrabbleExchange(makeDb(t).supabase, 'G', 'A', [0])
    random.mockRestore()
    expect(res).toEqual({})
    expect(t.scrabble_player_state.find((x) => x.player_id === 'A')!.rack).toEqual(['E'])
    expect(t.scrabble_sessions[0].phase).toBe('playing')
  })

  it('the series award counts the penalty cards a missed-UNO player receives with the finish', async () => {
    const num = (id: string, color: string, value: number) => ({ id, color, kind: 'number', value })
    const t = unoTables()
    Object.assign(t.games[0], { uno_series_scoring: true, uno_series_target: 100000, uno_series_scores: {} })
    Object.assign(t.uno_sessions[0], {
      top_card: num('top', 'red', 3),
      draw_pile: [
        { id: 'w1', color: 'wild', kind: 'wild' },
        { id: 'w2', color: 'wild', kind: 'wild' },
      ],
      discard_pile: [],
      uno_pending_player: 'D',
      uno_called: false,
      last_play_player_id: 'D',
    })
    t.uno_player_hands[0].cards = [num('A1', 'red', 5)]
    t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
    t.uno_player_hands[2].cards = [num('C1', 'blue', 4)]
    t.uno_player_hands[3].cards = [num('D1', 'blue', 6)]
    expect(await processUnoPlay(makeDb(t).supabase, 'G', 'A', 'A1')).toEqual({})
    const dCards = t.uno_player_hands[3].cards as unknown[]
    if (dCards.length === 3) {
      // D drew the two wilds: 6 + 50 + 50 for D, plus 9 and 4
      expect(t.games[0].uno_series_scores).toEqual({ A: 9 + 4 + 6 + 100 })
    } else {
      throw new Error(`the missed-UNO penalty did not apply (D holds ${dCards.length} cards)`)
    }
  })
})

describe('round binding of the Scrabble host finish and expiry', () => {
  const rackless = () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    return t
  }

  it('a host finish authorized against an earlier round never finishes the later round', async () => {
    const t = rackless()
    t.games[0].sessions_played = 2
    expect(
      await finishScrabbleGameEarly(makeDb(t).supabase, 'G', {
        sessionStartedAt: '2020-01-01T00:00:00.000Z',
        sessionsPlayed: 1,
      })
    ).toEqual({
      error: null,
      skipped: true,
    })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
    // the same round still finishes
    expect(
      await finishScrabbleGameEarly(makeDb(t).supabase, 'G', {
        sessionStartedAt: '2020-01-01T00:00:00.000Z',
        sessionsPlayed: 2,
      })
    ).toEqual({ error: null })
    expect(t.scrabble_sessions[0].phase).toBe('finished')
  })

  it('an expiry decided with an older time limit loses to a host extension: the round keeps running', async () => {
    const t = rackless()
    // The caller's snapshot says 60 s (expired); the host extended the game to 120 s before the finish claim.
    Object.assign(t.games[0], { game_duration_seconds: 120 })
    const snapshot = {
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      sessions_played: 1,
      game_duration_seconds: 60,
    }
    expect(await finishExpiredScrabbleGame(makeDb(t).supabase, snapshot as never)).toEqual({ finished: false })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
    // not extended: the same expiry finishes the round
    t.games[0].game_duration_seconds = 60
    expect(await finishExpiredScrabbleGame(makeDb(t).supabase, snapshot as never)).toEqual({ finished: true })
    expect(t.scrabble_sessions[0].phase).toBe('finished')
  })

  it('an expiry for the earlier round, after a replay left the old finished session in place, is not "finished"', async () => {
    const t = rackless()
    // Play Again: the games row is back to waiting with a new round identity; the finished session row is retained.
    t.scrabble_sessions[0].phase = 'finished'
    Object.assign(t.games[0], { status: 'waiting', sessions_played: 2, session_started_at: null })
    const game = {
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      sessions_played: 1,
      game_duration_seconds: 60,
    }
    expect(await finishExpiredScrabbleGame(makeDb(t).supabase, game as never)).toEqual({ finished: false })
    expect(t.games[0].status).toBe('waiting')
  })
})

describe('Uno: optional attribution, committed timer finish, retained seats', () => {
  it('a turn expiry whose delegate ended the round on the game timer is a success, not a skip', async () => {
    const t = unoTables()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    // A holds TWO playable cards: if the delegate skipped its game-timer check it would auto-play one, and the round could not end
    // by A going out (a one-card hand would finish the round by that play and look exactly like a timer finish)
    const handBefore = [
      { id: 'A1', color: 'red', value: '5' },
      { id: 'A2', color: 'red', value: '7' },
    ]
    t.uno_player_hands[0].cards = handBefore.map((c) => ({ ...c }))
    // ONE round start throughout: the game timer (60 s) runs out BETWEEN the expiry handler's check and the delegate's,
    // because the clock advances, not because the round start changes.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T12:00:00.000Z') })
    try {
      Object.assign(t.games[0], { session_started_at: '2026-06-01T11:59:30.000Z', game_duration_seconds: 60 })
      let sessionReads = 0
      const db = makeDb(t, {
        afterSessionRead: (tb) => {
          // read #1 is the expiry handler's own load (its outer expiry check follows it, still in time); read #2 is the
          // DELEGATE's load: the 40 s pass right after it, so the delegate's own check is the one that finishes the round
          if (tb === 'uno_sessions' && ++sessionReads === 2) vi.setSystemTime(new Date('2026-06-01T12:00:40.000Z'))
        },
      })
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({})
      expect(sessionReads).toBeGreaterThanOrEqual(2)
      expect(t.games[0].session_started_at).toBe('2026-06-01T11:59:30.000Z')
      expect(t.uno_sessions[0].phase).toBe('finished')
      // the round ended on the game TIMER: nothing was auto-played (the hand is exactly what it was)
      expect(t.uno_player_hands[0].cards).toEqual(handBefore)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a leave whose claim is lost to a publication retries through the locked lobby function and keeps the seat (Uno)', async () => {
    const t = unoTables()
    const db = makeDb(t)
    const names: string[] = []
    const realRpc = db.supabase.rpc.bind(db.supabase)
    let published = false
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      names.push(name)
      // the first leave call loses its claim while the game is still active; the result is published right after it
      if (name === 'leave_uno_seat' && !published) {
        published = true
        Object.assign(t.uno_sessions[0], { phase: 'finished', updated_at: '2026-01-01T00:00:07.000Z' })
        t.games[0].status = 'finished'
        return Promise.resolve({ data: { status: 'lost' }, error: null })
      }
      return realRpc(name, args)
    }
    expect(await removeUnoPlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(names).toEqual(['leave_uno_seat', 'remove_uno_lobby_seat'])
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.uno_player_hands.map((x) => x.player_id)).toContain('C')
  })

  it('a leave of a seat that is already out of the turn order of a finished round still gets its cleanup (Uno)', async () => {
    const t = unoTables()
    t.uno_sessions[0].phase = 'finished'
    t.uno_sessions[0].turn_order = ['A', 'B', 'D']
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })

  it('a leave whose claim is lost to a publication retries through the locked lobby function and keeps the seat (Scrabble)', async () => {
    const t = scrabbleTables()
    const db = makeDb(t)
    const names: string[] = []
    const realRpc = db.supabase.rpc.bind(db.supabase)
    let published = false
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      names.push(name)
      // the first leave call loses its claim while the game is still active; the result is published right after it
      if (name === 'leave_scrabble_seat' && !published) {
        published = true
        Object.assign(t.scrabble_sessions[0], { phase: 'finished', updated_at: '2026-01-01T00:00:07.000Z' })
        t.games[0].status = 'finished'
        return Promise.resolve({ data: { status: 'lost' }, error: null })
      }
      return realRpc(name, args)
    }
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(names).toEqual(['leave_scrabble_seat', 'remove_scrabble_lobby_seat'])
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.scrabble_player_state.map((x) => x.player_id)).toContain('C')
  })

  it('a leave that read a FINISHED round just before a rematch started leaves the rematch, never reports a retained seat (Scrabble)', async () => {
    const t = scrabbleTables()
    t.scrabble_sessions[0].phase = 'finished'
    t.games[0].status = 'finished'
    const finishedRow = { ...t.scrabble_sessions[0] }
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || raced) return
        raced = true
        // the rematch landed after the lookup: a new playing session that lists the leaver, an active game
        Object.assign(t.scrabble_sessions[0], {
          ...finishedRow,
          phase: 'playing',
          updated_at: '2026-01-01T00:00:09.000Z',
        })
        t.games[0].status = 'active'
      },
    })
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.scrabble_sessions[0].turn_order).toEqual(['A', 'B'])
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })

  it('a leave that read a FINISHED round just before a rematch started leaves the rematch, never reports a retained seat (Uno)', async () => {
    const t = unoTables()
    t.uno_sessions[0].phase = 'finished'
    t.games[0].status = 'finished'
    const finishedRow = { ...t.uno_sessions[0] }
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        Object.assign(t.uno_sessions[0], { ...finishedRow, phase: 'playing', updated_at: '2026-01-01T00:00:09.000Z' })
        t.games[0].status = 'active'
      },
    })
    expect(await removeUnoPlayer(db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'D'])
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })

  it('a finishing leave that another request finished first decides the seat again: a published result keeps it, a reopened lobby drops it (Scrabble)', async () => {
    const mk = (reopened: boolean) => {
      const t = scrabbleTables()
      t.scrabble_sessions[0].turn_order = ['A', 'C']
      t.players = t.players.filter((p) => p.id !== 'B')
      t.scrabble_player_state = t.scrabble_player_state.filter((x) => x.player_id !== 'B')
      let raced = false
      const db = makeDb(t, {
        afterSessionRead: (tb) => {
          if (tb !== 'scrabble_sessions' || raced) return
          raced = true
          // another request finished the round first; the host may even have reopened the lobby since
          Object.assign(t.scrabble_sessions[0], { phase: 'finished', updated_at: '2026-01-01T00:00:07.000Z' })
          t.games[0].status = reopened ? 'waiting' : 'finished'
        },
      })
      return { t, db }
    }
    const published = mk(false)
    expect(await removeScrabblePlayer(published.db.supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(published.t.players.map((p) => p.id)).toContain('C')
    const reopened = mk(true)
    expect(await removeScrabblePlayer(reopened.db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(reopened.t.players.map((p) => p.id)).not.toContain('C')
  })

  it('a finishing leave that another request finished first decides the seat again: a published result keeps it, a reopened lobby drops it (Uno)', async () => {
    const mk = (reopened: boolean) => {
      const t = unoTables()
      t.uno_sessions[0].turn_order = ['A', 'C']
      t.players = t.players.filter((p) => p.id === 'A' || p.id === 'C')
      t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'C')
      let raced = false
      const db = makeDb(t, {
        afterSessionRead: (tb) => {
          if (tb !== 'uno_sessions' || raced) return
          raced = true
          Object.assign(t.uno_sessions[0], { phase: 'finished', updated_at: '2026-01-01T00:00:07.000Z' })
          t.games[0].status = reopened ? 'waiting' : 'finished'
        },
      })
      return { t, db }
    }
    const published = mk(false)
    expect(await removeUnoPlayer(published.db.supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(published.t.players.map((p) => p.id)).toContain('C')
    const reopened = mk(true)
    expect(await removeUnoPlayer(reopened.db.supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(reopened.t.players.map((p) => p.id)).not.toContain('C')
  })
})

describe('a move commits with its hand / state writes (the root of the remaining races)', () => {
  const num = (id: string, color: string, value: number) => ({ id, color, kind: 'number', value })
  const playing = () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], {
      top_card: num('top', 'red', 3),
      draw_pile: [num('d1', 'green', 1), num('d2', 'green', 2)],
    })
    t.uno_player_hands[0].cards = [num('A1', 'red', 6), num('A2', 'blue', 9)]
    t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
    return t
  }

  it('a continuing play is ONE apply_uno_move call carrying the session patch, the mover hand and its stats', async () => {
    const t = playing()
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({})
    // no redundant direct write of the hand after the move
    expect(rec.mutations).toEqual([])
    const moves = rec.rpcs.filter((c) => c.name === 'apply_uno_move')
    expect(moves).toHaveLength(1)
    const writes = moves[0].args.p_hand_writes as { player_id: string; cards?: unknown[]; stats?: object }[]
    const mover = writes.find((w) => w.player_id === 'A')!
    expect(mover.cards).toEqual([num('A2', 'blue', 9)])
    expect(mover.stats).toBeDefined()
    expect(t.uno_sessions[0].current_turn_index).toBe(1)
    expect(t.uno_player_hands[0].cards).toEqual([num('A2', 'blue', 9)])
  })

  it('a continuing play that loses its claim writes no hand (and no stats)', async () => {
    const t = playing()
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ skipped: true })
    expect(t.uno_player_hands[0].cards).toEqual([num('A1', 'red', 6), num('A2', 'blue', 9)])
    expect(t.uno_player_hands[0].stats).toBeUndefined()
  })

  it("the next player finishing right after sees the previous move's hands: the series award counts them", async () => {
    const t = playing()
    Object.assign(t.games[0], { uno_series_scoring: true, uno_series_target: 100000, uno_series_scores: {} })
    t.uno_player_hands[1].cards = [num('B1', 'red', 4)]
    t.uno_player_hands[2].cards = []
    t.uno_player_hands[3].cards = []
    const db = makeDb(t)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({})
    // B (next) goes out on the new version: A's hand was committed WITH that version (only the blue 9 is left).
    // A's play handed the turn to B (nothing is overridden here) and left A's red 6 on top, which B's red 4 matches
    expect(t.uno_sessions[0].current_turn_index).toBe(1)
    expect(await processUnoPlay(db.supabase, 'G', 'B', 'B1')).toEqual({})
    // A's committed hand (blue 9) plus the 1 + 2 missed-UNO penalty cards B's finish hands A: 12 points.
    expect(t.games[0].uno_series_scores).toEqual({ B: 12 })
  })

  const emptyDeck = (penaltyCards: { id: string; color: string; kind: string; value?: number }[]) => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 't', color: 'blue', kind: 'skip' },
      // exactly two cards: B's missed-UNO penalty consumes them
      draw_pile: penaltyCards,
      discard_pile: [],
      uno_pending_player: 'B',
      uno_called: false,
    })
    // Nobody can play the blue skip with the hands below; B (1 point) would win on the ORIGINAL hands, A (5) on the
    // penalised ones when the penalty cards are not playable.
    t.uno_player_hands[0].cards = [num('A1', 'red', 5)]
    t.uno_player_hands[1].cards = [num('B1', 'red', 1)]
    t.uno_player_hands[2].cards = [num('C1', 'red', 9)]
    t.uno_player_hands[3].cards = [num('D1', 'red', 9)]
    return t
  }

  it('the empty-deck finish ranks on the missed-UNO penalised hand and commits it with the finish', async () => {
    // nonmatching number cards: B cannot play them, B (1 + 9 + 9 = 19) falls behind A (5)
    const t = emptyDeck([num('p1', 'red', 9), num('p2', 'red', 9)])
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('A')
    expect((t.uno_player_hands[1].cards as unknown[]).length).toBe(3)
    expect(t.uno_sessions[0].draw_pile).toEqual([])
    // the penalised hand travels INSIDE the finish call (one transaction with the published winner), never as a separate write
    const finish = rec.rpcs.filter((c) => c.name === 'finish_uno_session')
    expect(finish).toHaveLength(1)
    const bHand = (finish[0].args.p_hand_writes as { player_id: string; cards: unknown[] }[]).find(
      (w) => w.player_id === 'B'
    )
    expect(bHand?.cards).toHaveLength(3)
    expect(rec.mutations.filter((m) => m.endsWith(':uno_player_hands'))).toEqual([])
  })

  it('a Wild in the penalty cards is playable: the empty-deck round continues and commits the penalty hand', async () => {
    const t = emptyDeck([
      { id: 'w1', color: 'wild', kind: 'wild' },
      { id: 'w2', color: 'wild', kind: 'wild' },
    ])
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
    expect((t.uno_player_hands[1].cards as unknown[]).length).toBe(3)
    expect(t.uno_sessions[0].draw_pile).toEqual([])
  })

  it('a Team-Up leave whose hand read fails is an error that deletes nothing', async () => {
    const t = unoTables()
    t.games[0].uno_team_mode = true
    const res = await removeUnoPlayer(
      makeDb(t, { failSelect: (tb) => tb === 'uno_player_hands' }).supabase,
      'G',
      'A',
      'A'
    )
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(t.players.map((p) => p.id)).toContain('A')
    expect(t.uno_sessions[0].phase).toBe('playing')
  })
})

describe('Scrabble moves are atomic and expiry reports a lost claim', () => {
  const standard = () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = ['E']))
    Object.assign(t.scrabble_sessions[0], {
      bag: Array.from({ length: 10 }, () => 'E'),
      turn_deadline_at: '2020-01-01T00:00:00.000Z',
    })
    return t
  }
  const raceOnce = (t: Tables) => {
    let raced = false
    return makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || raced) return
        raced = true
        t.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
  }

  it('an expiry whose claim loses (standard clock) is skipped, not a success', async () => {
    const t = standard()
    expect(await processScrabbleExpireTurn(raceOnce(t).supabase, 'G')).toEqual({ skipped: true })
    expect(t.scrabble_sessions[0].current_turn_index).toBe(0)
    expect(await processScrabbleExpireTurn(makeDb(standard()).supabase, 'G')).toEqual({})
  })

  it('an expiry whose claim loses (chess clock) is skipped, not a success', async () => {
    const t = standard()
    t.scrabble_sessions[0].clock_mode = 'chess'
    t.scrabble_sessions[0].turn_started_at = new Date(Date.now() - 500_000).toISOString()
    t.scrabble_player_state.forEach((x) => (x.clock_ms_remaining = 1000))
    expect(await processScrabbleExpireTurn(raceOnce(t).supabase, 'G')).toEqual({ skipped: true })
    expect(t.scrabble_player_state.find((x) => x.player_id === 'A')!.timed_out).toBe(false)
  })

  it('a chess expiry that would end the round (everyone flagged) and loses its claim is skipped, nothing finished', async () => {
    const t = standard()
    t.scrabble_sessions[0].clock_mode = 'chess'
    t.scrabble_sessions[0].turn_started_at = new Date(Date.now() - 500_000).toISOString()
    t.scrabble_player_state.forEach((x) => {
      x.clock_ms_remaining = x.player_id === 'A' ? 1000 : 0
      x.timed_out = x.player_id !== 'A'
    })
    expect(await processScrabbleExpireTurn(raceOnce(t).supabase, 'G')).toEqual({ skipped: true })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
    expect(await processScrabbleExpireTurn(makeDb(t).supabase, 'G')).toEqual({})
    expect(t.scrabble_sessions[0].phase).toBe('finished')
  })

  it('a continuing exchange commits the bag, the rack and the turn together; a lost claim changes none of them', async () => {
    const t = standard()
    t.scrabble_player_state.find((x) => x.player_id === 'A')!.rack = ['Q']
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999999)
    const lost = standard()
    lost.scrabble_player_state.find((x) => x.player_id === 'A')!.rack = ['Q']
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processScrabbleExchange(db.supabase, 'G', 'A', [0])).toEqual({})
    const moves = rec.rpcs.filter((c) => c.name === 'apply_scrabble_move')
    expect(moves).toHaveLength(1)
    // ONE call carries the bag and the next turn (session patch) AND the new rack (state writes)
    const patch = moves[0].args.p_session_patch as { bag?: string[]; current_turn_index?: number }
    // the drawn E LEFT the bag and the Q went in: exactly nine Es and one Q (a duplicated tile would be ten Es + Q)
    expect([...(patch.bag ?? [])].sort()).toEqual([...Array.from({ length: 9 }, () => 'E'), 'Q'].sort())
    expect(patch.current_turn_index).toBe(1)
    const rackWrite = (moves[0].args.p_state_writes as { player_id: string; rack?: string[] }[]).find(
      (w) => w.player_id === 'A'
    )
    expect(rackWrite?.rack).toEqual(['E'])
    expect(rec.mutations).toEqual([])
    expect(t.scrabble_sessions[0].current_turn_index).toBe(1)
    expect(t.scrabble_player_state.find((x) => x.player_id === 'A')!.rack).toEqual(['E'])
    expect([...(t.scrabble_sessions[0].bag as string[])].sort()).toEqual(
      [...Array.from({ length: 9 }, () => 'E'), 'Q'].sort()
    )
    // lost claim: neither the bag nor the rack moved
    const bagBefore = JSON.stringify(lost.scrabble_sessions[0].bag)
    expect(await processScrabbleExchange(raceOnce(lost).supabase, 'G', 'A', [0])).toEqual({ skipped: true })
    random.mockRestore()
    expect(JSON.stringify(lost.scrabble_sessions[0].bag)).toBe(bagBefore)
    expect(lost.scrabble_player_state.find((x) => x.player_id === 'A')!.rack).toEqual(['Q'])
    expect(lost.scrabble_sessions[0].current_turn_index).toBe(0)
  })

  it('a pass whose player-state read fails is an error and publishes nothing; an empty tally never ends the round', async () => {
    const t = standard()
    Object.assign(t.scrabble_sessions[0], { consecutive_passes: 5 })
    const failed = await processScrabblePass(
      makeDb(t, { failSelect: (tb) => tb === 'scrabble_player_state' }).supabase,
      'G',
      'A'
    )
    expect(failed).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    t.scrabble_player_state = []
    const empty = await processScrabblePass(makeDb(t).supabase, 'G', 'A')
    expect(empty.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(t.scrabble_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
    // an OBSOLETE pass (the round was finished and its seats left while the states were read) is skipped, not an error
    const stale = standard()
    Object.assign(stale.scrabble_sessions[0], { consecutive_passes: 5 })
    let reads = 0
    const staleDb = makeDb(stale, {
      afterSessionRead: (tb) => {
        if (tb !== 'scrabble_sessions' || ++reads !== 1) return
        stale.scrabble_sessions[0].phase = 'finished'
        stale.scrabble_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
        stale.scrabble_player_state = []
      },
    })
    expect(await processScrabblePass(staleDb.supabase, 'G', 'A')).toEqual({ skipped: true })
  })
})

describe('a lost Scrabble finish claim is acknowledged only for the SAME round', () => {
  /** The claim is lost to a pass (the version moves after the finalize load); once the finish call has answered `lost`, `after` runs. */
  const lostThen = (t: Tables, after: () => void) => {
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb === 'scrabble_sessions' && ++reads === 1) t.scrabble_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    const real = db.supabase.rpc
    db.supabase.rpc = async (name: string, args: Record<string, unknown>) => {
      const res = await real(name, args)
      if (name === 'finish_scrabble_session') after()
      return res
    }
    return db
  }

  it('the room finishes this round, starts and finishes the NEXT one before the reread: skipped, not success', async () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    const db = lostThen(t, () => {
      t.scrabble_sessions[0].phase = 'finished'
      Object.assign(t.games[0], {
        sessions_played: 2,
        session_started_at: '2026-02-01T00:00:00.000Z',
        status: 'finished',
      })
    })
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null, skipped: true })
  })

  it('the SAME round finished by a competing request is still a success', async () => {
    const t = scrabbleTables()
    t.scrabble_player_state.forEach((x) => (x.rack = []))
    const db = lostThen(t, () => {
      t.scrabble_sessions[0].phase = 'finished'
      t.games[0].status = 'finished'
    })
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null })
  })
})

describe('the turn deadline when a UNO player leaves during play', () => {
  const timed = () => {
    const t = unoTables()
    t.games[0].timer_seconds = 30
    t.uno_sessions[0].turn_deadline_at = '2099-01-01T00:00:00.000Z'
    return t
  }
  it("another seat leaving keeps the current player's deadline and still updates the message", async () => {
    const t = timed()
    t.uno_sessions[0].current_turn_index = 2
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'A', 'A')).toEqual({ error: null })
    expect(t.uno_sessions[0].turn_deadline_at).toBe('2099-01-01T00:00:00.000Z')
    expect(String(t.uno_sessions[0].status_message)).toMatch(/left/)
  })
  it('the seat on turn leaving restarts the timer for the next seat', async () => {
    const t = timed()
    t.uno_sessions[0].current_turn_index = 2
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.uno_sessions[0].turn_deadline_at).not.toBe('2099-01-01T00:00:00.000Z')
    expect(t.uno_sessions[0].turn_deadline_at).toBeTruthy()
  })
})

describe('bookkeeping failures are errors, a held lease is a retry', () => {
  const claimAnswers = (db: ReturnType<typeof makeDb>, lobbyRpc: string, claim: { data: unknown; error: unknown }) => {
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      if (name === lobbyRpc) return Promise.resolve({ data: { status: 'bookkeeping_pending' }, error: null })
      if (name === 'claim_finish_bookkeeping') return Promise.resolve(claim)
      return real(name, args)
    }
  }
  it.each([
    ['uno', 'remove_uno_lobby_seat'],
    ['scrabble', 'remove_scrabble_lobby_seat'],
  ])('%s: a database error while claiming is the generic error and the seat stays', async (kind, lobbyRpc) => {
    const t = kind === 'uno' ? unoTables() : scrabbleTables()
    t.games[0].status = 'waiting'
    Object.assign(kind === 'uno' ? t.uno_sessions[0] : t.scrabble_sessions[0], { phase: 'finished' })
    const db = makeDb(t)
    claimAnswers(db, lobbyRpc, { data: null, error: { message: 'boom' } })
    const res =
      kind === 'uno'
        ? await removeUnoPlayer(db.supabase, 'G', 'C', 'C')
        : await removeScrabblePlayer(db.supabase, 'G', 'C', 'C')
    expect(res).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(t.players.map((p) => p.id)).toContain('C')
  })
})

describe('a game ended otherwise (Admin End) while a leave was pending keeps the seat', () => {
  it('uno: the three-seat live leave and the two-seat finishing leave are retained', async () => {
    const live = unoTables()
    live.games[0].status = 'finished'
    expect(await removeUnoPlayer(makeDb(live).supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(live.players.map((p) => p.id)).toContain('C')
    const two = unoTables()
    two.uno_sessions[0].turn_order = ['A', 'C']
    two.players = two.players.filter((p) => p.id === 'A' || p.id === 'C')
    two.uno_player_hands = two.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'C')
    two.games[0].status = 'finished'
    expect(await removeUnoPlayer(makeDb(two).supabase, 'G', 'C', 'C')).toEqual({ error: null, retained: true })
    expect(two.players.map((p) => p.id)).toContain('C')
  })
})

describe('No Mercy: a forced draw the deck cannot fund at all ends the round', () => {
  const setup = (mode: string) => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_mode: mode })
    Object.assign(t.uno_sessions[0], {
      top_card: { id: 'top', color: 'red', kind: 'number', value: 3 },
      draw_pile: [],
      discard_pile: [],
      draw_penalty: 6,
      draw_penalty_kind: 'draw6',
    })
    t.uno_player_hands[0].cards = [{ id: 'A1', color: 'blue', kind: 'number', value: 9 }]
    t.uno_player_hands[1].cards = [{ id: 'B1', color: 'red', kind: 'draw6' }]
    t.uno_player_hands[2].cards = [{ id: 'C1', color: 'blue', kind: 'number', value: 1 }]
    t.uno_player_hands[3].cards = [{ id: 'D1', color: 'blue', kind: 'number', value: 5 }]
    return t
  }
  it('even though the next player could stack, the unpaid penalty finishes the round by lowest hand', async () => {
    const t = setup('no_mercy')
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].phase).toBe('finished')
  })
})

describe('Team-Up is effective only outside No Mercy when a player leaves', () => {
  it('a No Mercy room that stores uno_team_mode = true takes the ordinary leave: the seat leaves the rotation, no teammate prompt', async () => {
    const t = unoTables()
    Object.assign(t.games[0], { uno_team_mode: true, uno_mode: 'no_mercy' })
    expect(await removeUnoPlayer(makeDb(t).supabase, 'G', 'C', 'C')).toEqual({ error: null })
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'D'])
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.uno_sessions[0].team_decider_id ?? null).toBeNull()
  })
})

describe('a marked Team-Up departure while the finished round still owes its bookkeeping', () => {
  it('the rows are kept, the bookkeeping is run, and a failure of that is an error (not a conflict)', async () => {
    const t = unoTables()
    t.games[0].uno_team_mode = true
    Object.assign(t.uno_sessions[0], { phase: 'playing', left_player_ids: ['A'] })
    // the finished round still owes its bookkeeping: the RPC double itself answers `bookkeeping_pending` and keeps both rows
    t.games[0].finish_bookkeeping = { finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }
    const handsBefore = t.uno_player_hands.length
    const db = makeDb(t)
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      if (name === 'claim_finish_bookkeeping') return Promise.resolve({ data: null, error: { message: 'boom' } })
      return real(name, args)
    }
    expect(await removeUnoPlayer(db.supabase, 'G', 'A', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(t.players.map((p) => p.id)).toContain('A')
    expect(t.uno_player_hands.length).toBe(handsBefore)
  })
})

describe('a finishing leave keeps its room credit (the seat outlives the finish until the bookkeeping that reads it ran)', () => {
  /** A finished-by-leave game that belongs to a room: every seat is linked to a member who starts with no points. */
  const roomed = (t: Tables, gameType: string) => {
    Object.assign(t.games[0], { game_type: gameType })
    t.room_games = [{ id: 'rg', room_id: 'R', game_id: 'G', points_awarded_at: null }]
    t.room_members = t.players.map((p) => ({
      id: `m${String(p.id)}`,
      room_id: 'R',
      display_name: String(p.name),
      room_points: 0,
      games_played: 0,
    }))
    for (const p of t.players) p.room_member_id = `m${String(p.id)}`
    return t
  }
  const credit = (t: Tables, id: string) =>
    (t.room_members ?? [])
      .map((m) => [m.id, m.room_points, m.games_played])
      .find((m) => m[0] === `m${id}`)
      ?.slice(1)
  const unoTwoSeats = () => {
    const t = roomed(unoTables(), 'uno')
    t.uno_sessions[0].turn_order = ['A', 'B']
    return t
  }
  const scrabbleTwoSeats = () => {
    const t = roomed(scrabbleTables(), 'scrabble')
    t.scrabble_sessions[0].turn_order = ['A', 'B']
    return t
  }

  it('uno: the leaver is credited exactly once and the seat goes only after the award', async () => {
    const t = unoTwoSeats()
    const db = makeDb(t)
    const rec = recordWrites(db)
    const seatAtAward: boolean[] = []
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      if (name === 'award_room_game_points_fenced') seatAtAward.push(t.players.some((p) => p.id === 'B'))
      return real(name, args)
    }
    expect(await removeUnoPlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.games[0].status).toBe('finished')
    // the finish call itself deletes no seat, the app never deletes one directly, and the award found the seat
    expect(rec.mutations).toEqual([])
    expect(seatAtAward).toEqual([true])
    expect(credit(t, 'B')).toEqual([15, 1])
    expect(credit(t, 'A')).toEqual([100, 1])
    // ... and the seat (with the marker that carried it) is gone once the bookkeeping completed
    expect(t.players.map((p) => p.id)).not.toContain('B')
    expect(t.games[0].finish_bookkeeping).toBeNull()
    expect(rec.rpcs.map((c) => c.name).filter((n) => n.endsWith('_finish_bookkeeping'))).toEqual([
      'claim_finish_bookkeeping',
      'renew_finish_bookkeeping',
      'renew_finish_bookkeeping',
      'renew_finish_bookkeeping',
      'renew_finish_bookkeeping',
      'renew_finish_bookkeeping',
      'complete_finish_bookkeeping',
    ])
  })

  it('scrabble: the leaver is credited exactly once and the seat goes only after the award', async () => {
    const t = scrabbleTwoSeats()
    const db = makeDb(t)
    const rec = recordWrites(db)
    const seatAtAward: boolean[] = []
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      if (name === 'award_room_game_points_fenced') seatAtAward.push(t.players.some((p) => p.id === 'B'))
      return real(name, args)
    }
    expect(await removeScrabblePlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(t.games[0].status).toBe('finished')
    expect(rec.mutations).toEqual([])
    expect(seatAtAward).toEqual([true])
    expect(credit(t, 'B')).toEqual([25, 1])
    expect(credit(t, 'A')).toEqual([25, 1])
    expect(t.players.map((p) => p.id)).not.toContain('B')
    expect(t.scrabble_player_state.map((x) => x.player_id)).not.toContain('B')
    expect(t.games[0].finish_bookkeeping).toBeNull()
  })

  it('scrabble: a failed bookkeeping keeps the seat and the leave reports it as retained (the route unsubscribes the leaver)', async () => {
    const t = scrabbleTwoSeats()
    const db = makeDb(t)
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) =>
      name === 'award_room_game_points_fenced'
        ? Promise.resolve({ data: null, error: { message: 'boom' } })
        : real(name, args)
    expect(await removeScrabblePlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null, retained: true })
    expect(t.games[0].status).toBe('finished')
    // the seat is kept for the bookkeeping that still reads it: never deleted early
    expect(t.players.map((p) => p.id)).toContain('B')
    expect(t.games[0].finish_bookkeeping).toMatchObject({ leaver: 'B' })
  })

  it('a failed bookkeeping keeps the seat; the retry credits the leaver once and only then deletes it', async () => {
    const t = unoTwoSeats()
    const db = makeDb(t)
    let awards = 0
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      if (name === 'award_room_game_points_fenced' && ++awards === 1)
        return Promise.resolve({ data: null, error: { message: 'boom' } })
      return real(name, args)
    }
    // the leave itself succeeded (the finish landed); the first bookkeeping run failed and stays owed: the seat is reported as retained
    // (the route unsubscribes the leaver from pushes, the seat is deleted later by the bookkeeping that reads it)
    expect(await removeUnoPlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null, retained: true })
    expect(t.players.map((p) => p.id)).toContain('B')
    expect(t.games[0].finish_bookkeeping).toMatchObject({ leaver: 'B', attempts: 1 })
    expect(credit(t, 'B')).toEqual([0, 0])
    // a repeat leave runs the owed bookkeeping first, then decides the seat again
    expect(await removeUnoPlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(awards).toBe(2)
    expect(credit(t, 'B')).toEqual([15, 1])
    expect(t.players.map((p) => p.id)).not.toContain('B')
    expect(t.games[0].finish_bookkeeping).toBeNull()
    // exactly once: a further recovery changes nothing
    expect(await removeUnoPlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(awards).toBe(2)
    expect(credit(t, 'B')).toEqual([15, 1])
  })

  it('a runner whose lease was taken over is fenced: it neither credits nor deletes the seat', async () => {
    const t = unoTwoSeats()
    const db = makeDb(t)
    const real = db.supabase.rpc
    let tookOver = false
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      // another runner takes the lease over right before this runner's award lands
      if (name === 'award_room_game_points_fenced' && !tookOver) {
        tookOver = true
        t.games[0].finish_bookkeeping = {
          ...(t.games[0].finish_bookkeeping as Row),
          owner: 'someone-else',
          lease_until: 'live',
        }
      }
      return real(name, args)
    }
    expect(await removeUnoPlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null, retained: true })
    expect(credit(t, 'B')).toEqual([0, 0])
    expect(t.players.map((p) => p.id)).toContain('B')
    expect(t.games[0].finish_bookkeeping).toMatchObject({ leaver: 'B', owner: 'someone-else' })
  })

  it('a bookkeeping that gives up releases the seat with the marker (nothing reads it any more)', async () => {
    const t = unoTwoSeats()
    const db = makeDb(t)
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) =>
      name === 'award_room_game_points_fenced'
        ? Promise.resolve({ data: null, error: { message: 'boom' } })
        : real(name, args)
    // every run fails: the seat stays while the marker is owed, and goes together with it when the cap (5 attempts) is reached
    // The leave's own bookkeeping run is failure one: the seat AND the marker survive (the retry still reads the seat)
    expect(await removeUnoPlayer(db.supabase, 'G', 'B', 'B')).toEqual({ error: null, retained: true })
    expect(t.players.map((p) => p.id)).toContain('B')
    expect(t.games[0].finish_bookkeeping).toMatchObject({ leaver: 'B', attempts: 1 })
    // failures two to four (one recovery run each, as the sweep does): still owed, the seat stays
    for (let failure = 2; failure <= 4; failure += 1) {
      await recoverFinishBookkeeping(db.supabase, 'G')
      expect(t.players.map((p) => p.id)).toContain('B')
      expect(t.games[0].finish_bookkeeping).toMatchObject({ leaver: 'B', attempts: failure })
    }
    // the fifth gives up: the marker and the seat go together, no earlier and no later
    await recoverFinishBookkeeping(db.supabase, 'G')
    expect(credit(t, 'B')).toEqual([0, 0])
    expect(t.players.map((p) => p.id)).not.toContain('B')
    expect(t.games[0].finish_bookkeeping).toBeNull()
  })
})

describe('the database doubles reject a protected column in a session patch before changing anything', () => {
  it('a live-leave patch that names updated_at is invalid and deletes no row; the normal leave is the success control', async () => {
    const t = unoTables()
    const db = makeDb(t)
    const base = { p_game_id: 'G', p_player_id: 'C', p_expected_updated_at: T0 }
    const bad = await db.supabase.rpc('leave_uno_seat', {
      ...base,
      p_session_patch: { turn_order: ['A', 'B', 'D'], updated_at: '2030-01-01T00:00:00.000Z' },
    })
    expect(bad.data).toEqual({ status: 'invalid', reason: 'patch_column: updated_at' })
    expect(t.players.map((p) => p.id)).toContain('C')
    expect(t.uno_player_hands.map((h) => h.player_id)).toContain('C')
    expect(t.uno_sessions[0].updated_at).toBe(T0)
    // control: the same call without it is the normal leave
    const ok = await db.supabase.rpc('leave_uno_seat', { ...base, p_session_patch: { turn_order: ['A', 'B', 'D'] } })
    expect(ok.data).toEqual({ status: 'left' })
    expect(t.players.map((p) => p.id)).not.toContain('C')
  })
})

describe('a Start is decided on the LOCKED lobby, not on an earlier read (two Starts pass authorization for the same lobby)', () => {
  const OWED = { finished_at: T0, attempts: 0 }
  type Kind = 'uno' | 'scrabble'
  const kinds: { kind: Kind; mk: () => Tables; rows: string; rpc: string; seats: string[] }[] = [
    { kind: 'uno', mk: unoTables, rows: 'uno_player_hands', rpc: 'start_uno_game', seats: ['A', 'B', 'C', 'D'] },
    {
      kind: 'scrabble',
      mk: scrabbleTables,
      rows: 'scrabble_player_state',
      rpc: 'start_scrabble_game',
      seats: ['A', 'B', 'C'],
    },
  ]
  const lobby = (mk: () => Tables, sessionsPlayed = 3) => {
    const t = mk()
    // the lobby both Starts were authorized against: waiting, at round counter 3, nothing owed
    t.games[0].status = 'waiting'
    t.games[0].sessions_played = sessionsPlayed
    return t
  }
  const init = (kind: Kind, db: ReturnType<typeof makeDb>, seats: string[], sessionsPlayed = 3) =>
    kind === 'uno'
      ? initializeUnoGame(db.supabase, 'G', seats, { sessionsPlayed })
      : initializeScrabbleGame(db.supabase, 'G', seats, { sessionsPlayed })
  /** run `rival` against the database right before the Start's own start call reaches it (the pause after authorization) */
  const pauseBeforeStart = (db: ReturnType<typeof makeDb>, rpc: string, rival: () => Promise<void>) => {
    const real = db.supabase.rpc.bind(db.supabase)
    let rivalRan = false
    db.supabase.rpc = async (name: string, args: Record<string, unknown>) => {
      if (name === rpc && !rivalRan) {
        rivalRan = true
        await rival()
      }
      return real(name, args)
    }
    return () => rivalRan
  }

  it.each(kinds)(
    '$kind: a Start overtaken by a Start that dealt AND FINISHED the round replaces nothing and leaves the marker alone',
    async ({ kind, mk, rows, rpc, seats }) => {
      const t = lobby(mk)
      const db = makeDb(t)
      const sessions = kind === 'uno' ? 'uno_sessions' : 'scrabble_sessions'
      const snapshotOf = () => JSON.stringify({ g: t.games, s: t[sessions], r: t[rows] })
      let before = ''
      // the rival is another Start (same lobby) that ran, played the round out and left its bookkeeping owed
      const rivalRan = pauseBeforeStart(db, rpc, async () => {
        expect(await init(kind, makeDb(t), seats)).toEqual({})
        t.games[0].status = 'finished'
        t.games[0].finish_bookkeeping = { ...OWED }
        t[sessions][0].phase = 'finished'
        t[rows][0].score = 90
        t[rows][0].cards = [{ id: 'result' }]
        before = snapshotOf()
      })
      const res = await init(kind, db, seats)
      expect(rivalRan()).toBe(true)
      // the old guard read the (then clear) marker BEFORE the deal and then wrote the deal; now the locked row refuses
      expect(res).toEqual({ error: 'Game already in progress', conflict: true })
      expect(snapshotOf()).toBe(before)
      expect(t.games[0]).toMatchObject({ status: 'finished', finish_bookkeeping: OWED })
      expect(t[rows][0]).toMatchObject({ score: 90 })
    }
  )

  it.each(kinds)(
    '$kind: a Start overtaken by a finish whose marker is owed while the lobby reads waiting is refused with the round intact',
    async ({ kind, mk, rows, rpc, seats }) => {
      const t = lobby(mk)
      const db = makeDb(t)
      const sessions = kind === 'uno' ? 'uno_sessions' : 'scrabble_sessions'
      Object.assign(t[sessions][0], { phase: 'finished', status_message: 'result' })
      t[rows][0].score = 55
      const rivalRan = pauseBeforeStart(db, rpc, async () => {
        // the marker becomes owed after the Start's authorization (a finish racing a reopen), the lobby still reads waiting
        t.games[0].finish_bookkeeping = { ...OWED, owner: 'someone-else', lease_until: 'live' }
      })
      const before = JSON.stringify({ s: t[sessions], r: t[rows] })
      const res = await init(kind, db, seats)
      expect(rivalRan()).toBe(true)
      expect(res).toEqual({ error: BOOKKEEPING_PENDING_ERROR, conflict: true })
      expect(JSON.stringify({ s: t[sessions], r: t[rows] })).toBe(before)
      expect(t.games[0].status).toBe('waiting')
    }
  )

  it.each(kinds)(
    '$kind: a Start for a lobby that was started, finished and reopened since is a retryable conflict',
    async ({ kind, mk, rows, rpc, seats }) => {
      const t = lobby(mk)
      const db = makeDb(t)
      const sessions = kind === 'uno' ? 'uno_sessions' : 'scrabble_sessions'
      Object.assign(t[sessions][0], { phase: 'finished', status_message: 'result' })
      pauseBeforeStart(db, rpc, async () => {
        t.games[0].sessions_played = 4 // another round ran and Play Again reopened the lobby
      })
      const before = JSON.stringify({ s: t[sessions], r: t[rows] })
      expect(await init(kind, db, seats, 3)).toEqual({
        error: 'The game changed — please start again.',
        conflict: true,
      })
      expect(JSON.stringify({ s: t[sessions], r: t[rows] })).toBe(before)
      expect(t.games[0].status).toBe('waiting')
    }
  )

  it.each(kinds)(
    "$kind: a fresh Start is valid once the previous round's bookkeeping has settled",
    async ({ kind, mk, rows, seats }) => {
      const t = lobby(mk)
      t.games[0].finish_bookkeeping = { ...OWED } // owed, no live runner: the start recovers it, then deals
      const sessions = kind === 'uno' ? 'uno_sessions' : 'scrabble_sessions'
      Object.assign(t[sessions][0], { phase: 'finished', status_message: 'result' })
      const db = makeDb(t)
      const res = await init(kind, db, seats)
      expect(res).toEqual({})
      expect(t.games[0]).toMatchObject({ status: 'active', finish_bookkeeping: null })
      expect(t[sessions]).toHaveLength(1)
      expect(t[sessions][0].phase).toBe('playing')
      expect(t[rows]).toHaveLength(seats.length)
    }
  )

  it('uno: a roster that changed while the owed bookkeeping settled is a retryable conflict, never a hand for a removed seat', async () => {
    const t = lobby(unoTables)
    // B finished the previous round by leaving: its seat is carried by the marker and is deleted when the bookkeeping settles
    t.games[0].finish_bookkeeping = { ...OWED, leaver: 'B' }
    const db = makeDb(t)
    const res = await initializeUnoGame(db.supabase, 'G', ['A', 'B', 'C', 'D'], { sessionsPlayed: 3 })
    expect(res).toEqual({ error: 'The player list changed — please start again.', conflict: true })
    expect(t.players.map((p) => p.id)).toEqual(['A', 'C', 'D'])
    expect(t.games[0].status).toBe('waiting')
    // the retry reads the current roster and deals
    expect(await initializeUnoGame(db.supabase, 'G', ['A', 'C', 'D'], { sessionsPlayed: 3 })).toEqual({})
    expect(t.games[0].status).toBe('active')
  })
})

describe('a round that still owes its finish bookkeeping is neither re-dealt nor cleared (Start, tournament round start, Play Again guard)', () => {
  const roomed = (t: Tables, gameType: string) => {
    Object.assign(t.games[0], { game_type: gameType, status: 'finished' })
    t.room_games = [{ id: 'rg', room_id: 'R', game_id: 'G', points_awarded_at: null }]
    t.room_members = t.players.map((p) => ({
      id: `m${String(p.id)}`,
      room_id: 'R',
      display_name: String(p.name),
      room_points: 0,
      games_played: 0,
    }))
    for (const p of t.players) p.room_member_id = `m${String(p.id)}`
    return t
  }
  /** B finished the round by leaving: the seat travels in the marker; a live runner holds the lease unless `held` is false */
  const owed = (t: Tables, held: boolean) => {
    t.games[0].finish_bookkeeping = {
      finished_at: T0,
      attempts: 0,
      leaver: 'B',
      ...(held ? { owner: 'someone-else', lease_until: 'live' } : {}),
    }
    return t
  }
  const snapshot = (t: Tables) => JSON.stringify(t)
  const REFUSED = { error: BOOKKEEPING_PENDING_ERROR, conflict: true }

  it('uno: Start and Play Again are refused (conflict) with nothing touched while a live runner owes the bookkeeping', async () => {
    const t = owed(roomed(unoTables(), 'uno'), true)
    const before = snapshot(t)
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await refuseWhileBookkeepingOwed(db.supabase, 'G')).toEqual(REFUSED)
    expect(rec.mutations).toEqual([])
    expect(snapshot(t)).toBe(before)
    // the START decides the same thing inside its own database function (on the locked row, before it writes anything): a lobby
    // that reads `waiting` while the marker is owed is refused with the round's session and hands untouched
    const lobby = owed(roomed(unoTables(), 'uno'), true)
    lobby.games[0].status = 'waiting'
    const lobbyBefore = snapshot(lobby)
    const lobbyDb = makeDb(lobby)
    const lobbyRec = recordWrites(lobbyDb)
    expect(await initializeUnoGame(lobbyDb.supabase, 'G', ['A', 'B', 'C', 'D'])).toEqual(REFUSED)
    expect(lobbyRec.mutations).toEqual([])
    expect(snapshot(lobby)).toBe(lobbyBefore)
    // a finished (not waiting) game is a different refusal: nothing to deal into
    expect(await initializeUnoGame(db.supabase, 'G', ['A', 'B', 'C', 'D'])).toEqual({
      error: 'Game already in progress',
      conflict: true,
    })
    expect(snapshot(t)).toBe(before)
  })

  it('scrabble: Start and Play Again are refused (conflict) with every score row intact', async () => {
    const t = owed(roomed(scrabbleTables(), 'scrabble'), true)
    const before = snapshot(t)
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await refuseWhileBookkeepingOwed(db.supabase, 'G')).toEqual(REFUSED)
    expect(rec.mutations).toEqual([])
    expect(snapshot(t)).toBe(before)
    // the START (and the tournament round start, which shares it) is refused by its own database function, on the locked row
    const lobby = owed(roomed(scrabbleTables(), 'scrabble'), true)
    lobby.games[0].status = 'waiting'
    const lobbyBefore = snapshot(lobby)
    const lobbyDb = makeDb(lobby)
    const lobbyRec = recordWrites(lobbyDb)
    expect(await initializeScrabbleGame(lobbyDb.supabase, 'G', ['A', 'B'])).toEqual(REFUSED)
    expect(await initializeScrabbleGame(lobbyDb.supabase, 'G', ['A', 'B'], { partialRoster: true })).toEqual(REFUSED)
    expect(lobbyRec.mutations).toEqual([])
    expect(snapshot(lobby)).toBe(lobbyBefore)
  })

  it('a failed recovery stays a refusal: the round is intact and the marker (with the seat) is still owed', async () => {
    const t = owed(roomed(unoTables(), 'uno'), false)
    const db = makeDb(t)
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) =>
      name === 'award_room_game_points_fenced'
        ? Promise.resolve({ data: null, error: { message: 'boom' } })
        : real(name, args)
    expect(await refuseWhileBookkeepingOwed(db.supabase, 'G')).toEqual(REFUSED)
    expect(t.uno_sessions).toHaveLength(1)
    expect(t.uno_player_hands.length).toBeGreaterThan(0)
    expect(t.players.map((p) => p.id)).toContain('B')
    expect(t.games[0].finish_bookkeeping).toMatchObject({ leaver: 'B', attempts: 1 })
  })

  it('a database failure reading the marker is an error, not a conflict', async () => {
    const t = owed(roomed(unoTables(), 'uno'), true)
    const db = makeDb(t, { failSelect: (table) => table === 'games' })
    const res = await refuseWhileBookkeepingOwed(db.supabase, 'G')
    expect(res.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect((res as { conflict?: boolean }).conflict).toBeUndefined()
    expect(t.uno_sessions).toHaveLength(1)
  })

  it('uno: once the owed bookkeeping completed (credit paid once, seat removed) the Play Again guard lets the claim proceed', async () => {
    const t = owed(roomed(unoTables(), 'uno'), false)
    t.uno_sessions[0].turn_order = ['A', 'B']
    const db = makeDb(t)
    expect(await refuseWhileBookkeepingOwed(db.supabase, 'G')).toEqual({})
    expect(t.games[0].finish_bookkeeping).toBeNull()
    expect(t.players.map((p) => p.id)).not.toContain('B')
    expect(t.room_members?.find((m) => m.id === 'mB')).toMatchObject({
      room_points: expect.any(Number),
      games_played: 1,
    })
  })

  it('scrabble: once the owed bookkeeping completed the Play Again guard proceeds and the leaver seat is gone', async () => {
    const t = owed(roomed(scrabbleTables(), 'scrabble'), false)
    t.scrabble_sessions[0].turn_order = ['A', 'B']
    const db = makeDb(t)
    expect(await refuseWhileBookkeepingOwed(db.supabase, 'G')).toEqual({})
    expect(t.games[0].finish_bookkeeping).toBeNull()
    expect(t.players.map((p) => p.id)).not.toContain('B')
  })

  it('a lobby that was reopened to waiting while the leaver seat was owed still gets that seat removed with the marker', async () => {
    const t = owed(roomed(unoTables(), 'uno'), false)
    t.games[0].status = 'waiting'
    const db = makeDb(t)
    expect(await recoverFinishBookkeeping(db.supabase, 'G')).toMatchObject({
      state: expect.stringMatching(/done|none/),
    })
    expect(t.games[0].finish_bookkeeping).toBeNull()
    expect(t.players.map((p) => p.id)).not.toContain('B')
  })

  it('a game with nothing owed is untouched by the guard (no recovery)', async () => {
    const t = roomed(unoTables(), 'uno')
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await refuseWhileBookkeepingOwed(db.supabase, 'G')).toEqual({})
    expect(rec.rpcs).toEqual([])
  })
})

describe('a finished-round departure cleanup is bound to the finish the request observed', () => {
  it('the observed finish time travels to the database function, and a replaced round answers a 409', async () => {
    const calls: Record<string, unknown>[] = []
    const client = {
      rpc: (_name: string, args: Record<string, unknown>) => {
        calls.push(args)
        return Promise.resolve({ data: { status: 'not_published', reason: 'round' }, error: null })
      },
    } as never
    const res = await completePendingFinishedLeave(client, 'uno', 'G', 'B', 'B', T0)
    expect(res).toEqual({ error: 'The game changed — please try again.', status: 409 })
    expect(calls).toEqual([{ p_game_id: 'G', p_player_id: 'B', p_observed_finished_at: T0 }])
  })

  it('a caller that observed no finish time binds nothing (null)', async () => {
    const calls: Record<string, unknown>[] = []
    const client = {
      rpc: (_name: string, args: Record<string, unknown>) => {
        calls.push(args)
        return Promise.resolve({ data: { status: 'none' }, error: null })
      },
    } as never
    expect(await completePendingFinishedLeave(client, 'uno', 'G', 'B', 'B')).toBeNull()
    expect(calls[0]).toMatchObject({ p_observed_finished_at: null })
  })
})

describe('a move that loses to Play Again reopening the lobby is a lost claim, not a server error', () => {
  /** the lobby is reopened (`waiting`) after the move read the round but its session is left in place with the same version */
  const reopens = (t: Tables, table: string) =>
    makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb === table) t.games[0].status = 'waiting'
      },
    })

  it('uno: a pass answers skipped and writes nothing', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' })
    const db = reopens(t, 'uno_sessions')
    const rec = recordWrites(db)
    expect(await processUnoPass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(rec.rpcs.filter((c) => c.name === 'apply_uno_move')).toHaveLength(1)
    expect(t.uno_sessions[0].current_turn_index).toBe(0)
  })

  it('scrabble: a pass answers skipped and writes nothing', async () => {
    const t = scrabbleTables()
    Object.assign(t.scrabble_sessions[0], { bag: ['E', 'E', 'E'] })
    const db = reopens(t, 'scrabble_sessions')
    const turn = t.scrabble_sessions[0].current_turn_index
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(t.scrabble_sessions[0].current_turn_index).toBe(turn)
  })
})
