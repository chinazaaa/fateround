import { afterEach, describe, it, expect, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import {
  processUnoExpireTurn,
  processUnoPlay,
  processUnoPlayMulti,
  processUnoJumpIn,
  processUnoDraw,
  processUnoChoose,
  processUnoColorRoulette,
  processUnoChallenge,
  processUnoPass,
  processUnoCall,
  processUnoSwap,
  processUnoTeamLeaveDecision,
  finishExpiredUnoGame,
} from './uno'
import { DB_UPDATING_MESSAGE, INTERNAL_ERROR_MESSAGE } from './api-errors'

/**
 * Every way a Uno round ends is ONE finish_uno_session call. These tests run the real functions against a tiny stateful in-memory
 * Supabase stand-in whose `.eq('updated_at', ...)` filter really gates updates and whose finish function mirrors the contract of the
 * real one (tested against the migrated schema in supabase/tests/finish-uno-session.sql): already finished -> only the games flip;
 * stale version -> lost; another round -> lost (round); otherwise the whole payload at once.
 */

type Row = Record<string, unknown>
type Tables = Record<string, Row[]>

/** The next turn's deadline, stamped by the database at the moment a move publishes (`p_restart_turn_timer`). */
function stampTurnClock(tables: Tables, gameId: string, sess: Row, args: Record<string, unknown>) {
  const game = tables.games.find((g) => g.id === gameId)
  const timer = Number(game?.timer_seconds ?? 0)
  if (args.p_restart_turn_timer === true)
    sess.turn_deadline_at = timer > 0 ? new Date(Date.now() + timer * 1000).toISOString() : null
}

/**
 * The lease functions of the owed post-finish bookkeeping (claim / renew / release / complete / fail_finish_bookkeeping), as the
 * database applies them to `games.finish_bookkeeping`: every call is decided against the LOCKED marker, a call from any other lease
 * owner is `not_owner`.
 */
function bookkeepingRpc(tables: Tables, name: string, args: Record<string, unknown>): unknown {
  const game = tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())
  const marker = (game?.finish_bookkeeping ?? null) as Row | null
  if (!game || !marker) return name === 'claim_finish_bookkeeping' ? { status: 'none' } : 'none'
  if (name === 'claim_finish_bookkeeping') {
    if (marker.owner !== undefined && marker.lease_until === 'live') return { status: 'held' }
    game.finish_bookkeeping = { ...marker, owner: args.p_owner, lease_until: 'live' }
    return { status: 'claimed', finished_at: marker.finished_at, attempts: marker.attempts ?? 0 }
  }
  if (marker.owner !== args.p_owner) return 'not_owner'
  if (name === 'renew_finish_bookkeeping') return 'renewed'
  if (name === 'release_finish_bookkeeping') {
    const { owner: _o, lease_until: _l, ...rest } = marker
    void _o
    void _l
    game.finish_bookkeeping = rest
    return 'released'
  }
  if (name === 'complete_finish_bookkeeping') {
    game.finish_bookkeeping = null
    return 'completed'
  }
  const attempts = Number(marker.attempts ?? 0) + 1
  if (attempts >= Number(args.p_max_attempts)) {
    game.finish_bookkeeping = null
    return 'gave_up'
  }
  const { owner: _o, lease_until: _l, ...rest } = marker
  void _o
  void _l
  game.finish_bookkeeping = { ...rest, attempts }
  return 'retry'
}

/** The columns a session patch may never name (the database function answers `invalid` BEFORE writing anything). */
const PROTECTED_PATCH_COLUMNS = ['id', 'game_id', 'created_at', 'updated_at', 'phase']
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
  if (name === 'award_room_game_points_fenced' || name === 'upsert_round_facts_fenced') {
    // the lease-fenced writers: decided against the LOCKED marker (a call from another lease owner writes nothing)
    const game = tables.games.find((g) => g.id === String(args.p_game_id).toUpperCase())
    const marker = (game?.finish_bookkeeping ?? null) as Row | null
    if (!marker || marker.owner !== args.p_owner) return 'not_owner'
    return name === 'upsert_round_facts_fenced' ? 'written' : 'no_room_game'
  }
  if (name === 'apply_uno_move') {
    // The non-finishing move: the session claim and the move's hand / stats / spectator writes in one step.
    const moveId = String(args.p_game_id).toUpperCase()
    const sess = tables.uno_sessions.find((r) => r.game_id === moveId)
    if (!sess) return { status: 'invalid', reason: 'session_missing' }
    if (sess.phase === 'finished' || sess.updated_at !== args.p_expected_updated_at) return { status: 'lost' }
    // a move applies only to an ACTIVE game (a game ended otherwise by Admin End answers `lost`, a waiting one is invalid)
    const moveGame = tables.games.find((g) => g.id === moveId)
    if (moveGame?.status === 'waiting') return { status: 'invalid', reason: 'game_waiting' }
    if (moveGame && moveGame.status !== 'active') return { status: 'lost' }
    // a move may change the phase (a Wild opens the colour choice) but never finishes the round: that is finish_uno_session's
    const moveBad = Object.keys((args.p_session_patch as Row | null) ?? {}).find((k) =>
      ['id', 'game_id', 'created_at', 'updated_at'].includes(k)
    )
    if (moveBad) return { status: 'invalid', reason: `patch_column: ${moveBad}` }
    if ((args.p_session_patch as Row).phase === 'finished') return { status: 'invalid', reason: 'phase_finished' }
    // apply_uno_move's next-seat rule, judged on the RESULTING state: unless the move touches neither the turn, the phase nor the
    // cards of the seat on turn (a stats-only UNO call), the seat on turn must still hold cards after the hand writes.
    const patch = args.p_session_patch as Row
    const writes = args.p_hand_writes as Row[]
    // a move never writes departure markers (a departure writes them, never a move): a changed list is rejected like the SQL;
    // an omitted or unchanged one is a normal move
    if (
      'left_player_ids' in patch &&
      JSON.stringify(patch.left_player_ids ?? null) !== JSON.stringify(sess.left_player_ids ?? null)
    )
      return { status: 'invalid', reason: 'departures_changed' }
    // a move never changes the rotation either (only the turn index moves within it): a supplied, different turn_order is
    // `rotation_changed`, an omitted or unchanged one is a normal move (the SQL compares the resulting row with the locked one)
    if ('turn_order' in patch && JSON.stringify(patch.turn_order ?? null) !== JSON.stringify(sess.turn_order ?? null))
      return { status: 'invalid', reason: 'rotation_changed' }
    // the RPC rejects two writes to one hand BEFORE any write lands
    if (new Set(writes.map((w) => w.player_id)).size !== writes.length)
      return { status: 'invalid', reason: 'hand_write_duplicate' }
    const order = ((patch.turn_order ?? sess.turn_order) as string[]) ?? []
    const nextSeat = order[Number(patch.current_turn_index ?? sess.current_turn_index)]
    const seatWrite = writes.find((w) => w.player_id === nextSeat && 'cards' in w)
    const touchesTurn =
      (patch.current_turn_index !== undefined && patch.current_turn_index !== sess.current_turn_index) ||
      (patch.phase !== undefined && patch.phase !== sess.phase) ||
      !!seatWrite
    if (touchesTurn) {
      const stored = tables.uno_player_hands.find((r) => r.game_id === sess.game_id && r.player_id === nextSeat)
      const cards = (seatWrite ? seatWrite.cards : stored?.cards) as unknown[] | undefined
      if (!cards || cards.length === 0) return { status: 'invalid', reason: 'turn_seat_without_hand' }
    }
    // a REQUIRED stats-only credit (a Wild colour choice) needs its hand row: a gone row is a lost claim, nothing written (the SQL
    // locks it before the move applies); an unmarked stats-only credit still matches zero rows quietly
    if (
      writes.some(
        (w) =>
          !('cards' in w) &&
          w.required === true &&
          !tables.uno_player_hands.some((r) => r.game_id === sess.game_id && r.player_id === w.player_id)
      )
    )
      return { status: 'lost', reason: 'stats_row' }
    // the resulting turn seat must not be a DEPARTED seat (left_player_ids) nor one this move makes a spectator, judged like the SQL
    // when the move changes the turn or the phase (a stats-only call that keeps both is exempt); checked before any mutation
    const changesTurnOrPhase =
      (patch.current_turn_index !== undefined && patch.current_turn_index !== sess.current_turn_index) ||
      (patch.phase !== undefined && patch.phase !== sess.phase)
    if (changesTurnOrPhase && ((sess.left_player_ids ?? []) as string[]).includes(nextSeat))
      return { status: 'invalid', reason: 'turn_seat_departed' }
    // ... nor a seat the RESULTING elimination list knocked out, judged when the turn, the phase or that list changes (a stats-only
    // call that changes none of them is exempt), like the SQL
    const resultingEliminated = ((patch.eliminated_player_ids ?? sess.eliminated_player_ids ?? []) as string[]) ?? []
    if (
      (changesTurnOrPhase ||
        JSON.stringify(resultingEliminated) !== JSON.stringify((sess.eliminated_player_ids ?? []) as string[])) &&
      resultingEliminated.includes(nextSeat)
    )
      return { status: 'invalid', reason: 'turn_seat_eliminated' }
    // a CARDS write never lands on a departed seat or a missing hand row (a stats-only write is exempt), like the SQL
    for (const w of writes) {
      if (!('cards' in w)) continue
      if (((sess.left_player_ids ?? []) as string[]).includes(String(w.player_id)))
        return { status: 'invalid', reason: 'hand_write_departed' }
      if (!tables.uno_player_hands.some((r) => r.game_id === sess.game_id && r.player_id === w.player_id))
        return { status: 'invalid', reason: 'hand_write_missing' }
    }
    // the spectator check is unconditional (a kept turn included), like the SQL; a stats-only call sends no spectator ids
    if (((args.p_spectator_ids ?? []) as string[]).includes(nextSeat))
      return { status: 'invalid', reason: 'turn_seat_spectator' }
    // every spectator target is a player of THIS game, judged before anything is written (like the SQL: `invalid/spectators`)
    for (const id of (args.p_spectator_ids ?? []) as string[]) {
      if (!tables.players.some((p) => p.id === id && p.game_id === sess.game_id))
        return { status: 'invalid', reason: 'spectators' }
    }
    Object.assign(sess, patch)
    stampTurnClock(tables, moveId, sess, args)
    sess.updated_at = `${String(args.p_expected_updated_at)}+move`
    for (const w of args.p_hand_writes as Row[]) {
      const row = tables.uno_player_hands.find((r) => r.game_id === sess.game_id && r.player_id === w.player_id)
      if (row) Object.assign(row, { ...w, player_id: row.player_id })
    }
    for (const id of (args.p_spectator_ids as string[] | null | undefined) ?? []) {
      const player = tables.players.find((p) => p.id === id)
      if (player) player.spectator = true
    }
    return { status: 'applied' }
  }
  // Only the two move / finish functions are emulated below: an unknown RPC name must never pass as a finish.
  if (name !== 'finish_uno_session') return { status: 'invalid', reason: `unknown rpc ${name}`, games_flipped: false }
  const gameId = String(args.p_game_id).toUpperCase()
  const game = tables.games.find((g) => g.id === gameId)
  const session = tables.uno_sessions.find((r) => r.game_id === gameId)
  // like the SQL: a missing GAME and a missing SESSION (Play Again cleared it) are distinct answers; the app maps the latter to a lost claim
  if (!game) return { status: 'invalid', reason: 'game_missing', games_flipped: false }
  if (!session) return { status: 'invalid', reason: 'session_missing', games_flipped: false }
  // the flip stores the finish instant on the game AND in the bookkeeping marker, and reports it (as the function does), so the
  // app's identity reread runs against a real `finished_at` instead of skipping on a missing one
  const FINISHED_AT = '2026-01-01T00:00:00.000Z'
  const flip = (): boolean => {
    if (game.status !== 'active') return false
    game.status = 'finished'
    game.finished_at = FINISHED_AT
    game.finish_bookkeeping = { finished_at: FINISHED_AT, attempts: 0 }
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
  {
    // The function rejects a payload that names a player twice (nothing is written).
    const ids = (args.p_hand_writes as { player_id: string }[]).map((w) => w.player_id)
    if (new Set(ids).size !== ids.length)
      return { status: 'invalid', reason: 'hand_write_duplicate', games_flipped: false }
  }
  if (session.phase === 'finished') {
    // Only an ACTIVE game is flipped; nothing is rewritten.
    const completed = flip()
    return { status: 'already_finished', games_flipped: completed, ...(completed ? { finished_at: FINISHED_AT } : {}) }
  }
  if (session.updated_at !== args.p_expected_updated_at) return { status: 'lost', games_flipped: false }
  // a `waiting` game has no live round: nothing is published for it
  if (game.status === 'waiting') return { status: 'invalid', reason: 'game_waiting', games_flipped: false }
  // a game that is no longer active has published its result: only the bare finalization of the session lands
  if (
    game.status !== 'active' &&
    (Object.keys((args.p_session_patch as Row) ?? {}).length > 0 || (args.p_hand_writes as unknown[]).length > 0)
  )
    return { status: 'lost', reason: 'game_ended', games_flipped: false }
  const bad = protectedPatchColumn(args.p_session_patch)
  if (bad) return { status: 'invalid', reason: `patch_column: ${bad}`, games_flipped: false }
  // every CARDS write target must exist for THIS game (the function rejects the whole call before changing anything); a stats-only
  // credit whose hand a concurrent leave deleted updates zero rows and does not block the finish
  for (const w of args.p_hand_writes as Row[]) {
    if (!('cards' in w)) continue
    if (!tables.uno_player_hands.some((r) => r.game_id === gameId && r.player_id === w.player_id))
      return { status: 'invalid', reason: 'hand_write', games_flipped: false }
  }
  // like the function: only an award that WILL be applied (scoring on, no series winner yet) needs the recipient's hand row. A recipient
  // of this round that lost it is a stale ranking (`lost/award_recipient`); anyone else is a malformed payload (`invalid/series`)
  const awardTo = (args.p_series as { winner_id?: string } | null | undefined)?.winner_id
  if (
    awardTo &&
    game.uno_series_scoring === true &&
    !game.uno_series_winner_id &&
    !tables.uno_player_hands.some((r) => r.game_id === gameId && r.player_id === awardTo)
  ) {
    const inRound =
      tables.players.some((p) => p.id === awardTo && p.game_id === gameId) ||
      ((session.turn_order ?? []) as string[]).includes(awardTo) ||
      ((session.finish_order ?? []) as string[]).includes(awardTo)
    return inRound
      ? { status: 'lost', reason: 'award_recipient', games_flipped: false }
      : { status: 'invalid', reason: 'series', games_flipped: false }
  }
  // every spectator target is a player of THIS game, judged before anything is written (the function: `invalid/spectators`); the
  // repair branch above checks no membership and writes no flags
  {
    const sids = (args.p_spectator_ids as string[] | null | undefined) ?? []
    if (
      new Set(sids).size !== sids.length ||
      sids.some((sid) => !tables.players.some((p) => p.id === sid && p.game_id === gameId))
    )
      return { status: 'invalid', reason: 'spectators', games_flipped: false }
  }
  Object.assign(session, args.p_session_patch as Row, { phase: 'finished', turn_deadline_at: null })
  session.updated_at = `${String(args.p_expected_updated_at)}+finished`
  for (const w of args.p_hand_writes as Row[]) {
    const row = tables.uno_player_hands.find((r) => r.game_id === gameId && r.player_id === w.player_id)
    if (row) Object.assign(row, { ...w, player_id: row.player_id })
  }
  const series = args.p_series as { winner_id: string; points: number } | null | undefined
  if (series && game.uno_series_scoring === true && !game.uno_series_winner_id) {
    const totals = { ...((game.uno_series_scores as Record<string, number> | undefined) ?? {}) }
    totals[series.winner_id] = (totals[series.winner_id] ?? 0) + series.points
    game.uno_series_scores = totals
  }
  for (const id of (args.p_spectator_ids as string[] | null | undefined) ?? []) {
    const player = tables.players.find((p) => p.id === id && p.game_id === gameId)
    if (player) player.spectator = true
  }
  const flipped = flip()
  return { status: 'finished', games_flipped: flipped, ...(flipped ? { finished_at: FINISHED_AT } : {}) }
}

function makeDb(
  tables: Tables,
  hooks: {
    afterSessionRead?: (table: string) => void
    failUpdates?: (table: string) => boolean
    failSelect?: (table: string) => boolean
    /** fails only the single-row (`maybeSingle`) reads of a table, the bulk reads still answer */
    failSingle?: (table: string) => boolean
    failDeletes?: (table: string) => boolean
    failRpc?: (name: string) => boolean
    /** the database is behind the app: the function is not installed (PostgREST `PGRST202`) */
    missingRpc?: boolean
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
      if (hooks.failSelect?.(table) || (single && hooks.failSingle?.(table)))
        return { data: null, error: { message: 'boom' } }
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
          hooks.missingRpc
            ? { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } }
            : hooks.failRpc?.(name)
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
  vi.useRealTimers()
})

function recordWrites(db: ReturnType<typeof makeDb>) {
  const rpcs: { name: string; args: Record<string, unknown> }[] = []
  const mutations: string[] = []
  // direct writes and RPC calls in ONE ordered list (`update:table` / `rpc:name`), for assertions about what happens before
  // and after a finish
  const trace: string[] = []
  const realRpc = db.supabase.rpc.bind(db.supabase)
  db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
    rpcs.push({ name, args })
    trace.push(`rpc:${name}`)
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
            trace.push(`${String(key)}:${table}`)
            return (target as Record<string | symbol, (...a: unknown[]) => unknown>)[key](...args)
          }
        return Reflect.get(target, key, receiver)
      },
    })
  }
  return { rpcs, mutations, trace }
}

const num = (id: string, color: string, value: number) => ({ id, color, kind: 'number', value })
/** Four seats mid-round; scoring on, so the series award of a finish is visible. A 1 / B 9 / C 4 / D 6 points in hand. */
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
/** A competing write bumps the session version right after the action's first session read (its claim will lose). */
const lostClaim = (t: Tables) => {
  let raced = false
  return makeDb(t, {
    afterSessionRead: (table) => {
      if (table !== 'uno_sessions' || raced) return
      raced = true
      t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
    },
  })
}
const finishCalls = (rec: ReturnType<typeof recordWrites>) => rec.rpcs.filter((c) => c.name === 'finish_uno_session')

describe('every Uno finish site is one finish_uno_session call', () => {
  it('a play that empties the last card finishes the round atomically', async () => {
    const t = going()
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({})
    // ONE finish call carries A's emptied hand AND its folded stats; nothing is written before or after it
    const calls = finishCalls(rec)
    expect(calls).toHaveLength(1)
    const handWrites = calls[0].args.p_hand_writes as { player_id: string; cards?: unknown[]; stats?: unknown }[]
    expect(handWrites.find((w) => w.player_id === 'A')?.cards).toEqual([])
    expect(handWrites.find((w) => w.player_id === 'A')?.stats).toMatchObject({
      uno_turns_taken: 1,
      uno_peak_hand_size: 1,
    })
    expect(calls[0].args.p_spectator_ids).toEqual(['A'])
    expect(calls[0].args.p_expected_updated_at).toBe(T0)
    // the patch never names the phase, the version or the deadline: the function owns them
    // each RPC-owned key is rejected on its own: one leaked field must fail, not only all three together
    for (const key of ['phase', 'updated_at', 'turn_deadline_at'])
      expect(Object.keys(calls[0].args.p_session_patch as Row)).not.toContain(key)
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('A')
    expect(t.uno_player_hands[0].cards).toEqual([])
    expect(t.players.find((p) => p.id === 'A')!.spectator).toBe(true)
    expect(t.games[0].status).toBe('finished')
    // 9 + 4 + 6 left in the other hands
    expect(t.games[0].uno_series_scores).toEqual({ A: 19 })
    // a finish removes nobody
    expect(t.players.map((p) => p.id)).toEqual(['A', 'B', 'C', 'D'])
    expect(t.uno_player_hands).toHaveLength(4)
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

  it('a play that loses the finish claim changes nothing', async () => {
    const t = going()
    const before = JSON.stringify({ players: t.players, hands: t.uno_player_hands, games: t.games })
    const topBefore = JSON.stringify(t.uno_sessions[0].top_card)
    expect(await processUnoPlay(lostClaim(t).supabase, 'G', 'A', 'A1')).toEqual({ skipped: true })
    expect(t.uno_player_hands[0].cards).toEqual([num('A1', 'red', 5)])
    // every entity the rejected finish would have written is untouched (players incl. spectator flags, hands, games)
    expect(JSON.stringify({ players: t.players, hands: t.uno_player_hands, games: t.games })).toBe(before)
    expect(JSON.stringify(t.uno_sessions[0].top_card)).toBe(topBefore)
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it('a multi-play that empties the hand finishes the round atomically', async () => {
    const t = going({ uno_multi_play_mode: 'same_color' })
    t.uno_player_hands[0].cards = [num('A1', 'red', 5), num('A2', 'red', 7)]
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlayMulti(db.supabase, 'G', 'A', ['A1', 'A2'])).toEqual({})
    const calls = finishCalls(rec)
    expect(calls).toHaveLength(1)
    expect(
      (calls[0].args.p_hand_writes as { player_id: string; cards?: unknown[] }[]).find((w) => w.player_id === 'A')
        ?.cards
    ).toEqual([])
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.games[0].status).toBe('finished')
    expect(t.games[0].uno_series_scores).toEqual({ A: 19 })
  })

  it('a teammate forfeit finishes the round atomically and removes nobody', async () => {
    const t = going({ uno_team_mode: true })
    Object.assign(t.uno_sessions[0], { phase: 'team_leave_decision', team_decider_id: 'C', left_player_ids: ['A'] })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoTeamLeaveDecision(db.supabase, 'G', 'C', 'forfeit')).toEqual({})
    expect(finishCalls(rec)).toHaveLength(1)
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].team_decider_id).toBeNull()
    expect(t.uno_sessions[0].winner_player_id).toBe('B')
    // the forfeit patch never touches the departure markers
    expect(Object.keys(finishCalls(rec)[0].args.p_session_patch as Row)).not.toContain('left_player_ids')
    expect(t.games[0].status).toBe('finished')
    expect(t.players).toHaveLength(4)
  })

  it('a forfeit that loses its claim is skipped, a database error is an error, and neither finishes the game', async () => {
    const mk = () => {
      const t = going({ uno_team_mode: true })
      Object.assign(t.uno_sessions[0], { phase: 'team_leave_decision', team_decider_id: 'C', left_player_ids: ['A'] })
      return t
    }
    const lost = mk()
    expect(await processUnoTeamLeaveDecision(lostClaim(lost).supabase, 'G', 'C', 'forfeit')).toEqual({ skipped: true })
    expect(lost.uno_sessions[0].phase).toBe('team_leave_decision')
    expect(lost.games[0].status).toBe('active')
    const failed = mk()
    const db = makeDb(failed, { failRpc: (n) => n === 'finish_uno_session' })
    expect(await processUnoTeamLeaveDecision(db.supabase, 'G', 'C', 'forfeit')).toEqual({
      error: INTERNAL_ERROR_MESSAGE,
    })
    expect(failed.games[0].status).toBe('active')
  })

  it('nobody can play: the round ends by lowest hand in one call', async () => {
    const t = going()
    t.uno_player_hands[0].cards = [num('A1', 'blue', 5)] // nothing in anybody's hand matches the red 3
    Object.assign(t.uno_sessions[0], {
      draw_pile: [],
      discard_pile: [],
    })
    const db = makeDb(t)
    const rec = recordWrites(db)
    // A (the mover) cannot draw: the pile and the discard are empty, nobody holds a playable card
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    const calls = finishCalls(rec)
    expect(calls).toHaveLength(1)
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(String(t.uno_sessions[0].status_message)).toContain('Nobody can play')
    expect(t.uno_sessions[0].winner_player_id).toBe('C')
    expect(t.games[0].status).toBe('finished')
  })

  it('nobody can play, with a missed-UNO penalty drawn from the last cards: the penalised hand is ranked AND written with the piles', async () => {
    const t = going()
    t.uno_player_hands[0].cards = [num('A1', 'blue', 5)]
    Object.assign(t.uno_sessions[0], {
      draw_pile: [num('p1', 'blue', 1), num('p2', 'blue', 2)],
      discard_pile: [],
      uno_pending_player: 'C',
      uno_called: false,
    })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    const calls = finishCalls(rec)
    expect(calls).toHaveLength(1)
    expect(rec.mutations).toEqual([])
    // C drew the two penalty cards: its hand is written by the finish, together with the now empty pile
    expect(calls[0].args.p_session_patch).toMatchObject({ draw_pile: [] })
    expect((t.uno_player_hands[2].cards as unknown[]).length).toBe(3)
    expect(t.uno_sessions[0].phase).toBe('finished')
    // ranked on the penalised hands: A (5 points) now beats C (4 + 1 + 2)
    expect(t.uno_sessions[0].winner_player_id).toBe('A')
  })

  describe('No Mercy: a deck that runs dry', () => {
    const noMercy = (): Tables => {
      const t = going({ uno_mode: 'no_mercy' })
      return t
    }
    const midPenalty = () => {
      const t = noMercy()
      Object.assign(t.uno_sessions[0], {
        draw_pile: [{ id: 'w1', color: 'wild', kind: 'wild' }],
        discard_pile: [],
        draw_penalty: 6,
        draw_penalty_kind: 'draw2',
        draw_stack_chain: 0,
      })
      return t
    }

    it('mid-penalty: the drawn hand, the final piles and the finish are ONE call; a lost claim writes nothing', async () => {
      const lost = midPenalty()
      const before = JSON.stringify({ hands: lost.uno_player_hands, pile: lost.uno_sessions[0].draw_pile })
      expect(await processUnoDraw(lostClaim(lost).supabase, 'G', 'A')).toEqual({ skipped: true })
      expect(lost.uno_sessions[0].phase).toBe('playing')
      expect(JSON.stringify({ hands: lost.uno_player_hands, pile: lost.uno_sessions[0].draw_pile })).toBe(before)

      const won = midPenalty()
      const db = makeDb(won)
      const rec = recordWrites(db)
      expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
      expect(finishCalls(rec)).toHaveLength(1)
      expect(rec.mutations).toEqual([])
      expect(won.uno_sessions[0].phase).toBe('finished')
      // the Wild reached A's hand exactly once, and the stored pile no longer holds it
      const aCards = won.uno_player_hands[0].cards as { id: string }[]
      expect(aCards.filter((c) => c.id === 'w1')).toHaveLength(1)
      expect(won.uno_sessions[0].draw_pile).toEqual([])
    })

    it('mid-penalty: a database error on the finish writes nothing either', async () => {
      const t = midPenalty()
      // every table the finish could write: the session (pending penalty, phase, piles), the game status, the hands, the players
      const snapshot = () =>
        JSON.stringify({
          uno_sessions: t.uno_sessions,
          games: t.games,
          uno_player_hands: t.uno_player_hands,
          players: t.players,
        })
      const before = snapshot()
      const db = makeDb(t, { failRpc: (n) => n === 'finish_uno_session' })
      expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
      expect(snapshot()).toBe(before)
      expect(t.uno_sessions[0].draw_penalty).toBe(6)
      expect(t.games[0].status).toBe('active')
    })

    it('a Colour Roulette with nothing left to reveal ends the round in one call (lost -> skipped)', async () => {
      const mk = () => {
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
      const lost = mk()
      expect(await processUnoDraw(lostClaim(lost).supabase, 'G', 'A')).toEqual({ skipped: true })
      expect(lost.uno_sessions[0].phase).toBe('color_roulette')
      const won = mk()
      const db = makeDb(won)
      const rec = recordWrites(db)
      expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
      expect(finishCalls(rec)).toHaveLength(1)
      expect(rec.mutations).toEqual([])
      expect(won.uno_sessions[0].phase).toBe('finished')
    })
  })

  describe('a Mercy knockout that ends the round', () => {
    // Two seats: A holds 24 cards and draws the 2-card penalty onto 26 -> knocked out; B is the last standing.
    const duel = (extra: Record<string, unknown> = {}) => {
      const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing', ...extra })
      Object.assign(t.uno_sessions[0], {
        turn_order: ['A', 'B'],
        draw_pile: [num('p1', 'blue', 1), num('p2', 'blue', 2), num('p3', 'blue', 3)],
        discard_pile: [],
        draw_penalty: 2,
        draw_penalty_kind: 'draw2',
        draw_stack_chain: 0,
        last_play_player_id: 'B',
      })
      t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
      t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
      t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => num(`a${i}`, 'blue', 1))
      t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
      return t
    }

    it('a penalty setter who has already left the turn order (hand row still there) takes no knockout credit, so the finish payload stays valid', async () => {
      const t = duel()
      // B set the penalty, then left: out of the turn order and marked left, its hand row not yet deleted; C stays seated
      t.players = names.filter((p) => ['A', 'B', 'C'].includes(p.id)).map((p) => ({ ...p }))
      t.uno_player_hands = going().uno_player_hands.filter((h) => ['A', 'B', 'C'].includes(h.player_id as string))
      t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => num(`a${i}`, 'blue', 1))
      Object.assign(t.uno_sessions[0], { turn_order: ['A', 'C'], left_player_ids: ['B'], last_play_player_id: 'B' })
      const db = makeDb(t)
      const rec = recordWrites(db)
      expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
      const calls = finishCalls(rec)
      expect(calls).toHaveLength(1)
      const writes = calls[0].args.p_hand_writes as { player_id: string }[]
      expect(writes.map((w) => w.player_id)).not.toContain('B')
    })

    it('the draw, the knockout, the zeroed hand, the credit, the spectator flag, the series award and the games flip are ONE finish call', async () => {
      const t = duel()
      const db = makeDb(t)
      const rec = recordWrites(db)
      expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
      const calls = finishCalls(rec)
      expect(calls).toHaveLength(1)
      const args = calls[0].args
      expect(args.p_spectator_ids).toEqual(['A'])
      const writes = args.p_hand_writes as { player_id: string; cards?: unknown[]; stats?: Record<string, number> }[]
      expect(writes.find((w) => w.player_id === 'A')?.cards).toEqual([])
      // the drawer's own draw stats ride in the same call
      expect(writes.find((w) => w.player_id === 'A')?.stats).toBeDefined()
      // and A's persisted stats carry the whole draw: the 2 drawn cards, the peak of 26, the forced hit
      expect(t.uno_player_hands[0].stats).toMatchObject({
        uno_cards_drawn: 2,
        uno_peak_hand_size: 26,
        uno_forced_hits: 1,
      })
      // the setter of the fatal penalty is credited with the knockout inside the same call
      expect(writes.find((w) => w.player_id === 'B')?.stats?.uno_hs_knockouts).toBe(1)
      expect(args.p_series).toEqual({ winner_id: 'B', points: 0 + 250 })
      expect(args.p_session_patch).toMatchObject({ eliminated_player_ids: ['A'], winner_player_id: 'B' })
      // the draw itself is part of the finish: the penalty is cleared, and the drawn cards went back into the pile with the hand
      expect(args.p_session_patch).toMatchObject({ draw_penalty: 0, draw_penalty_kind: null })
      // every card returned to the pile exactly once: the original pile (the draw and the rest) plus A's original 24, no
      // duplicate and none dropped (the shuffle order does not matter)
      const ids = (cards: unknown[]) => (cards as { id: string }[]).map((c) => c.id).sort()
      expect(ids((args.p_session_patch as { draw_pile: unknown[] }).draw_pile)).toEqual(
        ids([
          num('p1', 'blue', 1),
          num('p2', 'blue', 2),
          num('p3', 'blue', 3),
          ...Array.from({ length: 24 }, (_, i) => num(`a${i}`, 'blue', 1)),
        ])
      )
      expect(t.uno_sessions[0].phase).toBe('finished')
      expect(t.games[0].status).toBe('finished')
      expect(t.games[0].uno_series_scores).toEqual({ B: 250 })
      expect(t.players.find((p) => p.id === 'A')!.spectator).toBe(true)
      // ONE ordered trace: the finish is the only write of the move, nothing is written before it or after it
      expect(rec.trace[0]).toBe('rpc:finish_uno_session')
      expect(rec.trace.filter((e) => !e.startsWith('rpc:'))).toEqual([])
      expect(rec.mutations).toEqual([])
    })

    it('a failed or lost finish leaves the draw unapplied, so the drawer can retry it', async () => {
      // lost claim: the round was moved on by someone else -> skipped, nothing of the draw or the knockout written
      const lost = duel()
      const before = JSON.stringify({ hands: lost.uno_player_hands, session: lost.uno_sessions[0] })
      const lostDb = makeDb(lost, {
        afterSessionRead: (table) => {
          if (table === 'uno_sessions') lost.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
        },
      })
      expect(await processUnoDraw(lostDb.supabase, 'G', 'A')).toEqual({ skipped: true })
      const after = JSON.parse(JSON.stringify({ hands: lost.uno_player_hands, session: lost.uno_sessions[0] }))
      expect(after.hands).toEqual(JSON.parse(before).hands)
      expect(after.session.phase).toBe('playing')
      expect(after.session.current_turn_index).toBe(0)
      expect(lost.players.find((p) => p.id === 'A')!.spectator).toBeUndefined()
      expect(lost.games[0].status).toBe('active')
      expect(lost.games[0].uno_series_scores).toEqual({})

      // database error: reported (500), and the turn is STILL the drawer's with the penalty pending: the retry replays the draw
      const failed = duel()
      const dbFail = makeDb(failed, { failRpc: (n) => n === 'finish_uno_session' })
      expect(await processUnoDraw(dbFail.supabase, 'G', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
      expect(failed.games[0].status).toBe('active')
      expect(failed.uno_sessions[0].current_turn_index).toBe(0)
      expect(failed.uno_sessions[0].draw_penalty).toBe(2)
      expect(failed.uno_player_hands[0].cards).toHaveLength(24)
      expect(await processUnoDraw(makeDb(failed).supabase, 'G', 'A')).toEqual({})
      expect(failed.uno_sessions[0].phase).toBe('finished')
      expect(failed.uno_sessions[0].winner_player_id).toBe('B')
    })

    it('a knockout that does NOT end the round is ONE apply_uno_move call with the draw (no finish call, no separate write)', async () => {
      const t = duel({ uno_no_mercy_win: 'first_out' })
      const pileBefore = (t.uno_sessions[0].draw_pile as { id: string }[]).map((c) => c.id)
      const knockedHandBefore = (t.uno_player_hands[0].cards as { id: string }[]).map((c) => c.id)
      const db = makeDb(t)
      const rec = recordWrites(db)
      expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
      expect(finishCalls(rec)).toHaveLength(0)
      expect(rec.trace).toEqual(['rpc:apply_uno_move'])
      const args = rec.rpcs[0].args
      expect(args.p_spectator_ids).toEqual(['A'])
      const writes = args.p_hand_writes as { player_id: string; cards?: unknown[]; stats?: Record<string, number> }[]
      expect(writes.find((w) => w.player_id === 'A')?.cards).toEqual([])
      expect(writes.find((w) => w.player_id === 'A')?.stats).toBeDefined()
      // the knocked-out drawer's own counters persist too (as in the terminal control above)
      expect(t.uno_player_hands[0].stats).toMatchObject({
        uno_cards_drawn: 2,
        uno_peak_hand_size: 26,
        uno_forced_hits: 1,
      })
      // the setter of the fatal penalty is credited with the knockout in the same call
      expect(writes.find((w) => w.player_id === 'B')?.stats?.uno_hs_knockouts).toBe(1)
      expect(args.p_session_patch).toMatchObject({ eliminated_player_ids: ['A'], draw_penalty: 0 })
      expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
      expect(t.uno_player_hands[0].cards).toEqual([])
      expect(t.players[0].spectator).toBe(true)
      expect(t.uno_sessions[0].phase).not.toBe('finished')
      expect(t.games[0].status).toBe('active')
      // every card is in exactly one place: the final pile is the original pile plus the knocked-out player's original hand
      // (the penalty cards they drew went back with it), each id once, whatever the shuffle order
      const pileAfter = ((t.uno_sessions[0].draw_pile as { id: string }[]) ?? []).map((c) => c.id)
      expect([...pileAfter].sort()).toEqual([...pileBefore, ...knockedHandBefore].sort())
    })

    it('a lost or failed move leaves the knockout unapplied (nothing half-done: the drawer retries the whole draw)', async () => {
      const lost = duel({ uno_no_mercy_win: 'first_out' })
      expect(await processUnoDraw(lostClaim(lost).supabase, 'G', 'A')).toEqual({ skipped: true })
      expect(lost.uno_sessions[0].eliminated_player_ids).toEqual([])
      expect(lost.uno_player_hands[0].cards).toHaveLength(24)
      expect(lost.players[0].spectator).toBeUndefined()
      const failed = duel({ uno_no_mercy_win: 'first_out' })
      expect(
        await processUnoDraw(makeDb(failed, { failRpc: (n) => n === 'apply_uno_move' }).supabase, 'G', 'A')
      ).toEqual({ error: INTERNAL_ERROR_MESSAGE })
      expect(failed.uno_sessions[0].eliminated_player_ids).toEqual([])
      expect(failed.uno_player_hands[0].cards).toHaveLength(24)
    })
  })

  describe('the finish fake mirrors the RPC for a stats-only credit whose hand is gone', () => {
    const finishArgs = (t: Tables, writes: Record<string, unknown>[]) => ({
      p_game_id: 'G',
      p_expected_updated_at: t.uno_sessions[0].updated_at,
      p_session_patch: {},
      p_hand_writes: writes,
      p_series: null,
      p_spectator_ids: null,
      p_round: null,
    })
    it('a stats-only entry for a missing hand updates zero rows and the finish still commits; a cards entry stays invalid', async () => {
      const t = going({ uno_series_scoring: false })
      const hand = t.uno_player_hands.find((h) => h.player_id === 'D')!
      const keep = t.uno_player_hands.filter((h) => h !== hand)
      t.uno_player_hands = keep
      const db = makeDb(t)
      const bad = (await db.supabase.rpc('finish_uno_session', finishArgs(t, [{ player_id: 'D', cards: [] }]))) as {
        data: { status: string; reason?: string }
      }
      expect(bad.data).toMatchObject({ status: 'invalid', reason: 'hand_write' })
      const ok = (await db.supabase.rpc(
        'finish_uno_session',
        finishArgs(t, [{ player_id: 'D', stats: { x: 1 } }])
      )) as {
        data: { status: string }
      }
      expect(ok.data.status).toBe('finished')
      expect(t.games[0].status).toBe('finished')
    })
  })

  describe('the finish fake mirrors the RPC for the spectator list and the finish instant', () => {
    const args = (t: Tables, spectators: string[] | null) => ({
      p_game_id: 'G',
      p_expected_updated_at: t.uno_sessions[0].updated_at,
      p_session_patch: {},
      p_hand_writes: [],
      p_series: null,
      p_spectator_ids: spectators,
      p_round: null,
    })
    it('a spectator target from another game is rejected before the session or any flag is written', async () => {
      const t = going({ uno_series_scoring: false })
      t.players.push({ id: 'X', game_id: 'OTHER', name: 'X' })
      const before = JSON.stringify(t)
      const db = makeDb(t)
      const res = (await db.supabase.rpc('finish_uno_session', args(t, ['A', 'X']))) as {
        data: { status: string; reason?: string }
      }
      expect(res.data).toMatchObject({ status: 'invalid', reason: 'spectators' })
      expect(JSON.stringify(t)).toBe(before)
    })
    it('a flip stores the finish instant on the game and reports the same one the marker carries', async () => {
      const t = going({ uno_series_scoring: false })
      const db = makeDb(t)
      const res = (await db.supabase.rpc('finish_uno_session', args(t, null))) as {
        data: { games_flipped: boolean; finished_at?: string }
      }
      expect(res.data.games_flipped).toBe(true)
      expect(res.data.finished_at).toBeTruthy()
      expect(t.games[0].finished_at).toBe(res.data.finished_at)
      expect((t.games[0].finish_bookkeeping as { finished_at: string }).finished_at).toBe(res.data.finished_at)
    })
  })

  describe('a Colour Roulette reveal whose knockout ends the round', () => {
    // Two seats: A (the target) holds 24 cards and reveals the 25th; B cast the Roulette and is the last standing.
    const roulette = (reveal: ReturnType<typeof num>, extra: Record<string, unknown> = {}) => {
      const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing', ...extra })
      Object.assign(t.uno_sessions[0], {
        turn_order: ['A', 'B'],
        phase: 'color_roulette',
        color_roulette_player_id: 'A',
        color_roulette_reveals: 3,
        required_color: 'blue',
        pending_wild: 'wild_color_roulette',
        // the LAST card is the next reveal
        draw_pile: [num('p1', 'green', 1), reveal],
        discard_pile: [],
        last_play_player_id: 'B',
      })
      t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
      t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
      t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => num(`a${i}`, 'blue', 1))
      t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
      return t
    }
    const hit = num('hit', 'blue', 5)
    const miss = num('miss', 'red', 5)

    it.each([
      ['a matching reveal', hit],
      ['a non-matching reveal', miss],
    ])(
      '%s: the reveal, the close, the knockout, the caster credit and the series award are ONE finish call',
      async (_n, reveal) => {
        const t = roulette(reveal)
        const db = makeDb(t)
        const rec = recordWrites(db)
        expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
        const calls = finishCalls(rec)
        expect(calls).toHaveLength(1)
        const args = calls[0].args
        expect(args.p_spectator_ids).toEqual(['A'])
        const writes = args.p_hand_writes as { player_id: string; cards?: unknown[]; stats?: Record<string, number> }[]
        expect(writes.find((w) => w.player_id === 'A')?.cards).toEqual([])
        expect(writes.find((w) => w.player_id === 'B')?.stats?.uno_hs_knockouts).toBe(1)
        // the caster's max reveal count rides with the matching reveal only
        expect(writes.find((w) => w.player_id === 'B')?.stats?.uno_hs_max_roulette_dealt).toBe(
          reveal === hit ? 4 : undefined
        )
        expect(args.p_series).toEqual({ winner_id: 'B', points: 0 + 250 })
        expect(args.p_session_patch).toMatchObject({ eliminated_player_ids: ['A'], winner_player_id: 'B' })
        // the Roulette is closed whichever card ended the round (a non-matching reveal's patch kept it open)
        expect(args.p_session_patch).toMatchObject({
          color_roulette_player_id: null,
          pending_wild: null,
          color_roulette_reveals: null,
        })
        // the revealed card and A's 24 cards went back into the pile exactly once
        const ids = (args.p_session_patch as { draw_pile: { id: string }[] }).draw_pile.map((c) => c.id).sort()
        expect(ids).toEqual(['p1', reveal.id, ...Array.from({ length: 24 }, (_, i) => `a${i}`)].sort())
        expect(t.uno_sessions[0].phase).toBe('finished')
        expect(t.games[0].status).toBe('finished')
        expect(t.games[0].uno_series_scores).toEqual({ B: 250 })
        expect(rec.trace[0]).toBe('rpc:finish_uno_session')
        expect(rec.mutations).toEqual([])
      }
    )

    it.each([
      ['a matching reveal', hit],
      ['a non-matching reveal', miss],
    ])('%s: a failed or lost finish leaves the reveal unapplied, so the target can retry it', async (_n, reveal) => {
      const snapshot = (t: Tables) => JSON.stringify({ hands: t.uno_player_hands, session: t.uno_sessions[0] })
      const lost = roulette(reveal)
      const before = snapshot(lost)
      const lostDb = makeDb(lost, {
        afterSessionRead: (table) => {
          if (table === 'uno_sessions') lost.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
        },
      })
      expect(await processUnoDraw(lostDb.supabase, 'G', 'A')).toEqual({ skipped: true })
      expect(JSON.parse(snapshot(lost)).hands).toEqual(JSON.parse(before).hands)
      expect(lost.uno_sessions[0].phase).toBe('color_roulette')
      expect(lost.uno_sessions[0].draw_pile).toHaveLength(2)
      expect(lost.players.find((p) => p.id === 'A')!.spectator).toBeUndefined()
      expect(lost.games[0].status).toBe('active')

      const failed = roulette(reveal)
      const failedBefore = snapshot(failed)
      expect(
        await processUnoDraw(makeDb(failed, { failRpc: (n) => n === 'finish_uno_session' }).supabase, 'G', 'A')
      ).toEqual({
        error: INTERNAL_ERROR_MESSAGE,
      })
      expect(snapshot(failed)).toBe(failedBefore)
      // the retry replays the same reveal and ends the round
      expect(await processUnoDraw(makeDb(failed).supabase, 'G', 'A')).toEqual({})
      expect(failed.uno_sessions[0].phase).toBe('finished')
      expect(failed.uno_sessions[0].winner_player_id).toBe('B')
    })

    it('a knockout that does NOT end the round is ONE apply_uno_move call with the reveal (caster credit and stats included)', async () => {
      const t = roulette(hit, { uno_no_mercy_win: 'first_out' })
      const db = makeDb(t)
      const rec = recordWrites(db)
      expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
      expect(finishCalls(rec)).toHaveLength(0)
      expect(rec.trace).toEqual(['rpc:apply_uno_move'])
      expect(rec.rpcs[0].args.p_spectator_ids).toEqual(['A'])
      // the caster's running max reveal count and the knockout credit land together, on the one row
      expect((t.uno_player_hands[1].stats as Record<string, number>).uno_hs_knockouts).toBe(1)
      expect((t.uno_player_hands[1].stats as Record<string, number>).uno_hs_max_roulette_dealt).toBe(4)
      expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
      expect(t.uno_sessions[0].phase).toBe('playing')
      expect(t.games[0].status).toBe('active')
    })

    it('a non-matching reveal that knocks the target out closes the Roulette without its hunt instruction', async () => {
      const t = roulette(miss, { uno_no_mercy_win: 'first_out' })
      expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
      const s = t.uno_sessions[0]
      expect(s.phase).toBe('playing')
      expect(s.color_roulette_player_id).toBeNull()
      const msg = s.status_message as string
      expect(msg).not.toMatch(/hunt/i)
      expect(msg).toMatch(/revealed/)
      expect(msg).toMatch(/knocked out/)
      expect(msg).toMatch(/B's turn$/)
    })

    it('a non-matching reveal that leaves the target alive keeps its hunt instruction', async () => {
      const t = roulette(miss, { uno_no_mercy_win: 'first_out' })
      t.uno_player_hands[0].cards = Array.from({ length: 10 }, (_, i) => num(`a${i}`, 'blue', 1))
      expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
      expect(t.uno_sessions[0].phase).toBe('color_roulette')
      expect(t.uno_sessions[0].status_message).toMatch(/still hunting/)
    })
  })

  it('a 7-swap that knocks a seat out and ends the round also finishes in one call', async () => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
    Object.assign(t.uno_sessions[0], { turn_order: ['A', 'B'], phase: 'swap_target', last_play_player_id: 'A' })
    t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    // B holds 25 cards: swapping hands hands A the 25-card stack
    t.uno_player_hands[1].cards = Array.from({ length: 25 }, (_, i) => num(`b${i}`, 'blue', 1))
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({})
    expect(finishCalls(rec)).toHaveLength(1)
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('B')
  })
})

describe('the game timer', () => {
  const timed = () => {
    const t = going({ game_duration_seconds: 60 })
    t.uno_player_hands[0].cards = [num('A1', 'red', 5), num('A2', 'red', 9)]
    return t
  }
  const gameRow = (over: Record<string, unknown> = {}) =>
    ({
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      game_duration_seconds: 60,
      sessions_played: 1,
      uno_team_mode: false,
      uno_mode: 'classic',
      ...over,
    }) as unknown as Parameters<typeof finishExpiredUnoGame>[1]

  it('a move that finds the timer expired ends the round by lowest hand, bound to the round and the limit it decided with', async () => {
    const t = timed()
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ error: "Time's up — the game has ended" })
    const calls = finishCalls(rec)
    expect(calls).toHaveLength(1)
    expect(calls[0].args.p_round).toEqual({ session_started_at: '2020-01-01T00:00:00.000Z', game_duration_seconds: 60 })
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    // A still holds A1 (the move did not land), and the lowest total wins: C (4)
    expect(t.uno_sessions[0].winner_player_id).toBe('C')
    expect(t.games[0].uno_series_scores).toEqual({ C: 14 + 9 + 6 })
  })

  it('an expiry whose limit was extended meanwhile is `lost` for the round it decided about: skipped, nothing finished', async () => {
    const t = timed()
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table === 'games') t.games[0].game_duration_seconds = 600 // the host extended the limit after the read
      },
    })
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ skipped: true })
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
  })

  it('finishExpiredUnoGame finishes once with the full round identity, and a No Mercy expiry ranks individually', async () => {
    const t = timed()
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await finishExpiredUnoGame(db.supabase, gameRow({ uno_team_mode: true, uno_mode: 'no_mercy' }))).toEqual({
      won: true,
    })
    const calls = finishCalls(rec)
    expect(calls).toHaveLength(1)
    expect(calls[0].args.p_round).toEqual({
      session_started_at: '2020-01-01T00:00:00.000Z',
      sessions_played: 1,
      game_duration_seconds: 60,
    })
    expect(rec.mutations).toEqual([])
    expect(t.games[0].status).toBe('finished')
    // individual ranking: the lowest single hand (C, 4 points) wins
    expect(t.uno_sessions[0].winner_player_id).toBe('C')
  })

  it('the last finisher takes the series award when the first finisher already left (the award reads the FINAL finish order)', async () => {
    const t = going()
    Object.assign(t.uno_sessions[0], {
      turn_order: ['A', 'B'],
      current_turn_index: 0,
      // C went out first and then left: no hand row, a placement but no seat
      finish_order: ['C'],
      left_player_ids: ['C'],
      winner_player_id: null,
    })
    // C keeps its player row (winner_player_id references players); only the hands of the departed seats are gone
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({})
    const [call] = finishCalls(rec)
    expect(t.uno_sessions[0].finish_order).toEqual(['C', 'A'])
    // A's own placement is the heir: B's hand (9) is the award, and the finish was accepted
    expect(call.args.p_series).toEqual({ winner_id: 'A', points: 9 })
    expect(t.games[0].uno_series_scores).toEqual({ A: 9 })
    expect(t.games[0].status).toBe('finished')
  })

  it('the series award heir is a seat still at the table: a departed finisher that kept its hand row is skipped', async () => {
    const t = going()
    Object.assign(t.uno_sessions[0], {
      turn_order: ['A', 'B'],
      current_turn_index: 0,
      // D went out first (hand row gone), then C went out and left (hand row kept, out of turn_order and left)
      finish_order: ['D', 'C'],
      left_player_ids: ['D', 'C'],
      winner_player_id: null,
    })
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id !== 'D')
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({})
    const [call] = finishCalls(rec)
    // A (still seated) takes the award, not the departed C
    expect(call.args.p_series).toEqual({ winner_id: 'A', points: 9 })
    expect(t.games[0].uno_series_scores).toEqual({ A: 9 })
  })

  it('a timed finish where every seat was knocked out has NO winner and awards no series points', async () => {
    const t = timed()
    t.uno_sessions[0].eliminated_player_ids = ['A', 'B', 'C', 'D']
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await finishExpiredUnoGame(db.supabase, gameRow())).toEqual({ won: true })
    const [call] = finishCalls(rec)
    expect(call.args.p_series).toBeNull()
    expect(t.uno_sessions[0].winner_player_id).toBeNull()
    expect(String(t.uno_sessions[0].status_message)).toContain('no winner')
    expect(t.games[0].uno_series_scores).toEqual({})
    expect(t.games[0].status).toBe('finished')
  })

  it('an expiry decided about an earlier round (a rematch started) is a round mismatch, never "someone finished it"', async () => {
    const t = timed()
    t.games[0].sessions_played = 2
    expect(await finishExpiredUnoGame(makeDb(t).supabase, gameRow({ sessions_played: 1 }))).toEqual({
      won: false,
      roundMismatch: true,
    })
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(t.games[0].status).toBe('active')
  })

  it('a hand or session read failure is an error, not a ranking of nothing', async () => {
    const t = timed()
    const noHands = makeDb(t, { failSelect: (table) => table === 'uno_player_hands' })
    expect(await finishExpiredUnoGame(noHands.supabase, gameRow())).toEqual({
      won: false,
      error: INTERNAL_ERROR_MESSAGE,
    })
    const noSession = makeDb(t, { failSelect: (table) => table === 'uno_sessions' })
    expect(await finishExpiredUnoGame(noSession.supabase, gameRow())).toEqual({
      won: false,
      error: INTERNAL_ERROR_MESSAGE,
    })
    const noPlayers = makeDb(t, { failSelect: (table) => table === 'players' })
    expect(await finishExpiredUnoGame(noPlayers.supabase, gameRow())).toEqual({
      won: false,
      error: INTERNAL_ERROR_MESSAGE,
    })
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it('a move whose state read fails reports the internal error and finishes nothing', async () => {
    const t = timed()
    const db = makeDb(t, { failSelect: (table) => table === 'uno_player_hands' })
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(rec.rpcs).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it('two expiries award the round exactly once; the second only completes the games flip', async () => {
    const t = timed()
    const db = makeDb(t)
    expect(await finishExpiredUnoGame(db.supabase, gameRow())).toEqual({ won: true })
    const once = JSON.stringify(t.games[0].uno_series_scores)
    expect(once).not.toBe('{}')
    // the second expiry still holds a stale 'active' snapshot; the STORED row is already published
    expect(await finishExpiredUnoGame(db.supabase, gameRow())).toEqual({ won: true })
    expect(JSON.stringify(t.games[0].uno_series_scores)).toBe(once)
    // a stored game that is still active (the first finish never flipped it) is repaired without a second award
    t.games[0].status = 'active'
    expect(await finishExpiredUnoGame(db.supabase, gameRow())).toEqual({ won: true })
    expect(t.games[0].status).toBe('finished')
    expect(JSON.stringify(t.games[0].uno_series_scores)).toBe(once)
  })

  it('the repair of an already finished round needs no hand read', async () => {
    const t = timed()
    t.uno_sessions[0].phase = 'finished'
    const db = makeDb(t, { failSelect: (table) => table === 'uno_player_hands' })
    expect(await finishExpiredUnoGame(db.supabase, gameRow())).toEqual({ won: true })
    expect(t.games[0].status).toBe('finished')
    expect(t.games[0].uno_series_scores).toEqual({})
  })

  it('a round a competing finisher finished meanwhile is acknowledged, never re-awarded', async () => {
    const t = timed()
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        if (tb !== 'uno_sessions' || raced) return
        raced = true
        Object.assign(t.uno_sessions[0], { phase: 'finished', updated_at: '2026-01-01T00:00:09.000Z' })
        t.games[0].status = 'finished'
      },
    })
    const rec = recordWrites(db)
    expect(await finishExpiredUnoGame(db.supabase, gameRow())).toEqual({ won: true })
    expect(t.games[0].uno_series_scores).toEqual({})
    expect(rec.mutations).toEqual([])
  })
})

describe('processUnoExpireTurn: only a LOST finish is a conflict', () => {
  const due = () => {
    const t = going()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    return t
  }

  it('a turn that is not due, and a round that is already over, are plain skips', async () => {
    const notDue = going()
    notDue.uno_sessions[0].turn_deadline_at = '2999-01-01T00:00:00.000Z'
    expect(await processUnoExpireTurn(makeDb(notDue).supabase, 'G')).toEqual({ skipped: true })
    const over = due()
    over.uno_sessions[0].phase = 'finished'
    expect(await processUnoExpireTurn(makeDb(over).supabase, 'G')).toEqual({ skipped: true })
  })

  it('a finish that loses its claim is a conflict (the route answers 409), not a success', async () => {
    const t = due()
    t.uno_player_hands[0].cards = []
    t.uno_player_hands[1].cards = []
    t.uno_player_hands[2].cards = []
    t.uno_player_hands[3].cards = []
    expect(await processUnoExpireTurn(lostClaim(t).supabase, 'G')).toEqual({ skipped: true, conflict: true })
  })

  it('nobody left, and a competing finisher published the round first: idle, not a conflict', async () => {
    const t = due()
    for (const h of t.uno_player_hands) h.cards = []
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || raced) return
        raced = true
        t.uno_sessions[0].phase = 'finished'
      },
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
  })

  it('nobody left: the round ends in one finish call', async () => {
    const t = due()
    for (const h of t.uno_player_hands) h.cards = []
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({})
    expect(finishCalls(rec)).toHaveLength(1)
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.games[0].status).toBe('finished')
  })

  it('a game timer that expires inside the delegated move ends the round and counts as success for the poke', async () => {
    const t = due()
    // the round's start and duration stay fixed (they identify the round); a fake clock runs past the deadline instead
    vi.useFakeTimers({ toFake: ['Date'] })
    Object.assign(t.games[0], { game_duration_seconds: 60, session_started_at: new Date().toISOString() })
    let gameReads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        // the poke's own expiry check read the timer as still running; by the delegated move's read (the second) it has run out
        if (table === 'games' && ++gameReads === 2) vi.setSystemTime(Date.now() + 120_000)
      },
    })
    const rec = recordWrites(db)
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({})
    expect(finishCalls(rec)).toHaveLength(1)
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.games[0].status).toBe('finished')
  })
})

describe('review round fixes: a move never writes a hand its session write did not claim', () => {
  const wild = { id: 'w1', color: 'wild', kind: 'wild' }
  // A must draw but the pile holds only the two missed-UNO penalty cards (a Wild among them): after the penalty nobody is
  // out of plays (the penalised seat holds the Wild), so the turn advances instead of finishing.
  const missedUno = () => {
    const t = going()
    t.uno_player_hands[0].cards = [num('A1', 'blue', 5)]
    Object.assign(t.uno_sessions[0], {
      draw_pile: [wild, num('p2', 'blue', 2)],
      discard_pile: [],
      uno_pending_player: 'C',
      uno_called: false,
    })
    return t
  }

  it('the penalised hand and the turn advance are ONE apply_uno_move call: a lost claim or a failed write leaves the hand untouched', async () => {
    const lost = missedUno()
    expect(await processUnoDraw(lostClaim(lost).supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(lost.uno_player_hands[2].cards).toHaveLength(1)

    const failed = missedUno()
    const failDb = makeDb(failed, { failRpc: (n) => n === 'apply_uno_move' })
    expect(await processUnoDraw(failDb.supabase, 'G', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(failed.uno_player_hands[2].cards).toHaveLength(1)

    const won = missedUno()
    const wonDb = makeDb(won)
    const rec = recordWrites(wonDb)
    expect(await processUnoDraw(wonDb.supabase, 'G', 'A')).toEqual({})
    expect(won.uno_player_hands[2].cards).toHaveLength(3)
    expect(won.uno_sessions[0].current_turn_index).toBe(1)
    expect(won.uno_sessions[0].draw_pile).toEqual([])
    // one transaction: the claim and the hand ride in the same call, and nothing is written to a table directly
    expect(rec.trace).toEqual(['rpc:apply_uno_move'])
    expect((rec.rpcs[0].args.p_hand_writes as { player_id: string }[]).map((w) => w.player_id).sort()).toEqual(['C'])
  })

  it('a lost play race is a conflict (skipped), never a silent success', async () => {
    const t = going()
    t.uno_player_hands[0].cards = [num('A1', 'red', 5), num('A2', 'red', 9)]
    expect(await processUnoPlay(lostClaim(t).supabase, 'G', 'A', 'A1')).toEqual({ skipped: true })
    expect(t.uno_player_hands[0].cards).toHaveLength(2)
  })

  it('a lost normal swap is a conflict (skipped)', async () => {
    const t = going()
    Object.assign(t.uno_sessions[0], { phase: 'swap_target', last_play_player_id: 'A' })
    expect(await processUnoSwap(lostClaim(t).supabase, 'G', 'A', 'B')).toEqual({ skipped: true })
    expect(t.uno_player_hands[0].cards).toHaveLength(1)
    expect((t.uno_player_hands[0].cards as { id: string }[])[0].id).toBe('A1')
  })
})

describe('review round fixes: the Mercy knockout that ends a round reads the hands once', () => {
  it('a failed single-hand read cannot eliminate a seat that keeps its cards or pay its cards out as the award', async () => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
    Object.assign(t.uno_sessions[0], { turn_order: ['A', 'B'], phase: 'swap_target', last_play_player_id: 'A' })
    t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    t.uno_player_hands[1].cards = Array.from({ length: 25 }, (_, i) => num(`b${i}`, 'blue', 1))
    const db = makeDb(t, { failSingle: (table) => table === 'uno_player_hands' })
    const rec = recordWrites(db)
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({})
    const [call] = finishCalls(rec)
    const writes = call.args.p_hand_writes as { player_id: string; cards?: unknown[] }[]
    // the knocked-out hand is cleared and returned to the pile from the same read the award uses
    expect(writes.find((w) => w.player_id === 'A')?.cards).toEqual([])
    expect((call.args.p_session_patch as { draw_pile: unknown[] }).draw_pile).toHaveLength(25)
    // the winner scores the knockout bonus only: the knocked-out seat's cards are not also counted as a hand total
    expect(call.args.p_series).toEqual({ winner_id: 'B', points: 250 })
    expect(t.uno_player_hands.find((h) => h.player_id === 'A')!.cards).toEqual([])
  })

  it('the terminal swap needs no second hands read: a failing second read changes nothing', async () => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
    Object.assign(t.uno_sessions[0], { turn_order: ['A', 'B'], phase: 'swap_target', last_play_player_id: 'A' })
    t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    t.uno_player_hands[1].cards = Array.from({ length: 25 }, (_, i) => num(`b${i}`, 'blue', 1))
    let reads = 0
    const db = makeDb(t, { failSelect: (table) => table === 'uno_player_hands' && ++reads > 1 })
    const rec = recordWrites(db)
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({})
    expect(finishCalls(rec)).toHaveLength(1)
    expect(reads).toBe(1)
  })
})

describe('review round fixes (6173099944): a swap or rotation whose knockout ends the round is ONE finish', () => {
  const snapshot = (t: Tables) => JSON.stringify({ hands: t.uno_player_hands, session: t.uno_sessions[0] })
  /** Two seats, last standing. A swaps with B (25 cards): A is knocked out, B wins. */
  const swapDuel = (extra: Record<string, unknown> = {}, bCount = 25, aCount = 1) => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing', ...extra })
    Object.assign(t.uno_sessions[0], {
      turn_order: ['A', 'B'],
      phase: 'swap_target',
      last_play_player_id: 'A',
      draw_pile: [num('p1', 'blue', 1)],
      discard_pile: [],
    })
    t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    t.uno_player_hands[0].cards = Array.from({ length: aCount }, (_, i) => num(`a${i}`, 'red', 2))
    t.uno_player_hands[1].cards = Array.from({ length: bCount }, (_, i) => num(`b${i}`, 'blue', 1))
    return t
  }

  it('the swap, both hands, the cleared swap_target, the knockout, the award and the games flip are ONE call', async () => {
    const t = swapDuel()
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({})
    const [call] = finishCalls(rec)
    expect(finishCalls(rec)).toHaveLength(1)
    const writes = call.args.p_hand_writes as { player_id: string; cards?: unknown[] }[]
    expect(writes.find((w) => w.player_id === 'A')?.cards).toEqual([])
    expect(writes.find((w) => w.player_id === 'B')?.cards).toHaveLength(1)
    expect(call.args.p_spectator_ids).toEqual(['A'])
    expect(call.args.p_series).toEqual({ winner_id: 'B', points: 250 })
    expect(call.args.p_session_patch).toMatchObject({ eliminated_player_ids: ['A'], winner_player_id: 'B' })
    // the 25 cards A took went back into the pile with the one card already there
    expect((call.args.p_session_patch as { draw_pile: unknown[] }).draw_pile).toHaveLength(26)
    expect(rec.trace[0]).toBe('rpc:finish_uno_session')
    expect(rec.trace.filter((e) => !e.startsWith('rpc:'))).toEqual([])
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.games[0].status).toBe('finished')
  })

  it('a failed or lost finish leaves the swap unapplied (hands, swap_target, turn), so the swapper can retry it', async () => {
    const lost = swapDuel()
    const before = snapshot(lost)
    expect(await processUnoSwap(lostClaim(lost).supabase, 'G', 'A', 'B')).toEqual({ skipped: true })
    expect(JSON.parse(snapshot(lost)).hands).toEqual(JSON.parse(before).hands)
    expect(lost.uno_sessions[0].phase).toBe('swap_target')
    expect(lost.games[0].status).toBe('active')

    const failed = swapDuel()
    const failedBefore = snapshot(failed)
    expect(
      await processUnoSwap(makeDb(failed, { failRpc: (n) => n === 'finish_uno_session' }).supabase, 'G', 'A', 'B')
    ).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(snapshot(failed)).toBe(failedBefore)
    expect(await processUnoSwap(makeDb(failed).supabase, 'G', 'A', 'B')).toEqual({})
    expect(failed.uno_sessions[0].phase).toBe('finished')
    expect(failed.uno_sessions[0].winner_player_id).toBe('B')
  })

  it('both hands over the limit: the first knockout ends a two-seat round, the second seat is not also eliminated', async () => {
    const t = swapDuel({}, 25, 25)
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({})
    const [call] = finishCalls(rec)
    expect(call.args.p_session_patch).toMatchObject({ eliminated_player_ids: ['A'], winner_player_id: 'B' })
  })

  it('three seats: a swap knockout that leaves two standing stays the ordinary writes', async () => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
    Object.assign(t.uno_sessions[0], { turn_order: ['A', 'B', 'C'], phase: 'swap_target', last_play_player_id: 'A' })
    t.players = t.players.filter((p) => ['A', 'B', 'C'].includes(p.id as string))
    t.uno_player_hands = t.uno_player_hands.filter((h) => ['A', 'B', 'C'].includes(h.player_id as string))
    t.uno_player_hands[1].cards = Array.from({ length: 25 }, (_, i) => num(`b${i}`, 'blue', 1))
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoSwap(db.supabase, 'G', 'A', 'B')).toEqual({})
    expect(finishCalls(rec)).toHaveLength(0)
    // the swap, both hands and the knockout are ONE call
    expect(rec.trace).toEqual(['rpc:apply_uno_move'])
    expect(rec.rpcs[0].args.p_spectator_ids).toEqual(['A'])
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
    expect(t.uno_player_hands[0].cards).toEqual([])
    expect(t.uno_player_hands[1].cards).toHaveLength(1)
    // the knocked-out seat's 25 cards (B's former hand) went back into the deck
    expect(((t.uno_sessions[0].draw_pile as { id: string }[]) ?? []).filter((c) => c.id.startsWith('b'))).toHaveLength(
      25
    )
    expect(t.games[0].status).toBe('active')
  })

  /** Two seats, last standing. A plays a 0 holding 25 other cards: the rotation hands them to B. */
  const zeroDuel = () => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
    Object.assign(t.uno_sessions[0], {
      turn_order: ['A', 'B'],
      top_card: num('top', 'red', 3),
      draw_pile: [num('p1', 'blue', 1)],
      discard_pile: [],
    })
    t.players = t.players.filter((p) => p.id === 'A' || p.id === 'B')
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id === 'A' || h.player_id === 'B')
    t.uno_player_hands[0].cards = [
      num('zero', 'red', 0),
      ...Array.from({ length: 25 }, (_, i) => num(`a${i}`, 'blue', 1)),
    ]
    t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
    return t
  }

  it('a 0 whose rotation knocks the last opponent out: the play, the rotation, the credit and the award are ONE call', async () => {
    const t = zeroDuel()
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'zero')).toEqual({})
    const [call] = finishCalls(rec)
    expect(finishCalls(rec)).toHaveLength(1)
    const writes = call.args.p_hand_writes as { player_id: string; cards?: unknown[]; stats?: Record<string, number> }[]
    expect(writes.find((w) => w.player_id === 'B')?.cards).toEqual([])
    // A took B's single card; the mover's play stats and the knockout credit share one write
    expect(writes.find((w) => w.player_id === 'A')?.cards).toHaveLength(1)
    expect(writes.find((w) => w.player_id === 'A')?.stats?.uno_hs_knockouts).toBe(1)
    expect(Object.keys(writes.find((w) => w.player_id === 'A')?.stats ?? {}).length).toBeGreaterThan(1)
    expect(call.args.p_spectator_ids).toEqual(['B'])
    expect(call.args.p_session_patch).toMatchObject({ eliminated_player_ids: ['B'], winner_player_id: 'A' })
    expect(rec.trace[0]).toBe('rpc:finish_uno_session')
    expect(rec.trace.filter((e) => !e.startsWith('rpc:'))).toEqual([])
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.games[0].status).toBe('finished')
  })

  it('a failed or lost finish leaves the 0 unplayed, so the mover can retry it', async () => {
    const lost = zeroDuel()
    const before = snapshot(lost)
    expect(await processUnoPlay(lostClaim(lost).supabase, 'G', 'A', 'zero')).toEqual({ skipped: true })
    expect(JSON.parse(snapshot(lost)).hands).toEqual(JSON.parse(before).hands)
    expect(lost.uno_sessions[0].phase).toBe('playing')
    expect(lost.games[0].status).toBe('active')

    const failed = zeroDuel()
    const failedBefore = snapshot(failed)
    expect(
      await processUnoPlay(makeDb(failed, { failRpc: (n) => n === 'finish_uno_session' }).supabase, 'G', 'A', 'zero')
    ).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(snapshot(failed)).toBe(failedBefore)
    expect(await processUnoPlay(makeDb(failed).supabase, 'G', 'A', 'zero')).toEqual({})
    expect(failed.uno_sessions[0].winner_player_id).toBe('A')
  })

  it('a delegated move that reloads the session already finished is idle for the timer', async () => {
    const t = going()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    let sessionReads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions') return
        sessionReads += 1
        // the poke read the round as running; a competing finisher ends it before the delegated play reloads
        if (sessionReads === 1) t.uno_sessions[0].phase = 'finished'
      },
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
  })
})

const SWITCH_AT = 3

describe('review round fixes (6178630509): a delegated timer action acts only on the turn that was due', () => {
  // each delegated action of the expiry: the state it fires in, and the persisted effect of the action when it does act
  const cases: { name: string; setup: (t: Tables) => void; effect: (t: Tables) => void }[] = [
    {
      name: 'play (the last card)',
      setup: () => {},
      effect: (t) => {
        expect(t.uno_sessions[0].phase).toBe('finished')
        expect(t.uno_sessions[0].winner_player_id).toBe('A')
        expect(t.uno_player_hands[0].cards).toEqual([])
        expect(t.games[0].status).toBe('finished')
      },
    },
    {
      name: 'draw',
      setup: (t) => {
        t.uno_player_hands[0].cards = [num('A1', 'blue', 9)]
        Object.assign(t.uno_sessions[0], {
          draw_pile: [num('p1', 'green', 1), num('p2', 'green', 2)],
          discard_pile: [],
        })
      },
      effect: (t) => {
        expect((t.uno_player_hands[0].cards as { id: string }[]).map((c) => c.id)).toEqual(['A1', 'p2'])
        expect(t.uno_sessions[0].draw_pile).toEqual([num('p1', 'green', 1)])
        expect(t.uno_sessions[0].current_turn_index).toBe(1)
      },
    },
    {
      name: 'pass',
      setup: (t) => Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' }),
      effect: (t) => {
        expect(t.uno_sessions[0].drawn_card_id).toBeNull()
        expect(t.uno_sessions[0].current_turn_index).toBe(1)
      },
    },
    {
      name: 'choose a colour',
      setup: (t) => Object.assign(t.uno_sessions[0], { phase: 'choose_color', top_card: { id: 'w', kind: 'wild' } }),
      effect: (t) => {
        expect(t.uno_sessions[0].phase).toBe('playing')
        expect(t.uno_sessions[0].required_color).toBeTruthy()
        expect(t.uno_sessions[0].current_turn_index).toBe(1)
        expect((t.uno_player_hands[0].stats as Record<string, number>).uno_color_changes).toBe(1)
      },
    },
    {
      name: 'challenge',
      setup: (t) => Object.assign(t.uno_sessions[0], { phase: 'challenge_window' }),
      effect: (t) => {
        // the window is closed (accepted): the board is back to ordinary play, past the challenger
        expect(t.uno_sessions[0].phase).toBe('playing')
        expect(t.uno_sessions[0].wd4_player_id).toBeNull()
        expect(t.uno_sessions[0].current_turn_index).toBe(1)
      },
    },
    {
      name: 'swap',
      setup: (t) => Object.assign(t.uno_sessions[0], { phase: 'swap_target' }),
      effect: (t) => {
        // A (on turn) swapped with the first other seat: the hands are exchanged
        expect((t.uno_player_hands[0].cards as { id: string }[]).map((c) => c.id)).toEqual(['B1'])
        expect((t.uno_player_hands[1].cards as { id: string }[]).map((c) => c.id)).toEqual(['A1'])
        expect(t.uno_sessions[0].phase).toBe('playing')
      },
    },
  ]

  for (const c of cases) {
    const dueTurn = () => {
      const t = going()
      t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
      c.setup(t)
      return t
    }

    it(`${c.name}: a manual move that keeps the same player on a NEW turn between the due check and the action makes the expiry do nothing`, async () => {
      const t = dueTurn()
      let reads = 0
      const db = makeDb(t, {
        afterSessionRead: (table) => {
          if (table !== 'uno_sessions' || ++reads !== 1) return
          // the same seat is on turn again with a fresh deadline (a stacking/skip/reverse that returns the turn to it)
          t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
          t.uno_sessions[0].turn_deadline_at = '2999-01-01T00:00:00.000Z'
        },
      })
      const rec = recordWrites(db)
      const expected = structuredClone(t)
      Object.assign(expected.uno_sessions[0], {
        updated_at: '2026-01-01T00:00:09.000Z',
        turn_deadline_at: '2999-01-01T00:00:00.000Z',
      })
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
      expect(rec.mutations).toEqual([])
      expect(rec.rpcs).toEqual([])
      // nothing was written: the tables are exactly what the manual move left
      expect(t).toEqual(expected)
    })

    it(`${c.name}: a deadline-preserving write (an UNO call) between the due check and the action leaves the turn overdue: the server retries the expiry itself and it lands`, async () => {
      const t = dueTurn()
      let reads = 0
      const db = makeDb(t, {
        afterSessionRead: (table) => {
          if (table !== 'uno_sessions' || ++reads !== 1) return
          // the call changes the version but keeps the seat and the (past) deadline
          t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
        },
      })
      const rec = recordWrites(db)
      const result = await processUnoExpireTurn(db.supabase, 'G')
      expect(result.error).toBeUndefined()
      expect(result.conflict).toBeUndefined()
      expect(result.skipped).toBeUndefined()
      expect(rec.rpcs.length).toBeGreaterThan(0)
      // the RPC is recorded before it executes: the retried expiry must have COMMITTED its action's effect (a lost, discarded retry
      // would answer {} too and leave the overdue turn where it was)
      c.effect(t)
    })

    it(`${c.name}: a retry authorised for one overdue turn never acts on a replacement turn that went overdue after the re-observation`, async () => {
      const t = dueTurn()
      let reads = 0
      let observed = false
      const db = makeDb(t, {
        afterSessionRead: (table) => {
          if (table !== 'uno_sessions') return
          reads++
          if (reads === 1) {
            // an UNO call: the version moves, the same seat keeps the same overdue deadline
            t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
          } else if (!observed && reads === SWITCH_AT) {
            // the seat acts after the re-observation confirmed its overdue turn, and the next seat's deadline has passed
            observed = true
            t.uno_sessions[0].updated_at = '2026-01-01T00:00:10.000Z'
            t.uno_sessions[0].current_turn_index = 1
            t.uno_sessions[0].turn_deadline_at = '2020-06-01T00:00:00.000Z'
          }
        },
      })
      const rec = recordWrites(db)
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
      expect(observed).toBe(true)
      expect(rec.mutations).toEqual([])
      expect(rec.rpcs).toEqual([])
    })

    it(`${c.name}: a claim lost to a finish that landed after the delegated read is idle for the timer, not a conflict`, async () => {
      const t = dueTurn()
      let reads = 0
      const db = makeDb(t, {
        afterSessionRead: (table) => {
          if (table !== 'uno_sessions' || ++reads !== 2) return
          // another request finishes the round after the delegated action read it and before its write
          t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
          t.uno_sessions[0].phase = 'finished'
        },
      })
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
    })

    it(`${c.name}: a version bumped on every attempt (the same overdue turn each time) exhausts the bounded retries as a conflict, never idle`, async () => {
      const t = dueTurn()
      let n = 0
      const db = makeDb(t, {
        afterSessionRead: (table) => {
          if (table !== 'uno_sessions') return
          t.uno_sessions[0].updated_at = `2026-01-01T00:00:${String(10 + ++n).padStart(2, '0')}.000Z`
        },
      })
      const rec = recordWrites(db)
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
      expect(rec.mutations).toEqual([])
      expect(rec.rpcs).toEqual([])
    })

    it(`${c.name}: a replacement turn on another seat whose deadline is already overdue is a conflict the timer retries, never idle`, async () => {
      const t = dueTurn()
      let reads = 0
      const db = makeDb(t, {
        afterSessionRead: (table) => {
          if (table !== 'uno_sessions' || ++reads !== 1) return
          t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
          t.uno_sessions[0].current_turn_index = 1
          t.uno_sessions[0].turn_deadline_at = '2020-06-01T00:00:00.000Z'
        },
      })
      const rec = recordWrites(db)
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
      expect(rec.mutations).toEqual([])
      expect(rec.rpcs).toEqual([])
    })

    it(`${c.name}: a fresh turn that hides an expired whole-game timer is a conflict the timer retries, never idle`, async () => {
      const t = dueTurn()
      let reads = 0
      let gameReads = 0
      const db = makeDb(t, {
        afterSessionRead: (table) => {
          if (table === 'games' && ++gameReads === 1) {
            // the round deadline passes after the timer's own read of the game (the timer saw it still running)
            Object.assign(t.games[0], { session_started_at: '2020-01-01T00:00:00.000Z', game_duration_seconds: 60 })
          }
          if (table !== 'uno_sessions' || ++reads !== 1) return
          t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
          t.uno_sessions[0].turn_deadline_at = '2999-01-01T00:00:00.000Z'
        },
      })
      const rec = recordWrites(db)
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
      expect(rec.mutations).toEqual([])
    })

    it(`${c.name}: a replacement turn on another seat that is not yet due stays idle`, async () => {
      const t = dueTurn()
      let reads = 0
      const db = makeDb(t, {
        afterSessionRead: (table) => {
          if (table !== 'uno_sessions' || ++reads !== 1) return
          t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
          t.uno_sessions[0].current_turn_index = 1
          t.uno_sessions[0].turn_deadline_at = '2999-01-01T00:00:00.000Z'
        },
      })
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
    })

    it(`${c.name}: with no move in between the same expiry does act (the guard is not a blanket refusal)`, async () => {
      const t = dueTurn()
      const db = makeDb(t)
      const rec = recordWrites(db)
      // the action must SUCCEED (not merely "not be skipped"): a refusal or an error would also differ from a skip
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({})
      expect(rec.rpcs.filter((r) => r.name === 'apply_uno_move' || r.name === 'finish_uno_session')).toHaveLength(1)
      // and its effect is persisted
      c.effect(t)
    })
  }
})

describe('review round fixes (6178630509): already-finished outcomes and unpayable penalties', () => {
  it('a delegated finishing play that finds the round finished by another request is idle, not a conflict', async () => {
    const t = going()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        // the delegated move's own read (the second) saw a live round; another request finishes it before the finish call
        if (table === 'uno_sessions' && ++reads === 2) t.uno_sessions[0].phase = 'finished'
      },
    })
    const rec = recordWrites(db)
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
    expect(finishCalls(rec)).toHaveLength(1)
  })

  it('No Mercy: a forced penalty that the empty deck cannot pay ends the round even when another seat could stack', async () => {
    const t = going({ uno_mode: 'no_mercy' })
    Object.assign(t.uno_sessions[0], {
      draw_pile: [],
      discard_pile: [],
      draw_penalty: 2,
      draw_penalty_kind: 'draw2',
      draw_stack_chain: 0,
    })
    t.uno_player_hands[1].cards = [{ id: 'B1', color: 'blue', kind: 'draw2' }]
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    expect(finishCalls(rec)).toHaveLength(1)
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('finished')
  })
})

describe('review round fixes: delegated expiry keeps database errors', () => {
  it('a failed hand read in the delegated move stays an error even when a competing finisher ended the round', async () => {
    const t = going()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    let handReads = 0
    let failNow = false
    const db = makeDb(t, {
      failSelect: (table) => {
        if (table !== 'uno_player_hands') return false
        failNow = ++handReads >= 2 // the poke's own read answers, the delegated move's reload fails
        if (failNow) t.uno_sessions[0].phase = 'finished' // and the round is finished before the phase reread
        return failNow
      },
    })
    const result = await processUnoExpireTurn(db.supabase, 'G')
    expect(result.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(result.skipped).toBeUndefined()
  })
})

describe('review round fixes: the game timer answers with the expiry outcome', () => {
  const timedTurn = () => {
    const t = going({ game_duration_seconds: 60 })
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    return t
  }

  it('a lost expiry claim that keeps losing is a conflict, a failed one an error, a committed one success', async () => {
    const lost = timedTurn()
    let n = 0
    const lostDb = makeDb(lost, {
      // every attempt loses its claim to a fresh version bump: the bounded retry gives up with a conflict
      afterSessionRead: (table) => {
        if (table === 'uno_sessions') lost.uno_sessions[0].updated_at = `2026-01-01T00:00:${String(10 + ++n)}.000Z`
      },
    })
    expect(await processUnoExpireTurn(lostDb.supabase, 'G')).toEqual({ skipped: true, conflict: true })
    expect(lost.uno_sessions[0].phase).toBe('playing')

    const failed = timedTurn()
    const failDb = makeDb(failed, { failRpc: (n) => n === 'finish_uno_session' })
    expect(await processUnoExpireTurn(failDb.supabase, 'G')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(failed.games[0].status).toBe('active')

    const won = timedTurn()
    expect(await processUnoExpireTurn(makeDb(won).supabase, 'G')).toEqual({})
    expect(won.games[0].status).toBe('finished')
  })

  it('a standalone UNO call that moves the version once between the read and the whole-game finish is retried here, not left active', async () => {
    const t = timedTurn()
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        // the call commits after the expiry's own read: the version moves, neither deadline does
        if (table === 'uno_sessions' && ++reads === 1) t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({})
    expect(t.games[0].status).toBe('finished')
    expect(t.uno_sessions[0].phase).toBe('finished')
  })

  it("a retry never acts on the NEXT round: a rematch started after the claim was lost answers a conflict, not B's overdue first turn", async () => {
    const t = timedTurn()
    let reads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions') return
        // 1: the first load. A standalone call then moves the version (a plain lost claim: same round), so the finish is lost.
        if (++reads === 1) t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
        // 2: the phase reread after the lost claim. Play Again + Start open round B (new start, not yet expired), whose first turn is already due.
        if (reads === 2) {
          t.games[0].session_started_at = new Date().toISOString()
          t.uno_sessions[0].updated_at = '2026-01-01T00:00:08.000Z'
          t.uno_sessions[0].turn_deadline_at = '2020-06-01T00:00:00.000Z'
        }
      },
    })
    const rec = recordWrites(db)
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true, conflict: true })
    expect(rec.mutations).toEqual([])
    expect(rec.rpcs.filter((r) => r.name === 'apply_uno_move')).toEqual([])
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it('a game finished by someone else in the meantime is idle (the round is over), not a conflict', async () => {
    const t = timedTurn()
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table === 'uno_sessions') t.uno_sessions[0].phase = 'finished'
      },
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
  })
})

describe('review round fixes: a move commits its hands with its session claim (no settle window is needed)', () => {
  // A non-finishing move used to publish its session version BEFORE its hand writes, so an expiry that read that window ranked
  // hands that predate the move (and a 3 s settle window narrowed it). apply_uno_move makes the version and the hands one
  // transaction: a version a reader sees always comes with its hands.
  const recent = () => {
    const t = going({ game_duration_seconds: 60 })
    t.uno_sessions[0].updated_at = new Date().toISOString()
    return t
  }
  const row = {
    id: 'G',
    status: 'active',
    session_started_at: '2020-01-01T00:00:00.000Z',
    game_duration_seconds: 60,
    sessions_played: 1,
    uno_team_mode: false,
    uno_mode: 'classic',
  } as unknown as Parameters<typeof finishExpiredUnoGame>[1]

  it('a draw is one apply_uno_move call and no direct row write, so no reader sees the new version with the old hand', async () => {
    const t = going()
    t.uno_sessions[0].draw_pile = [num('d1', 'blue', 7)]
    t.uno_sessions[0].discard_pile = []
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    expect(rec.trace).toEqual(['rpc:apply_uno_move'])
    expect(rec.mutations).toEqual([])
    const call = rec.rpcs[0].args
    expect(
      (call.p_hand_writes as { player_id: string; cards?: unknown[] }[]).find((w) => w.player_id === 'A')?.cards
    ).toHaveLength(2)
    expect(t.uno_player_hands[0].cards).toHaveLength(2)
  })

  it("an expiry right after a move ranks the move's hands at once (no refusal while the version is young)", async () => {
    const t = going()
    // A holds ONE point before the draw (it would win the expiry: C has 4) and 6 after it, so only the post-draw hand makes C
    // the winner: an expiry that ranked A's earlier hand would name A.
    t.uno_player_hands[0].cards = [num('A1', 'red', 1)]
    t.uno_sessions[0].draw_pile = [num('d1', 'blue', 5)]
    t.uno_sessions[0].discard_pile = []
    t.uno_sessions[0].top_card = num('top', 'green', 3)
    t.uno_sessions[0].required_color = 'green'
    const drawDb = makeDb(t)
    expect(await processUnoDraw(drawDb.supabase, 'G', 'A')).toEqual({})
    expect(t.uno_player_hands[0].cards).toHaveLength(2)
    // the round's time runs out right after the draw. The draw committed a version stamped at this very instant (a valid,
    // fresh timestamp, as the database writes it), so a settle window keyed on its age would refuse here.
    t.games[0].game_duration_seconds = 60
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:30.000Z'))
      t.uno_sessions[0].updated_at = new Date().toISOString()
      const db = makeDb(t)
      const rec = recordWrites(db)
      expect(await finishExpiredUnoGame(db.supabase, row)).toEqual({ won: true })
      expect(finishCalls(rec)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.uno_sessions[0].winner_player_id).toBe('C')
  })

  it('a move that finds an expired timer on a just-written session ends the round instead of refusing', async () => {
    // the clock is frozen from the fixture's stamp through the move, so the version stays fresh however slow the runner is
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:30.000Z'))
      const t = recent()
      t.uno_player_hands[0].cards = [num('A1', 'red', 5), num('A2', 'red', 9)]
      const db = makeDb(t)
      expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ error: "Time's up — the game has ended" })
      expect(t.uno_sessions[0].phase).toBe('finished')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('review round fixes (6170669852): lost claims, delegated expiry, 0-rotation credit, loader order', () => {
  describe('a colour choice that loses its claim is skipped (the route answers 409), writes no stats', () => {
    const pending = (pendingWild: string, extra: Record<string, unknown> = {}) => {
      const t = going(extra)
      Object.assign(t.uno_sessions[0], { phase: 'choose_color', pending_wild: pendingWild, draw_penalty: 0 })
      return t
    }
    it.each([
      ['draw6', { uno_mode: 'no_mercy' }],
      ['wild_color_roulette', { uno_mode: 'no_mercy' }],
      ['wild_draw4', { uno_wd4_challenge: true, uno_stacking: false }],
      ['wild_draw4', { uno_wd4_challenge: false, uno_stacking: true }],
      ['wild', {}],
    ])('%s %j', async (wildKind, extra) => {
      const lost = pending(wildKind, extra)
      const lostDb = lostClaim(lost)
      const rec = recordWrites(lostDb)
      expect(await processUnoChoose(lostDb.supabase, 'G', 'A', 'blue')).toEqual({ skipped: true })
      // the only write is the (lost) apply_uno_move claim: the stats ride in the same call, so a lost claim touches no row
      expect(rec.trace).toEqual(['rpc:apply_uno_move'])
      expect(rec.mutations).toEqual([])
      expect(lost.uno_sessions[0].phase).toBe('choose_color')
      expect((lost.uno_player_hands[0].stats as Record<string, number> | undefined)?.uno_color_changes).toBeUndefined()
      // a winning claim is still plain success and folds the chooser's stats
      const won = pending(wildKind, extra)
      const wonDb = makeDb(won)
      expect(await processUnoChoose(wonDb.supabase, 'G', 'A', 'blue')).toEqual({})
      expect(won.uno_sessions[0].phase).not.toBe('choose_color')
      // every success branch records the colour change on the chooser's row
      expect((won.uno_player_hands[0].stats as Record<string, number>).uno_color_changes).toBe(1)
    })
  })

  it("a colour choice whose chooser's hand a leave deleted (version unchanged) is a lost claim, not an applied move", async () => {
    // the leave's session read failed, so it removed A's hand without touching the session version: the choice still passes the
    // version check, and its REQUIRED stats credit would match no row. Nothing is committed and the turn is not handed on.
    const t = going()
    Object.assign(t.uno_sessions[0], { phase: 'choose_color', pending_wild: 'wild', draw_penalty: 0 })
    let removed = false
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions' || removed) return
        removed = true
        t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id !== 'A')
      },
    })
    const rec = recordWrites(db)
    expect(await processUnoChoose(db.supabase, 'G', 'A', 'blue')).toEqual({ skipped: true })
    expect(rec.rpcs.filter((c) => c.name === 'apply_uno_move')).toHaveLength(1)
    expect(rec.rpcs[0].args.p_hand_writes).toEqual([expect.objectContaining({ player_id: 'A', required: true })])
    expect(t.uno_sessions[0].phase).toBe('choose_color')
  })

  it('a delegated move that finds the round finished by another finisher is idle for the timer, not a conflict', async () => {
    const t = going()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    vi.useFakeTimers({ toFake: ['Date'] })
    Object.assign(t.games[0], { game_duration_seconds: 60, session_started_at: new Date().toISOString() })
    let gameReads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'games') return
        gameReads += 1
        // the poke read the timer as running; the delegated move sees it run out, and a competing finisher got there first
        if (gameReads === 2) {
          vi.setSystemTime(Date.now() + 120_000)
          t.uno_sessions[0].phase = 'finished'
        }
      },
    })
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
  })

  it('a 0 that rotates 25 cards onto a seat credits the mover with the knockout AND keeps the play stats', async () => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'first_out' })
    Object.assign(t.uno_sessions[0], {
      turn_order: ['A', 'B', 'C'],
      top_card: num('top', 'red', 3),
      draw_pile: [num('p1', 'blue', 1)],
      discard_pile: [],
    })
    t.players = t.players.filter((p) => ['A', 'B', 'C'].includes(p.id as string))
    t.uno_player_hands = t.uno_player_hands.filter((h) => ['A', 'B', 'C'].includes(h.player_id as string))
    // A plays the 0 and keeps 25 cards, which the rotation passes to B
    t.uno_player_hands[0].cards = [
      num('zero', 'red', 0),
      ...Array.from({ length: 25 }, (_, i) => num(`a${i}`, 'blue', 1)),
    ]
    const db = makeDb(t)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'zero')).toEqual({})
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['B'])
    const stats = t.uno_player_hands[0].stats as Record<string, number>
    expect(stats.uno_hs_knockouts).toBe(1)
    expect(Object.keys(stats).length).toBeGreaterThan(1)
  })

  // every card id sits in exactly one place (draw pile, discard pile, the top card or a hand) once a terminal path has finished
  const cardIds = (t: Tables) =>
    [
      t.uno_sessions[0].top_card as { id: string },
      ...((t.uno_sessions[0].draw_pile as { id: string }[]) ?? []),
      ...((t.uno_sessions[0].discard_pile as { id: string }[]) ?? []),
      ...t.uno_player_hands.flatMap((h) => (h.cards as { id: string }[]) ?? []),
    ]
      .map((c) => c.id)
      .sort()

  for (const penalised of [false, true]) {
    it(`a terminal 0 rotation conserves every card exactly once${penalised ? ' (a missed-UNO penalty drawn first)' : ''}`, async () => {
      const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing' })
      Object.assign(t.uno_sessions[0], {
        turn_order: ['A', 'B'],
        top_card: num('top', 'red', 3),
        draw_pile: [num('p1', 'blue', 1), num('p2', 'blue', 2), num('p3', 'blue', 3)],
        discard_pile: [],
        uno_pending_player: penalised ? 'B' : null,
        uno_called: false,
      })
      t.players = t.players.filter((p) => ['A', 'B'].includes(p.id as string))
      t.uno_player_hands = t.uno_player_hands.filter((h) => ['A', 'B'].includes(h.player_id as string))
      t.uno_player_hands[0].cards = [
        num('zero', 'red', 0),
        ...Array.from({ length: 25 }, (_, i) => num(`a${i}`, 'blue', 1)),
      ]
      t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
      const before = cardIds(t)
      const db = makeDb(t)
      expect(await processUnoPlay(db.supabase, 'G', 'A', 'zero')).toEqual({})
      expect(t.uno_sessions[0].phase).toBe('finished')
      expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['B'])
      expect(cardIds(t)).toEqual(before)
      // where the cards are: the penalty draws from the END of the pile (p3, p2) into B's hand, and the 0 rotation hands
      // B's hand to the surviving A; without the penalty the pile is untouched and A holds only B1
      const ids = (cards: unknown) => ((cards as { id: string }[]) ?? []).map((c) => c.id)
      const survivor = t.uno_player_hands.find((h) => h.player_id === 'A')!
      expect(ids(survivor.cards).sort()).toEqual(penalised ? ['B1', 'p2', 'p3'] : ['B1'])
      // (the knocked-out B's 25 cards return to the pile, so the pile is checked for these three cards only)
      const pile = ids(t.uno_sessions[0].draw_pile)
      expect(pile.filter((id) => ['p1', 'p2', 'p3'].includes(id)).sort()).toEqual(
        penalised ? ['p1'] : ['p1', 'p2', 'p3']
      )
    })
  }

  it('the loader reads the session BEFORE the hands (hands can only be as new as the version a finish claims)', async () => {
    const t = going()
    t.uno_sessions[0].turn_deadline_at = '2999-01-01T00:00:00.000Z'
    const db = makeDb(t)
    const realFrom = db.supabase.from.bind(db.supabase)
    let sessionDone = false
    let handsAskedFirst = false
    db.supabase.from = (table: string) => {
      if (table === 'uno_player_hands' && !sessionDone) handsAskedFirst = true
      const b = realFrom(table)
      if (table === 'uno_sessions') {
        const read = b.maybeSingle
        b.maybeSingle = async () => {
          // a slow session read: anything issued in parallel would overtake it
          await new Promise((r) => setTimeout(r, 5))
          const res = await read()
          sessionDone = true
          return res
        }
      }
      return b
    }
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
    expect(sessionDone).toBe(true)
    expect(handsAskedFirst).toBe(false)
  })
})

describe('every non-finishing move is ONE apply_uno_move call (the claim, the hands, the stats and the spectator flags)', () => {
  const mk = () => {
    const t = unoTables()
    t.uno_sessions[0].uno_pending_player = 'A'
    return t
  }

  it('processUnoCall: a failed stats read does not block the call (only the credit is skipped)', async () => {
    const t = mk()
    const db = makeDb(t, { failSelect: (tb) => tb === 'uno_player_hands' })
    expect(await processUnoCall(db.supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].uno_called).toBe(true)
    // no stats were written (nothing to overwrite a concurrent move's counters with)
    expect(t.uno_player_hands[0].stats ?? {}).toEqual({})
  })

  it('processUnoCall reports skipped when the claim loses, an error when the write fails, success otherwise', async () => {
    const lost = mk()
    expect(await processUnoCall(lostClaim(lost).supabase, 'G', 'A')).toEqual({ skipped: true })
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
    expect(okRec.trace).toEqual(['rpc:apply_uno_move'])
    expect(
      (okRec.rpcs[0].args.p_hand_writes as { player_id: string; stats?: Record<string, number> }[]).find(
        (w) => w.player_id === 'A'
      )?.stats?.uno_uno_calls
    ).toBe(1)
    expect((ok.uno_player_hands[0].stats as Record<string, number>).uno_uno_calls).toBe(1)
  })

  it('a stale session read can never restore older counters over a move that committed in between', async () => {
    const t = mk()
    t.uno_player_hands[0].stats = { uno_uno_calls: 0 }
    let raced = false
    const db = makeDb(t, {
      afterSessionRead: (tb) => {
        // after the call has READ its counters, a Jump-In commits new counters and a new version
        if (tb !== 'uno_player_hands' || raced) return
        raced = true
        t.uno_player_hands[0].stats = { uno_uno_calls: 0, uno_jump_ins: 1 }
        t.uno_sessions[0].updated_at = '2026-01-01T00:00:09.000Z'
      },
    })
    expect(await processUnoCall(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(t.uno_player_hands[0].stats).toEqual({ uno_uno_calls: 0, uno_jump_ins: 1 })
    expect(t.uno_sessions[0].uno_called).toBeUndefined()
  })

  it('a move asks the database to restart the turn timer; the UNO call keeps the running deadline and is the one best-effort stats write', async () => {
    const t = unoTables()
    t.games[0].timer_seconds = 30
    Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPass(db.supabase, 'G', 'A')).toEqual({})
    const move = rec.rpcs[0].args
    expect(move.p_restart_turn_timer).toBe(true)
    expect(move.p_session_patch).not.toHaveProperty('turn_deadline_at')
    expect(move.p_best_effort_stats).toBe(false)
    expect(t.uno_sessions[0].turn_deadline_at).toBeTruthy()
    const call = mk()
    const callDb = makeDb(call)
    const callRec = recordWrites(callDb)
    expect(await processUnoCall(callDb.supabase, 'G', 'A')).toEqual({})
    const callMove = callRec.rpcs[0].args
    expect(callMove.p_restart_turn_timer).toBe(false)
    expect(callMove.p_best_effort_stats).toBe(true)
    expect(callMove.p_session_patch).not.toHaveProperty('turn_deadline_at')
  })

  it('the automatic Colour Roulette pick keeps the observed version: a pick that landed after the overdue check is not overwritten', async () => {
    const roulette = () => {
      const t = unoTables()
      Object.assign(t.uno_sessions[0], {
        phase: 'color_roulette',
        color_roulette_player_id: 'A',
        required_color: 'blue',
      })
      t.uno_sessions[0].updated_at = 'v-after-pick'
      return t
    }
    const stale = roulette()
    const staleDb = makeDb(stale)
    const rec = recordWrites(staleDb)
    expect(await processUnoColorRoulette(staleDb.supabase, 'G', 'A', 'red', T0)).toEqual({ skipped: true, stale: true })
    expect(rec.rpcs).toEqual([])
    expect(stale.uno_sessions[0].required_color).toBe('blue')
    // the version the overdue check observed still matches: the automatic pick applies
    const fresh = roulette()
    fresh.uno_sessions[0].updated_at = T0
    expect(await processUnoColorRoulette(makeDb(fresh).supabase, 'G', 'A', 'red', T0)).toEqual({})
    expect(fresh.uno_sessions[0].required_color).toBe('red')
  })

  it('an untimed room still marks the handoff: the database decides the deadline (a timer set after the read gets one)', async () => {
    const t = unoTables()
    t.games[0].timer_seconds = 0
    Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' })
    const db = makeDb(t)
    const real = db.supabase.rpc
    db.supabase.rpc = (name: string, args: Record<string, unknown>) => {
      // the timer is switched on AFTER every read the app made: its settings snapshot says 0 while the database reads 30
      t.games[0].timer_seconds = 30
      return real(name, args)
    }
    const rec = recordWrites(db)
    expect(await processUnoPass(db.supabase, 'G', 'A')).toEqual({})
    expect(rec.rpcs[0].args.p_restart_turn_timer).toBe(true)
    expect(t.uno_sessions[0].turn_deadline_at).toBeTruthy()
  })

  it('a rejected payload (the function answers invalid) is an internal error, never a silent success', async () => {
    const t = unoTables()
    Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1', phase: 'playing' })
    const db = makeDb(t)
    const real = db.supabase.rpc
    db.supabase.rpc = () => Promise.resolve({ data: { status: 'invalid', reason: 'turn_index' }, error: null })
    expect(await processUnoPass(db.supabase, 'G', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    db.supabase.rpc = real
  })

  it('a move on a game Play Again reopened or cleared (waiting / no session) loses its claim: skipped, not a server error', async () => {
    for (const answer of [
      { status: 'invalid', reason: 'game_waiting' },
      { status: 'invalid', reason: 'session_missing' },
      { status: 'lost' },
    ]) {
      const t = unoTables()
      Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' })
      const db = makeDb(t)
      db.supabase.rpc = () => Promise.resolve({ data: answer, error: null })
      expect(await processUnoPass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    }
  })

  it('a move on a game that was ended otherwise (Admin End) loses its claim and writes nothing', async () => {
    const t = unoTables()
    t.games[0].status = 'finished'
    Object.assign(t.uno_sessions[0], { drawn_card_id: 'A1' })
    const before = JSON.stringify([t.uno_player_hands, t.uno_sessions])
    expect(await processUnoPass(makeDb(t).supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(JSON.stringify([t.uno_player_hands, t.uno_sessions])).toBe(before)
  })

  it("a Wild Draw Four challenge carries the loser's hand and the winner's stats in ONE call; a lost claim writes neither", async () => {
    const t = going({ uno_wd4_challenge: true, uno_stacking: false })
    Object.assign(t.uno_sessions[0], {
      phase: 'challenge_window',
      current_turn_index: 1,
      wd4_player_id: 'A',
      challenge_prev_color: 'red',
      draw_penalty: 4,
      draw_pile: [num('d1', 'green', 1), num('d2', 'green', 2), num('d3', 'green', 3), num('d4', 'green', 4)],
      discard_pile: [],
    })
    // A holds a red card: the bluff is caught
    t.uno_player_hands[0].cards = [num('A1', 'red', 5)]
    const lost = JSON.parse(JSON.stringify(t)) as Tables
    expect(await processUnoChallenge(lostClaim(lost).supabase, 'G', 'B', true)).toEqual({ skipped: true })
    expect(lost.uno_player_hands[0].cards).toHaveLength(1)
    expect(lost.uno_player_hands[1].stats ?? {}).toEqual({})
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoChallenge(db.supabase, 'G', 'B', true)).toEqual({})
    expect(rec.trace).toEqual(['rpc:apply_uno_move'])
    expect(t.uno_player_hands[0].cards).toHaveLength(5)
    expect((t.uno_player_hands[1].stats as Record<string, number>).uno_challenges_won).toBe(1)
  })
})

describe('more one-call move guarantees', () => {
  it('a play that empties the hand while others keep playing flags the out seat in the same call', async () => {
    const t = going({ game_duration_seconds: 600, session_started_at: new Date().toISOString() })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({})
    expect(rec.trace).toEqual(['rpc:apply_uno_move'])
    expect(rec.rpcs[0].args.p_spectator_ids).toEqual(['A'])
    expect(t.players[0].spectator).toBe(true)
    expect(t.uno_sessions[0].phase).toBe('playing')
  })

  it("a forced draw carries the penalty setter's stats and the missed-UNO penalty hand in the same call", async () => {
    const t = going({ uno_mode: 'no_mercy' })
    Object.assign(t.uno_sessions[0], {
      draw_penalty: 2,
      draw_penalty_kind: 'draw2',
      last_play_player_id: 'B',
      draw_pile: [
        num('p1', 'blue', 1),
        num('p2', 'blue', 2),
        num('p3', 'blue', 3),
        num('p4', 'blue', 4),
        num('p5', 'blue', 5),
      ],
      discard_pile: [],
      uno_pending_player: 'C',
      uno_called: false,
    })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    expect(rec.trace).toEqual(['rpc:apply_uno_move'])
    expect((t.uno_player_hands[1].stats as Record<string, number>).uno_hs_max_stack_sent).toBe(2)
    expect(t.uno_player_hands[2].cards).toHaveLength(3)
    expect(t.uno_player_hands[0].cards).toHaveLength(3)
  })

  it('a failed Wild Draw Four challenge credits the survivor in the same call', async () => {
    const t = going({ uno_wd4_challenge: true, uno_stacking: false, uno_wd4_challenge_penalty: 6 })
    Object.assign(t.uno_sessions[0], {
      phase: 'challenge_window',
      current_turn_index: 1,
      wd4_player_id: 'A',
      challenge_prev_color: 'green',
      draw_penalty: 4,
      draw_pile: Array.from({ length: 8 }, (_, i) => num(`d${i}`, 'green', 1)),
      discard_pile: [],
    })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoChallenge(db.supabase, 'G', 'B', true)).toEqual({})
    expect(rec.trace).toEqual(['rpc:apply_uno_move'])
    expect((t.uno_player_hands[0].stats as Record<string, number>).uno_bluff_survived).toBe(1)
    expect((t.uno_player_hands[1].cards as unknown[]).length).toBeGreaterThan(1)
  })

  it('a knockout credit goes only to a seat still in the round (a departed caster is not credited, the knockout still commits)', async () => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'first_out' })
    Object.assign(t.uno_sessions[0], {
      // the departed setter B sits after C: the turn goes to a seat that can act (the database refuses a handoff to a departed one)
      turn_order: ['A', 'C', 'B'],
      phase: 'color_roulette',
      color_roulette_player_id: 'A',
      color_roulette_reveals: 3,
      required_color: 'blue',
      pending_wild: 'wild_color_roulette',
      draw_pile: [num('p1', 'green', 1), num('hit', 'blue', 5)],
      discard_pile: [],
      last_play_player_id: 'B',
      left_player_ids: ['B'],
    })
    t.players = t.players.filter((p) => ['A', 'B', 'C'].includes(p.id as string))
    t.uno_player_hands = t.uno_player_hands.filter((h) => ['A', 'B', 'C'].includes(h.player_id as string))
    t.uno_player_hands[0].cards = Array.from({ length: 24 }, (_, i) => num(`a${i}`, 'blue', 1))
    const db = makeDb(t)
    expect(await processUnoDraw(db.supabase, 'G', 'A')).toEqual({})
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual(['A'])
    expect((t.uno_player_hands[1].stats as Record<string, number> | undefined)?.uno_hs_knockouts).toBeUndefined()
    expect(t.uno_sessions[0].current_turn_index).toBe(1)
  })

  it('a Team-Up continue sends no caller deadline: the database stamps it', async () => {
    const t = going({ uno_team_mode: true, timer_seconds: 30 })
    Object.assign(t.uno_sessions[0], {
      phase: 'team_leave_decision',
      team_decider_id: 'A',
      left_player_ids: ['C'],
      turn_deadline_at: null,
    })
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoTeamLeaveDecision(db.supabase, 'G', 'A', 'continue')).toEqual({})
    const args = rec.rpcs.find((c) => c.name === 'apply_uno_move')!.args
    expect(args.p_session_patch).not.toHaveProperty('turn_deadline_at')
    expect(args.p_restart_turn_timer).toBe(true)
    expect(t.uno_sessions[0].turn_deadline_at).toBeTruthy()
    // the resume never rewrites the departure markers (the real RPC rejects a changed list as `departures_changed`)
    expect(t.uno_sessions[0].left_player_ids).toEqual(['C'])
    // ... nor the rotation: the departed seat C keeps its place (a [A, B, D] resume would be `rotation_changed`)
    expect(t.uno_sessions[0].turn_order).toEqual(['A', 'B', 'C', 'D'])
  })

  it('processUnoCall: a failed session read is an error, not "Session not found"', async () => {
    const t = unoTables()
    const db = makeDb(t, { failSelect: (tb) => tb === 'uno_sessions' })
    expect(await processUnoCall(db.supabase, 'G', 'A')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })
})

describe('loadGameState: a failed players read stops the move instead of publishing placeholder names', () => {
  it('a play whose players read fails answers an internal error and writes nothing', async () => {
    const t = going()
    const before = structuredClone(t)
    const db = makeDb(t, { failSelect: (table) => table === 'players' })
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'A', 'A1')).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(rec.mutations).toEqual([])
    expect(rec.rpcs).toEqual([])
    expect(t).toEqual(before)
  })
})

describe('review round fixes (6189954766): a knockout that does not end the round leaves a living seat on turn', () => {
  // Three seats, last standing, timers off: if a move left the turn on a seat it just knocked out, nobody could act.
  type Card = { id: string }
  const seats = ['A', 'B', 'C']
  const base = (extra: Record<string, unknown> = {}) => {
    const t = going({ uno_mode: 'no_mercy', uno_no_mercy_win: 'last_standing', ...extra })
    Object.assign(t.uno_sessions[0], {
      turn_order: seats,
      current_turn_index: 0,
      direction: 1,
      top_card: num('top', 'red', 3),
      required_color: null,
      draw_pile: [num('p1', 'green', 1)],
      discard_pile: [],
      eliminated_player_ids: [],
      last_play_player_id: 'B',
    })
    t.players = t.players.filter((p) => seats.includes(p.id as string))
    t.uno_player_hands = t.uno_player_hands.filter((h) => seats.includes(h.player_id as string))
    t.uno_player_hands[0].cards = [num('A1', 'red', 5)]
    t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
    t.uno_player_hands[2].cards = [num('C1', 'blue', 4)]
    return t
  }
  const many = (prefix: string, n: number, color: 'red' | 'blue' = 'blue') =>
    Array.from({ length: n }, (_, i) => num(`${prefix}${i}`, color, 1))
  const allIds = (t: Tables) =>
    [
      t.uno_sessions[0].top_card as Card,
      ...((t.uno_sessions[0].draw_pile as Card[]) ?? []),
      ...((t.uno_sessions[0].discard_pile as Card[]) ?? []),
      ...t.uno_player_hands.flatMap((h) => (h.cards as Card[]) ?? []),
    ]
      .map((c) => c.id)
      .sort()
  /** The round goes on, someone living and holding cards is on turn, and no knocked-out seat has any card or any pending role. */
  const expectLiveTurn = (t: Tables, knocked: string[]) => {
    const s = t.uno_sessions[0]
    expect(s.phase).not.toBe('finished')
    expect(s.eliminated_player_ids).toEqual(knocked)
    const onTurn = (s.turn_order as string[])[s.current_turn_index as number]
    expect(knocked).not.toContain(onTurn)
    expect((t.uno_player_hands.find((h) => h.player_id === onTurn)?.cards as Card[]).length).toBeGreaterThan(0)
    for (const k of knocked) expect(t.uno_player_hands.find((h) => h.player_id === k)?.cards).toEqual([])
    if (s.phase === 'color_roulette') expect(knocked).not.toContain(s.color_roulette_player_id)
    expect(knocked).not.toContain(s.uno_pending_player)
    expect(t.games[0].status).toBe('active')
    return onTurn
  }

  it('a 0 whose rotation knocks out the next seat hands the turn to the one after it', async () => {
    const t = base({ uno_zero_seven: true })
    t.uno_player_hands[0].cards = [num('zero', 'red', 0), ...many('a', 25)]
    const before = allIds(t)
    expect(await processUnoPlay(makeDb(t).supabase, 'G', 'A', 'zero')).toEqual({})
    expect(expectLiveTurn(t, ['B'])).toBe('C')
    expect(allIds(t)).toEqual(before)
  })

  it("a 0 whose rotation knocks out the next seat announces only the living seat's turn", async () => {
    const t = base({ uno_zero_seven: true })
    t.uno_player_hands[0].cards = [num('zero', 'red', 0), ...many('a', 25)]
    expect(await processUnoPlay(makeDb(t).supabase, 'G', 'A', 'zero')).toEqual({})
    const msg = t.uno_sessions[0].status_message as string
    expect(msg).toContain('knocked out')
    expect(msg).not.toMatch(/\bB's turn/)
    expect(msg).toMatch(/C's turn$/)
    expect(msg.match(/'s turn/g)).toHaveLength(1)
  })

  it("a 7 swap whose knockout moves the turn announces only the living seat's turn", async () => {
    const t = base({ uno_zero_seven: true })
    Object.assign(t.uno_sessions[0], { phase: 'swap_target', last_play_player_id: 'A' })
    t.uno_player_hands[0].cards = many('a', 25)
    t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
    expect(await processUnoSwap(makeDb(t).supabase, 'G', 'A', 'B')).toEqual({})
    const msg = t.uno_sessions[0].status_message as string
    expect(msg).not.toMatch(/\bB's turn/)
    expect(msg).toMatch(/C's turn$/)
    expect(msg.match(/'s turn/g)).toHaveLength(1)
  })

  it('Jump-In is off in No Mercy, so it can never knock a seat out', async () => {
    const t = base({ uno_zero_seven: true, uno_jump_in: true })
    t.uno_sessions[0].top_card = num('top', 'red', 0)
    t.uno_player_hands[2].cards = [num('zero', 'red', 0), ...many('c', 25)]
    expect(await processUnoJumpIn(makeDb(t).supabase, 'G', 'C', 'zero')).toEqual({
      error: 'Jump-In is off for this game',
    })
    expect(t.uno_sessions[0].eliminated_player_ids).toEqual([])
  })

  it('a 7 swap that hands the next seat 25 cards knocks it out and skips it', async () => {
    const t = base({ uno_zero_seven: true })
    Object.assign(t.uno_sessions[0], { phase: 'swap_target', last_play_player_id: 'A' })
    t.uno_player_hands[0].cards = many('a', 25)
    t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
    const before = allIds(t)
    expect(await processUnoSwap(makeDb(t).supabase, 'G', 'A', 'B')).toEqual({})
    expect(expectLiveTurn(t, ['B'])).toBe('C')
    expect(t.uno_sessions[0].phase).toBe('playing')
    expect(allIds(t)).toEqual(before)
  })

  it('a voluntary draw whose playable last card knocks the drawer out passes the turn (the kept draw is dropped)', async () => {
    const t = base()
    t.uno_player_hands[0].cards = many('a', 24)
    t.uno_sessions[0].draw_pile = [num('p1', 'red', 1)]
    const before = allIds(t)
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(expectLiveTurn(t, ['A'])).toBe('B')
    expect(t.uno_sessions[0].drawn_card_id).toBeNull()
    expect(allIds(t)).toEqual(before)
  })

  it('a forced draw that knocks the drawer out lands on a living seat', async () => {
    const t = base()
    Object.assign(t.uno_sessions[0], { draw_penalty: 2, draw_penalty_kind: 'draw2' })
    t.uno_player_hands[0].cards = many('a', 24)
    t.uno_sessions[0].draw_pile = [num('p1', 'blue', 1), num('p2', 'blue', 2)]
    const before = allIds(t)
    expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
    expect(expectLiveTurn(t, ['A'])).toBe('B')
    expect(allIds(t)).toEqual(before)
  })

  describe('Colour Roulette', () => {
    const roulette = (reveal: Card) => {
      const t = base()
      Object.assign(t.uno_sessions[0], {
        phase: 'color_roulette',
        color_roulette_player_id: 'A',
        color_roulette_reveals: 2,
        required_color: 'blue',
        pending_wild: 'wild_color_roulette',
        draw_pile: [num('p1', 'green', 1), reveal],
      })
      t.uno_player_hands[0].cards = many('a', 24)
      return t
    }
    it('a non-matching reveal that knocks the target out closes the Roulette and moves on', async () => {
      const t = roulette(num('miss', 'red', 5))
      const before = allIds(t)
      expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
      expect(expectLiveTurn(t, ['A'])).toBe('B')
      expect(t.uno_sessions[0]).toMatchObject({
        phase: 'playing',
        pending_wild: null,
        color_roulette_player_id: null,
        color_roulette_reveals: null,
        required_color: 'blue',
      })
      expect(allIds(t)).toEqual(before)
    })
    it('a matching reveal that knocks the target out still lands on a living seat', async () => {
      const t = roulette(num('hit', 'blue', 5))
      const before = allIds(t)
      expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
      expect(expectLiveTurn(t, ['A'])).toBe('B')
      expect(allIds(t)).toEqual(before)
    })
    it('a non-matching reveal the target survives keeps the Roulette open on the same seat', async () => {
      const t = roulette(num('miss', 'red', 5))
      t.uno_player_hands[0].cards = many('a', 10)
      expect(await processUnoDraw(makeDb(t).supabase, 'G', 'A')).toEqual({})
      expect(t.uno_sessions[0]).toMatchObject({
        phase: 'color_roulette',
        color_roulette_player_id: 'A',
        current_turn_index: 0,
      })
    })
  })

  it('a turn expiry whose delegated draw knocks the drawer out lands on a living seat (a timed room)', async () => {
    const t = base({ timer_seconds: 30 })
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    t.uno_player_hands[0].cards = many('a', 24)
    t.uno_sessions[0].draw_pile = [num('p1', 'red', 1)]
    const before = allIds(t)
    expect(await processUnoExpireTurn(makeDb(t).supabase, 'G')).toEqual({})
    expect(expectLiveTurn(t, ['A'])).toBe('B')
    expect(allIds(t)).toEqual(before)
  })

  it("a knockout keeps the survivor's pending UNO call (the swap leaves A with B's single card)", async () => {
    const t = base({ uno_zero_seven: true })
    t.uno_sessions[0].phase = 'swap_target'
    t.uno_sessions[0].last_play_player_id = 'A'
    t.uno_player_hands[0].cards = many('a', 25)
    t.uno_player_hands[1].cards = [num('B1', 'blue', 9)]
    expect(await processUnoSwap(makeDb(t).supabase, 'G', 'A', 'B')).toEqual({})
    // A now holds B1 alone and owes the call: the survivor keeps it while B (knocked out) owes none
    expect(t.uno_sessions[0].uno_pending_player).toBe('A')
    expectLiveTurn(t, ['B'])
  })
  it('the round still finishes when the first player out has left: the award goes to the next finisher still seated', async () => {
    const t = going()
    Object.assign(t.uno_sessions[0], {
      turn_order: ['A', 'B', 'C', 'D'],
      current_turn_index: 2,
      finish_order: ['A', 'B'],
      draw_pile: [num('p1', 'green', 1)],
      discard_pile: [],
    })
    // A went out first and then left (the hand row is gone, the placement stays); B went out second
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id !== 'A')
    t.uno_player_hands[0].cards = []
    t.uno_player_hands[1].cards = [num('C1', 'red', 4)]
    t.uno_player_hands[2].cards = [num('D1', 'blue', 6), num('D2', 'blue', 7)]
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoPlay(db.supabase, 'G', 'C', 'C1')).toEqual({})
    const [call] = finishCalls(rec)
    expect(call.args.p_session_patch).toMatchObject({ winner_player_id: 'A' })
    expect(call.args.p_series).toEqual({ winner_id: 'B', points: 13 })
    expect(t.uno_sessions[0].phase).toBe('finished')
    expect(t.games[0].uno_series_scores).toEqual({ B: 13 })
  })
})

describe('the apply_uno_move fake mirrors the next-seat-has-hand rule', () => {
  const move = (t: Tables, patch: Record<string, unknown>, writes: Record<string, unknown>[]) =>
    makeDb(t).supabase.rpc('apply_uno_move', {
      p_game_id: 'G',
      p_expected_updated_at: t.uno_sessions[0].updated_at,
      p_session_patch: patch,
      p_hand_writes: writes,
      p_spectator_ids: null,
    })

  it('rejects a handoff to a seat the same move empties, and writes nothing', async () => {
    const t = going()
    const before = JSON.stringify(t)
    const { data } = await move(t, { current_turn_index: 1 }, [{ player_id: 'B', cards: [] }])
    expect(data).toEqual({ status: 'invalid', reason: 'turn_seat_without_hand' })
    expect(JSON.stringify(t)).toBe(before)
  })

  it('rejects a handoff to a departed seat that still holds a hand row, but not a stats-only call that keeps the turn', async () => {
    const t = going()
    t.uno_sessions[0].left_player_ids = ['B']
    const before = JSON.stringify(t)
    const { data } = await move(t, { current_turn_index: 1 }, [])
    expect(data).toEqual({ status: 'invalid', reason: 'turn_seat_departed' })
    expect(JSON.stringify(t)).toBe(before)
    expect((await move(t, { uno_called: true }, [{ player_id: 'A', stats: { uno_uno_calls: 1 } }])).data).toEqual({
      status: 'applied',
    })
  })

  it('rejects a changed rotation (a departed seat dropped from turn_order), and writes nothing; an unchanged or omitted one is a normal move', async () => {
    const t = going()
    const before = JSON.stringify(t)
    const { data } = await move(t, { turn_order: ['A', 'B', 'D'] }, [])
    expect(data).toEqual({ status: 'invalid', reason: 'rotation_changed' })
    expect(JSON.stringify(t)).toBe(before)
    expect((await move(t, { turn_order: ['A', 'B', 'C', 'D'], uno_called: true }, [])).data).toEqual({
      status: 'applied',
    })
    expect((await move(t, { uno_called: false }, [])).data).toEqual({ status: 'applied' })
  })

  it('applies a handoff to a seat that holds cards, and a stats-only call that leaves the turn alone', async () => {
    const t = going()
    expect((await move(t, { current_turn_index: 1 }, [{ player_id: 'A', cards: [] }])).data).toEqual({
      status: 'applied',
    })
    const u = going()
    u.uno_player_hands[0].cards = []
    expect((await move(u, { uno_called: true }, [{ player_id: 'A', stats: {} }])).data).toEqual({ status: 'applied' })
  })
})

// Review thread audit (routes may report success after a lost claim): EVERY UNO processor, in every branch family that
// writes, answers `{ skipped: true }` (the route answers 409 and sends no notification) when its claim is lost, and never `{}`
// (success) and never an error. A lost claim writes only the lost RPC (no direct write, no stats).
describe('every UNO processor reports a lost claim as skipped, never as success', () => {
  const drawPile = () => Array.from({ length: 12 }, (_, i) => num(`p${i}`, 'green', (i % 9) + 1))
  const base = (extra: Record<string, unknown> = {}, session: Record<string, unknown> = {}) => {
    const t = going(extra)
    Object.assign(t.uno_sessions[0], { draw_pile: drawPile(), discard_pile: [], ...session })
    return t
  }
  type Result = { error?: string; skipped?: boolean }
  const cases: [string, () => Tables, (db: ReturnType<typeof makeDb>) => Promise<Result>][] = [
    [
      'play (the round goes on)',
      () => {
        const t = base()
        t.uno_player_hands[0].cards = [num('A1', 'red', 5), num('A2', 'blue', 7)]
        return t
      },
      (db) => processUnoPlay(db.supabase, 'G', 'A', 'A1'),
    ],
    ['play (the last card)', () => base(), (db) => processUnoPlay(db.supabase, 'G', 'A', 'A1')],
    [
      'play (a Draw Two with a draw penalty landing on the next seat)',
      () => {
        const t = base()
        t.uno_player_hands[0].cards = [{ ...num('A1', 'red', 0), kind: 'draw2' }, num('A2', 'blue', 7)]
        return t
      },
      (db) => processUnoPlay(db.supabase, 'G', 'A', 'A1'),
    ],
    [
      'jump-in',
      () => {
        const t = base({ uno_jump_in: true })
        t.uno_player_hands[1].cards = [num('B1', 'red', 3), num('B2', 'blue', 7)]
        return t
      },
      (db) => processUnoJumpIn(db.supabase, 'G', 'B', 'B1'),
    ],
    [
      'play-multi',
      () => {
        const t = base({ uno_multi_play_mode: 'same_number' })
        t.uno_player_hands[0].cards = [num('A1', 'red', 5), num('A2', 'blue', 5), num('A3', 'blue', 7)]
        return t
      },
      (db) => processUnoPlayMulti(db.supabase, 'G', 'A', ['A1', 'A2']),
    ],
    ['draw', () => base(), (db) => processUnoDraw(db.supabase, 'G', 'A')],
    ['pass', () => base({}, { drawn_card_id: 'A1' }), (db) => processUnoPass(db.supabase, 'G', 'A')],
    [
      'challenge',
      () =>
        base(
          { uno_wd4_challenge: true, uno_stacking: false },
          {
            phase: 'challenge_window',
            current_turn_index: 1,
            wd4_player_id: 'A',
            challenge_prev_color: 'red',
            draw_penalty: 4,
            top_card: num('top', 'red', 3),
          }
        ),
      (db) => processUnoChallenge(db.supabase, 'G', 'B', true),
    ],
    [
      'choose (Wild colour)',
      () => base({}, { phase: 'choose_color', pending_wild: 'wild', draw_penalty: 0 }),
      (db) => processUnoChoose(db.supabase, 'G', 'A', 'blue'),
    ],
    [
      'choose (Colour Roulette)',
      () =>
        base({ uno_mode: 'no_mercy' }, { phase: 'choose_color', pending_wild: 'wild_color_roulette', draw_penalty: 0 }),
      (db) => processUnoChoose(db.supabase, 'G', 'A', 'blue'),
    ],
    [
      // the LIVE Colour Roulette pick (the target names the colour), not the fallback above that opens the Roulette
      'choose (live Colour Roulette pick)',
      () =>
        base(
          { uno_mode: 'no_mercy' },
          { phase: 'color_roulette', color_roulette_player_id: 'A', pending_wild: null, draw_penalty: 0 }
        ),
      // processUnoChoose dispatches here after its own load (which would consume the injected race), so the pick is driven directly
      (db) => processUnoColorRoulette(db.supabase, 'G', 'A', 'blue'),
    ],
    [
      'choose (Draw Six, No Mercy)',
      () => base({ uno_mode: 'no_mercy' }, { phase: 'choose_color', pending_wild: 'draw6', draw_penalty: 0 }),
      (db) => processUnoChoose(db.supabase, 'G', 'A', 'blue'),
    ],
    [
      'choose (Wild Draw Four challenge window)',
      () =>
        base(
          { uno_wd4_challenge: true, uno_stacking: false },
          { phase: 'choose_color', pending_wild: 'wild_draw4', draw_penalty: 0 }
        ),
      (db) => processUnoChoose(db.supabase, 'G', 'A', 'blue'),
    ],
    ['swap', () => base({}, { phase: 'swap_target' }), (db) => processUnoSwap(db.supabase, 'G', 'A', 'B')],
    ['call-uno', () => base({}, { uno_pending_player: 'A' }), (db) => processUnoCall(db.supabase, 'G', 'A')],
    [
      'team-leave (continue)',
      () => base({ uno_team_mode: true }, { phase: 'team_leave_decision', team_decider_id: 'A' }),
      (db) => processUnoTeamLeaveDecision(db.supabase, 'G', 'A', 'continue'),
    ],
    [
      'team-leave (forfeit)',
      () => base({ uno_team_mode: true }, { phase: 'team_leave_decision', team_decider_id: 'A' }),
      (db) => processUnoTeamLeaveDecision(db.supabase, 'G', 'A', 'forfeit'),
    ],
    [
      'expire-turn (a due turn)',
      () => base({}, { turn_deadline_at: '2020-01-01T00:00:00.000Z' }),
      (db) => processUnoExpireTurn(db.supabase, 'G'),
    ],
    [
      'expire-turn (nobody left to move)',
      () => {
        const t = base({}, { turn_deadline_at: '2020-01-01T00:00:00.000Z' })
        for (const h of t.uno_player_hands) h.cards = []
        return t
      },
      (db) => processUnoExpireTurn(db.supabase, 'G'),
    ],
  ]

  it.each(cases)('%s', async (_name, world, act) => {
    const t = world()
    // an expiry of a due turn that loses to a deadline-preserving bump retries itself (covered in its own tests), so its
    // lost claim is one that keeps happening: every read sees a newer version
    let n = 0
    const db =
      _name === 'expire-turn (a due turn)'
        ? makeDb(t, {
            afterSessionRead: (table) => {
              if (table === 'uno_sessions') t.uno_sessions[0].updated_at = `2026-01-01T00:01:${String(10 + ++n)}.000Z`
            },
          })
        : lostClaim(t)
    const rec = recordWrites(db)
    const result = await act(db)
    expect(result.error).toBeUndefined()
    expect(result.skipped).toBe(true)
    expect(result).not.toEqual({})
    // a lost claim writes only the (lost) RPC: no direct write, no stats, no flip
    expect(rec.mutations).toEqual([])
    expect(t.games[0].status).toBe('active')
    expect(t.uno_sessions[0].phase).not.toBe('finished')
  })

  // The generic case above would also pass if the processor skipped BEFORE submitting anything. An eligible Jump-In must reach the
  // RPC with the version it read, and only the database reports the claim lost.
  it('an eligible jump-in submits the stale version to apply_uno_move (the loss comes from the RPC)', async () => {
    const t = base({ uno_jump_in: true })
    t.uno_player_hands[1].cards = [num('B1', 'red', 3), num('B2', 'blue', 7)]
    const t0 = t.uno_sessions[0].updated_at
    const db = lostClaim(t)
    const rec = recordWrites(db)
    expect(await processUnoJumpIn(db.supabase, 'G', 'B', 'B1')).toEqual({ skipped: true })
    const moves = rec.rpcs.filter((c) => c.name === 'apply_uno_move')
    expect(moves).toHaveLength(1)
    expect(moves[0].args.p_expected_updated_at).toBe(t0)
    expect(t.uno_sessions[0].updated_at).not.toBe(t0)
  })

  // The image can go live before migration 20261204000000: every processor answers the retryable "database is updating" line
  // (the routes map it to 503), never the generic internal error (500), never a lost claim (409), never a success.
  it.each(cases)(
    '%s: a missing apply_uno_move / finish_uno_session is the retryable DB_UPDATING error',
    async (_name, world, act) => {
      const t = world()
      const db = makeDb(t, { missingRpc: true })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const result = await act(db)
      expect(result.error).toBe(DB_UPDATING_MESSAGE)
      expect(result.skipped).toBeUndefined()
      expect(t.games[0].status).toBe('active')
    }
  )

  it('the game timer finish (expire-uno) against a database without finish_uno_session is the retryable error', async () => {
    const t = base()
    Object.assign(t.games[0], { game_duration_seconds: 60, session_started_at: '2020-01-01T00:00:00.000Z' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await finishExpiredUnoGame(makeDb(t, { missingRpc: true }).supabase, {
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      game_duration_seconds: 60,
      uno_team_mode: false,
      sessions_played: 1,
    } as never)
    expect(result.error).toBe(DB_UPDATING_MESSAGE)
    expect(result.won).toBe(false)
  })

  it('the live Colour Roulette pick through processUnoChoose: a claim lost inside the helper is skipped, never success', async () => {
    const t = base(
      { uno_mode: 'no_mercy' },
      { phase: 'color_roulette', color_roulette_player_id: 'A', pending_wild: null, draw_penalty: 0 }
    )
    // processUnoChoose's own load is session read 1 and dispatches to the helper, whose load is read 2: the version bump
    // lands right after that second read, so the helper's claim is the one that loses
    let sessionReads = 0
    const db = makeDb(t, {
      afterSessionRead: (table) => {
        if (table !== 'uno_sessions') return
        if (++sessionReads === 2) t.uno_sessions[0].updated_at = '2026-01-01T00:00:07.000Z'
      },
    })
    const rec = recordWrites(db)
    expect(await processUnoChoose(db.supabase, 'G', 'A', 'blue')).toEqual({ skipped: true })
    expect(sessionReads).toBe(2)
    expect(rec.mutations).toEqual([])
    expect(t.uno_sessions[0].required_color).toBeFalsy()
  })

  it('the table covers every action processor the routes call', () => {
    const covered = cases.map(([name]) => name.split(' ')[0])
    for (const route of [
      'play',
      'jump-in',
      'play-multi',
      'draw',
      'pass',
      'challenge',
      'choose',
      'swap',
      'call-uno',
      'team-leave',
      'expire-turn',
    ]) {
      expect(covered).toContain(route)
    }
  })

  it('the game timer finish (expire-uno) that loses its claim is a lost finish, never a won one', async () => {
    const t = base()
    Object.assign(t.games[0], { game_duration_seconds: 60, session_started_at: '2020-01-01T00:00:00.000Z' })
    const db = lostClaim(t)
    const result = await finishExpiredUnoGame(db.supabase, {
      id: 'G',
      status: 'active',
      session_started_at: '2020-01-01T00:00:00.000Z',
      game_duration_seconds: 60,
      uno_team_mode: false,
      sessions_played: 1,
    } as never)
    expect(result.error).toBeUndefined()
    expect(result.won).toBe(false)
    expect(t.games[0].status).toBe('active')
  })
})

describe('review 6257168109: swaps with a departed seat, an overdue Colour Roulette, the move fake', () => {
  const swapping = () => {
    const t = going({ uno_team_mode: true })
    Object.assign(t.uno_sessions[0], {
      phase: 'swap_target',
      last_play_player_id: 'A',
      // B departed (the marker is recorded before the hand delete): B's hand row is still visible
      left_player_ids: ['B'],
    })
    return t
  }

  it('a swap with a departed seat that still shows a hand is refused and writes nothing', async () => {
    const t = swapping()
    const db = makeDb(t)
    const rec = recordWrites(db)
    const r = await processUnoSwap(db.supabase, 'G', 'A', 'B')
    expect(r.error).toBe('That player has left the game')
    expect(rec.rpcs).toEqual([])
    expect(t.uno_player_hands[0].cards).toEqual([num('A1', 'red', 5)])
  })

  it('the timeout swap picks a seated target, never the departed seat ahead of it in the rotation', async () => {
    const t = swapping()
    t.uno_sessions[0].turn_deadline_at = '2020-01-01T00:00:00.000Z'
    const db = makeDb(t)
    const rec = recordWrites(db)
    expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({})
    const move = rec.rpcs.find((c) => c.name === 'apply_uno_move')!
    const writes = move.args.p_hand_writes as { player_id: string }[]
    expect(writes.map((w) => w.player_id).sort()).toEqual(['A', 'C'])
  })

  describe('an overdue Colour Roulette is resolved by the expiry, not refused as ordinary play', () => {
    const overdue = (extra: Record<string, unknown>) => {
      const t = going()
      Object.assign(t.uno_sessions[0], {
        phase: 'color_roulette',
        color_roulette_player_id: 'A',
        color_roulette_reveals: 0,
        pending_wild: 'wild_color_roulette',
        top_card: { id: 'wr', color: 'wild', kind: 'wild_color_roulette' },
        required_color: null,
        draw_pile: [num('p1', 'green', 1), num('p2', 'blue', 2)],
        discard_pile: [],
        last_play_player_id: 'D',
        turn_deadline_at: '2020-01-01T00:00:00.000Z',
        ...extra,
      })
      return t
    }

    it('no colour yet: the expiry picks one (it does not play a card onto the wild)', async () => {
      const t = overdue({})
      const db = makeDb(t)
      const rec = recordWrites(db)
      expect(await processUnoExpireTurn(db.supabase, 'G')).toEqual({})
      expect(t.uno_sessions[0].phase).toBe('color_roulette')
      expect(t.uno_sessions[0].required_color).toBe('red')
      expect(t.uno_player_hands[0].cards).toEqual([num('A1', 'red', 5)])
      expect(
        rec.rpcs.filter((c) => c.name === 'apply_uno_move' || c.name === 'finish_uno_session').length
      ).toBeLessThanOrEqual(1)
    })

    it('a colour set: the expiry reveals one card for the target', async () => {
      const t = overdue({ required_color: 'blue' })
      expect(await processUnoExpireTurn(makeDb(t).supabase, 'G')).toEqual({})
      // the last pile card (blue) matches: the roulette resolves and the target took it
      expect(t.uno_sessions[0].phase).toBe('playing')
      expect((t.uno_player_hands[0].cards as unknown[]).length).toBe(2)
    })
  })

  describe('the apply_uno_move fake judges the resulting elimination list and cards writes', () => {
    const call = (t: Tables, args: Record<string, unknown>) =>
      (makeDb(t).supabase as unknown as { rpc: (n: string, a: unknown) => Promise<{ data: unknown }> }).rpc(
        'apply_uno_move',
        { p_game_id: 'G', p_expected_updated_at: t.uno_sessions[0].updated_at, p_spectator_ids: null, ...args }
      )

    it('hands the turn to a seat the same move eliminates: rejected; a stats-only call is not', async () => {
      const t = going()
      const bad = await call(t, {
        p_session_patch: { current_turn_index: 1, eliminated_player_ids: ['B'] },
        p_hand_writes: [],
      })
      expect(bad.data).toEqual({ status: 'invalid', reason: 'turn_seat_eliminated' })
      const t2 = going()
      t2.uno_sessions[0].eliminated_player_ids = ['A']
      const ok = await call(t2, { p_session_patch: {}, p_hand_writes: [{ player_id: 'B', stats: { x: 1 } }] })
      expect((ok.data as { status: string }).status).toBe('applied')
    })

    it('a cards write to a departed seat is rejected, its stats-only write is not', async () => {
      const t = going()
      t.uno_sessions[0].left_player_ids = ['B']
      const bad = await call(t, { p_session_patch: {}, p_hand_writes: [{ player_id: 'B', cards: [] }] })
      expect(bad.data).toEqual({ status: 'invalid', reason: 'hand_write_departed' })
      const ok = await call(t, { p_session_patch: {}, p_hand_writes: [{ player_id: 'B', stats: { x: 1 } }] })
      expect((ok.data as { status: string }).status).toBe('applied')
    })
  })
})

describe('the move / finish fakes mirror the spectator and award-recipient outcomes of the SQL', () => {
  const rpc = (t: Tables, name: string, args: Record<string, unknown>) =>
    (makeDb(t).supabase as unknown as { rpc: (n: string, a: unknown) => Promise<{ data: unknown }> }).rpc(name, args)
  const moveArgs = (t: Tables, spectators: string[]) => ({
    p_game_id: 'G',
    p_expected_updated_at: t.uno_sessions[0].updated_at,
    p_session_patch: {},
    p_hand_writes: [],
    p_spectator_ids: spectators,
  })

  it('a move naming a foreign spectator target is invalid before anything is written; empty and own-game lists apply', async () => {
    const t = going()
    t.players.push({ id: 'X', game_id: 'OTHER', name: 'X', spectator: false })
    const before = JSON.stringify(t)
    expect((await rpc(t, 'apply_uno_move', moveArgs(t, ['X']))).data).toEqual({
      status: 'invalid',
      reason: 'spectators',
    })
    expect(JSON.stringify(t)).toBe(before)
    expect((await rpc(t, 'apply_uno_move', moveArgs(t, []))).data).toEqual({ status: 'applied' })
    expect((await rpc(t, 'apply_uno_move', moveArgs(t, ['C']))).data).toEqual({ status: 'applied' })
  })

  const award = (t: Tables, winner: string) => ({
    p_game_id: 'G',
    p_expected_updated_at: t.uno_sessions[0].updated_at,
    p_session_patch: {},
    p_hand_writes: [],
    p_series: { winner_id: winner, points: 5 },
    p_spectator_ids: null,
    p_round: null,
  })

  it('an award to a round player whose hand is gone is lost/award_recipient when scoring applies, a foreign one is invalid, scoring off accepts it', async () => {
    const t = going()
    t.uno_player_hands = t.uno_player_hands.filter((h) => h.player_id !== 'B')
    t.players.push({ id: 'X', game_id: 'OTHER', name: 'X', spectator: false })
    expect((await rpc(t, 'finish_uno_session', award(t, 'B'))).data).toMatchObject({
      status: 'lost',
      reason: 'award_recipient',
    })
    expect((await rpc(t, 'finish_uno_session', award(t, 'X'))).data).toMatchObject({
      status: 'invalid',
      reason: 'series',
    })
    expect(t.uno_sessions[0].phase).toBe('playing')
    const off = going({ uno_series_scoring: false })
    off.uno_player_hands = off.uno_player_hands.filter((h) => h.player_id !== 'B')
    expect((await rpc(off, 'finish_uno_session', award(off, 'B'))).data).toMatchObject({ status: 'finished' })
  })
})
