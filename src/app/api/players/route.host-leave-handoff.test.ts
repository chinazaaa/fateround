import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  enforceRateLimit: async () => null,
}))
vi.mock('@/lib/identity-server', () => ({ getProfileFromRequest: async () => null }))

const removal = vi.hoisted(() => ({
  reconcileTeams: [] as Array<string | null>,
  seatPresentAtReconcile: [] as boolean[],
  reconcileError: null as string | null,
  uno: { error: null as string | null, onCall: null as (() => void) | null },
  scrabble: { error: null as string | null, onCall: null as (() => void) | null },
}))
vi.mock('@/lib/uno', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/uno')>()),
  removeUnoPlayer: async (_s: unknown, _g: string, playerId: string) => removed(removal.uno, playerId),
}))
// Ludo: the engine's removal is scripted (it reports only an error; the seat is read back by the route).
const ludo = vi.hoisted(() => ({
  error: null as string | null,
  onCall: null as (() => void) | null,
}))
vi.mock('@/lib/ludo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ludo')>()
  return {
    ...actual,
    // Scripted only when a test sets an error; every other test runs the real engine.
    removeLudoPlayer: async (...args: Parameters<typeof actual.removeLudoPlayer>) => {
      if (ludo.error === null) return actual.removeLudoPlayer(...args)
      ludo.onCall?.()
      return { error: ludo.error }
    },
  }
})
// Rummy: the seat delete's outcome is scripted (the helper reports whether the DELETE was issued).
const rummy = vi.hoisted(() => ({
  result: { error: null } as { error: string | null; conflict?: boolean; seatDeleteIssued?: boolean },
  /** Whether the scripted seat delete COMMITTED although it reported an error. */
  commits: false,
}))
vi.mock('@/lib/rummy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rummy')>()),
  removeRummyPlayer: async (_s: unknown, _g: string, playerId: string) => {
    if (rummy.commits || !rummy.result.error) deletePlayers([playerId])
    return rummy.result
  },
}))
vi.mock('@/lib/scrabble', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/scrabble')>()),
  removeScrabblePlayer: async (_s: unknown, _g: string, playerId: string) => removed(removal.scrabble, playerId),
}))
vi.mock('@/lib/codewords', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/codewords')>()),
  // The real reconciler is a no-op without a team: it only fails when the route really captured the departing team.
  reconcileCodewordsTeamAfterRemoval: async (_s: unknown, _g: string, team: string | null) => {
    removal.reconcileTeams.push(team)
    removal.seatPresentAtReconcile.push(tables.players.some((p) => p.id === HOST_PID))
    return { error: team === null ? null : removal.reconcileError, outcome: { ended: false } }
  },
}))
// Word Rush's own per-player bookkeeping (roster / prompt setter) is not what these tests are about: the sync before the removal
// is scripted (`rollback` is what it would undo) and the undo is recorded.
const wordRushSync = vi.hoisted(() => ({ rollback: null as unknown, reverts: [] as unknown[] }))
vi.mock('@/lib/word-rush-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/word-rush-server')>()),
  syncWordRushAfterPlayerRemoved: async () => (wordRushSync.rollback ? { rollback: wordRushSync.rollback } : {}),
  revertWordRushRosterAfterFailedPlayerDelete: async (_s: unknown, _g: string, snapshot: unknown) => {
    wordRushSync.reverts.push(snapshot)
  },
}))
// The bookkeeping a finish owes (the route runs it for the finish THIS call committed, like any other finish).
const bookkeeping = vi.hoisted(() => ({ calls: [] as unknown[][], fail: false }))
vi.mock('@/lib/game-finish', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/game-finish')>()),
  runPostFinishBookkeeping: async (_s: unknown, gameId: string, finishedAt: string, tracked: boolean) => {
    bookkeeping.calls.push([gameId, finishedAt, tracked])
    if (bookkeeping.fail) throw new Error('bookkeeping failed')
    return undefined
  },
}))

type Row = Record<string, unknown>
/**
 * A successful removal DELETES the seat row (and games.host_player_id is ON DELETE SET NULL); a retained seat
 * (`keepSeat`: a finisher's row) answers success but stays. `onCall` runs after the removal.
 */
function removed(r: { error: string | null; onCall: (() => void) | null }, playerId: string) {
  removalCalls++
  if (!r.error && !keepSeat) deletePlayers([playerId])
  r.onCall?.()
  // The real engines report a seat they kept (a finisher's row) explicitly.
  return { error: r.error, ...(keepSeat && !r.error ? { retained: true } : {}) }
}
/** The pre-removal end_game_if_host_alone call fails (a transport error). */
/** Number of upcoming settlements that commit and then lose their response. */
let settleCommitThenLose = 0
/** Number of upcoming end checks that commit the finish and then lose their response. */
let endCommitThenLose = 0
let failEndCheck = false
/** A finished host's seat is retained by the removal helper, so host_player_id keeps naming them. */
let keepSeat = false
/** Calls of the per-game engines' guarded seat delete. */
let seatDeleteCalls: Array<{ p_game_id: string; p_player_id: string }> = []
/** Deleting a players row fails (the forfeit cleanup cannot remove the seat). */
let failPlayerDelete = false
/** A players DELETE commits and then reports an error (its response was lost). */
let playerDeleteLosesResponse = false
/** Reading the players table fails (the read-back after an ambiguous delete cannot tell what happened). */
let failPlayersRead = false
/** The guarded removal answers an error that deleted nothing; 'unreadable' also makes the seat read-back fail afterwards. */
let removalRejected: 'present' | 'unreadable' | null = null
/** The games read that captures the leaver's host state (before any removal) fails. */
let failHostStateRead = false
/** The games read that captures the Word Rush session identity before the roster change fails. */
let failGamesSessionRead = false
/** Runs right after a players delete committed (and its ON DELETE SET NULL ran): e.g. a claim lands. */
let afterPlayerDelete: (() => void) | null = null
/** Runs once the settlement has answered and before the route acts on the answer (what lands in between). */
let afterSettleAnswer: (() => void) | null = null
/** Runs once, right after the FIRST games read (the one that authorises the leave). */
let afterFirstGamesRead: (() => void) | null = null
/** Runs once, just BEFORE the seat delete (remove_player_if_game_open): a finish lands after the status was read. */
let beforeSeatDelete: (() => void) | null = null
/** Runs before EVERY seat delete attempt (a game that keeps changing under the leave). */
let beforeEverySeatDelete: (() => void) | null = null
/** Runs once, just BEFORE end_game_if_host_alone is evaluated (a stalled leave: the world moves on meanwhile). */
let beforeEndCheck: (() => void) | null = null
/** Every games update the route attempted: its patch and how many rows it matched. */
let gameUpdateLog: Array<{ patch: Row; matched: number }> = []
/** Every rounds update the route attempted. */
let roundUpdateLog: Row[] = []
/** The retained-seat linkage clear (a games update of host_user_id alone) fails. */
let failLinkageClear = false
/** How many times a per-game removal helper ran. */
let removalCalls = 0
let tables: Record<string, Row[]> = {}

/** The same-name participants of a game that no seat is linked to (the only ones a name fallback may count or delete). */
function nameCandidates(gameId: string, name: string): Row[] {
  const linked = new Set(tables.players.map((p) => p.participant_id).filter(Boolean))
  return (tables.participants ?? []).filter((r) => r.game_id === gameId && r.name === name && !linked.has(r.id))
}

/** Deleting players models ON DELETE SET NULL for the games columns that reference them. */
function deletePlayers(ids: unknown[]) {
  tables.players = tables.players.filter((p) => !ids.includes(p.id))
  // Role rows hang off the seat (ON DELETE CASCADE).
  if (tables.codewords_player_roles) {
    tables.codewords_player_roles = tables.codewords_player_roles.filter((r) => !ids.includes(r.player_id))
  }
  for (const g of tables.games ?? []) {
    for (const col of ['host_player_id', 'pending_host_player_id']) if (ids.includes(g[col])) g[col] = null
  }
}

/**
 * The delete trigger (end_room_without_host): the last nominee of a hostless room leaves with nobody else eligible, and the room
 * ENDS in the same transaction, before anything settles.
 */
function nomineeLeavesAndTheRoomEnds(nominee: string) {
  deletePlayers([nominee])
  Object.assign(tables.games[0], {
    status: 'finished',
    finished_at: FINISHED_AT,
    result_reason: 'host_ended',
    pending_host_player_id: null,
  })
}

/** Tiny stateful Supabase stand-in: equality / is-null / neq filters, update, delete, order, limit. */
function builder(table: string) {
  const filters: ((r: Row) => boolean)[] = []
  let patch: Row | null = null
  let deleting = false
  let selectedCols: string | undefined
  let orderBy: { col: string; asc: boolean } | null = null
  let limitTo: number | null = null
  const match = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
  const run = async () => {
    await Promise.resolve()
    if (deleting) {
      if (['anonymous_messages', 'anonymous_room_bans', 'codewords_messages'].includes(table) && wipeFailBudget > 0) {
        wipeFailBudget--
        return { data: null, error: { message: 'wipe failed' } }
      }
      if (table === 'players' && failPlayerDelete) return { data: null, error: { message: 'delete failed' } }
      const doomed = match()
      if (table === 'players') {
        deletePlayers(doomed.map((r) => r.id))
        afterPlayerDelete?.()
        if (playerDeleteLosesResponse) return { data: null, error: { message: 'response lost' } }
      } else {
        tables[table] = (tables[table] ?? []).filter((r) => !doomed.includes(r))
      }
      return { data: null, error: null }
    }
    if (patch) {
      if (table === 'rounds' && failFinishRounds) return { data: null, error: { message: 'cleanup unreachable' } }
      if (table === 'rounds') roundUpdateLog.push(patch)
      if (table === 'games' && failLinkageClear && Object.keys(patch).join() === 'host_user_id') {
        onSettleFail?.()
        return { data: null, error: { message: 'clear failed' } }
      }
      const rows = match()
      for (const r of rows) Object.assign(r, patch)
      if (table === 'games') gameUpdateLog.push({ patch, matched: rows.length })
      return { data: rows.map((r) => ({ ...r })), error: null }
    }
    if (table === 'players' && failPlayersRead) return { data: null, error: { message: 'read failed' } }
    if (table === 'games' && failHostStateRead && selectedCols?.includes('host_player_id, host_user_id')) {
      return { data: null, error: { message: 'read failed' } }
    }
    if (table === 'games' && failGamesSessionRead && selectedCols === 'session_started_at, sessions_played') {
      return { data: null, error: { message: 'read failed' } }
    }
    // A read returns only the columns it SELECTED (when they are plain column names): a query that stops selecting a column
    // it relies on must fail its test instead of silently receiving the whole row.
    const cols = selectedCols?.split(',').map((c) => c.trim())
    const project = (r: Row): Row => {
      if (!cols || cols.some((c) => !/^[a-z_]+$/.test(c))) return { ...r }
      return Object.fromEntries(cols.map((c) => [c, r[c]]))
    }
    let out = match().map(project)
    // The roster read relies on the database ordering and limiting it; model both.
    if (orderBy) {
      const { col, asc } = orderBy
      out = out.sort((a, b) => ((a[col] as number) - (b[col] as number)) * (asc ? 1 : -1))
    }
    if (limitTo !== null) out = out.slice(0, limitTo)
    if (table === 'games' && afterFirstGamesRead) {
      const hook = afterFirstGamesRead
      afterFirstGamesRead = null
      hook()
    }
    return { data: out, error: null }
  }
  const api: Record<string, unknown> = {
    select: (cols?: string) => ((selectedCols = cols), api),
    order: (col: string, opts?: { ascending?: boolean }) => ((orderBy = { col, asc: opts?.ascending !== false }), api),
    limit: (n: number) => ((limitTo = n), api),
    eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), api),
    neq: (k: string, v: unknown) => (filters.push((r) => r[k] !== v), api),
    is: (k: string, v: unknown) => (filters.push((r) => (r[k] ?? null) === v), api),
    // Only the `col.is.null,col.eq.X` shape the route uses.
    or: (expr: string) => {
      const alts = expr.split(',').map((a) => a.split('.'))
      filters.push((r) => alts.some(([k, op, v]) => (op === 'is' ? (r[k] ?? null) === null : r[k] === v)))
      return api
    },
    lte: (k: string, v: string) => (
      filters.push((r) => r[k] != null && instantMicros(r[k] as string) <= instantMicros(v)),
      api
    ),
    in: (k: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[k])), api),
    update: (p: Row) => ((patch = p), api),
    delete: () => ((deleting = true), api),
    maybeSingle: async () => {
      const res = await run()
      return { data: (res.data as Row[] | null)?.[0] ?? null, error: res.error }
    },
    then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => run().then(resolve, reject),
  }
  return api
}

/** A timestamptz rendering as microseconds since the epoch (any offset, any number of fractional digits), as the database compares it. */
function instantMicros(v: string): number {
  const whole = Date.parse(v.replace(/\.\d+/, ''))
  const frac = (/\.(\d+)/.exec(v)?.[1] ?? '').padEnd(6, '0').slice(0, 6)
  return whole * 1000 + Number(frac)
}

type SettleArgs = {
  p_game_id: string
  p_outgoing_player_id: string
  p_outgoing_host_user_id: string | null
  p_session_started_at: string | null
  p_sessions_played: number | null
  p_track_bookkeeping: boolean
}
/** Every end_game_if_host_alone answer. */
let endCalls: Array<{ status: string; finished_now?: boolean }> = []
/** The arguments of every end_game_if_host_alone call. */
let endArgs: Array<Record<string, unknown>> = []
/** Number of upcoming settle_host_leave CALLS that fail (a transport error, not a decision). */
let settleFailBudget = 0
/** Runs when an unreachable settle call fails (the world moves on while the leave cannot settle). */
let onSettleFail: (() => void) | null = null
/** Every answer the settle model gave. */
let settleResults: Array<Record<string, unknown>> = []
/** The post-finish round cleanup (the rounds update) fails. */
let failFinishRounds = false
/** Every settle_host_leave call: its arguments and whether the leaver's seat row existed when it ran. */
let settleCalls: Array<{ args: SettleArgs; seatExisted: boolean }> = []
/** Every settle_host_leave ATTEMPT, recorded at RPC entry (before any failure budget), so an unreachable call still counts. */
let settleAttempts: SettleArgs[] = []
/** The seat delete (remove_player_if_game_open) COMMITS but its response is lost. */
let deleteCommitsButErrors = false
/** Every remove_player_if_game_open call's arguments. */
let removeArgs: Array<Record<string, unknown>> = []
/** The seats the Word Rush delete stage was asked about. */
/** The participant name each ACCEPTED removal deleted together with the seat (joiners mode). */
let participantDeletes: Array<string | null> = []
const FINISHED_AT = '2026-05-05T05:05:05.000Z'
/**
 * A model of public.settle_host_leave (supabase/migrations/20261204100000_settle_host_leave.sql; the SQL itself is
 * tested against a real database in supabase/tests/settle-host-leave.sql). The route's contract is what is tested
 * here: what it captures before the removal, when it calls, and what it does with each outcome.
 */
/** Settlements made INSIDE the guarded removal's own transaction (kept apart from the route's later settle_host_leave calls). */
let inTxnSettles: SettleArgs[] = []
/**
 * Whether the removal's answer carries the settlement that committed with the seat deletion (the real function always does for
 * a nominated / settled handoff). Unset: on, for every game. `false` is the lost-acknowledgement case (an older function or a
 * response that never arrived): the route then settles itself, and only tests of that path opt in.
 */
let answerWithHandoff: boolean | null = null
/** A player recorded as a leaver of the game's Word Rush session: seated, but never a successor or a reason to continue. */
const recordedLeaver = (gameId: string, playerId: unknown) =>
  ((tables.word_rush_sessions ?? []).find((x) => x.game_id === gameId)?.leavers as unknown[] | undefined)?.includes(
    playerId
  ) ?? false
function settleModel(a: SettleArgs, inTxn = false) {
  const g = tables.games.find((x) => x.id === a.p_game_id.toUpperCase())
  if (!g) return { status: 'game_missing' }
  const out = a.p_outgoing_player_id
  const changed =
    g.sessions_played !== a.p_sessions_played ||
    ((g.session_started_at as string | null) ?? null) !== a.p_session_started_at
  const seatExisted = tables.players.some((p) => p.id === out)
  if (inTxn) inTxnSettles.push(a)
  else settleCalls.push({ args: a, seatExisted })
  if (seatExisted) return { status: 'seat_retained', game_status: g.status, session_changed: changed }
  // The departed host's linkage is released unless the game was REPLAYED; a Start in the same generation is the same session.
  const replay = g.sessions_played !== a.p_sessions_played
  const clear = () => {
    if (
      a.p_outgoing_host_user_id &&
      !replay &&
      g.host_user_id === a.p_outgoing_host_user_id &&
      (g.host_player_id == null || g.host_player_id === out)
    )
      g.host_user_id = null
  }
  if (g.status === 'finished') {
    clear()
    return {
      status: 'finished',
      finished_now: false,
      finished_at: g.finished_at,
      result_reason: g.result_reason,
      session_changed: changed,
      replayed: replay,
    }
  }
  if (g.status !== 'waiting' && g.status !== 'active') return { status: 'settled', session_changed: changed }
  const players = tables.players
  // Eligible like the SQL: in this game, not a bot, not a spectator.
  const nominee =
    g.pending_host_player_id &&
    players.some(
      (p) =>
        p.id === g.pending_host_player_id &&
        p.game_id === g.id &&
        p.is_bot === false &&
        p.spectator === false &&
        !recordedLeaver(g.id as string, p.id)
    )
  const other = g.host_player_id && g.host_player_id !== out && players.some((p) => p.id === g.host_player_id)
  if (nominee || other) {
    clear()
    return { status: 'settled', session_changed: changed }
  }
  const replayed = g.sessions_played !== a.p_sessions_played
  const successor = players
    .filter(
      (p) => p.game_id === g.id && !p.is_bot && !p.spectator && p.id !== out && !recordedLeaver(g.id as string, p.id)
    )
    .sort((x, y) => (x.joined_at as number) - (y.joined_at as number) || String(x.id).localeCompare(String(y.id)))[0]
  if (successor) {
    Object.assign(g, {
      pending_host_player_id: successor.id,
      pending_host_nominated_at: 'NOW',
      host_user_id: g.host_user_id === a.p_outgoing_host_user_id && !replay ? null : g.host_user_id,
    })
    return { status: 'nominated', nominee: successor.id, session_changed: changed }
  }
  // A replay is another session: an older leave never finishes it.
  if (replayed) return { status: 'settled', session_changed: true }
  Object.assign(g, {
    status: 'finished',
    finished_at: FINISHED_AT,
    result_reason: 'host_ended',
    host_user_id: g.host_user_id === a.p_outgoing_host_user_id && !replay ? null : g.host_user_id,
    pending_host_player_id: null,
  })
  return {
    status: 'finished',
    finished_now: true,
    finished_at: FINISHED_AT,
    result_reason: 'host_ended',
    session_changed: changed,
  }
}

/** A model of public.end_game_if_host_alone (same migration; tested for real in supabase/tests/). */
function endModel(a: {
  p_game_id: string
  p_outgoing_player_id: string
  p_session_started_at: string | null
  p_sessions_played: number | null
}) {
  const g = tables.games.find((x) => x.id === a.p_game_id.toUpperCase())
  if (!g) return { status: 'game_missing' }
  if (g.status === 'finished') {
    return g.result_reason === 'host_ended'
      ? {
          status: 'finished',
          finished_now: false,
          finished_at: g.finished_at,
          generation_matches: g.sessions_played === a.p_sessions_played,
        }
      : {
          status: 'continue',
          game_status: g.status,
          finished_at: g.finished_at,
          generation_matches: g.sessions_played === a.p_sessions_played,
        }
  }
  const eligible = tables.players.some(
    (p) =>
      p.game_id === g.id &&
      !p.is_bot &&
      !p.spectator &&
      p.id !== a.p_outgoing_player_id &&
      !recordedLeaver(g.id as string, p.id)
  )
  // A pending nominee blocks the end only while it is ELIGIBLE (same rule as settle_host_leave).
  const nomineeEligible = tables.players.some(
    (p) =>
      p.id === g.pending_host_player_id &&
      p.game_id === g.id &&
      !p.is_bot &&
      !p.spectator &&
      !recordedLeaver(g.id as string, p.id)
  )
  if (
    (g.status !== 'waiting' && g.status !== 'active') ||
    g.sessions_played !== a.p_sessions_played ||
    ((g.session_started_at as string | null) ?? null) !== a.p_session_started_at ||
    g.host_player_id !== a.p_outgoing_player_id ||
    nomineeEligible ||
    eligible
  ) {
    return { status: 'continue', game_status: g.status }
  }
  Object.assign(g, {
    status: 'finished',
    finished_at: FINISHED_AT,
    result_reason: 'host_ended',
    pending_host_player_id: null,
  })
  return { status: 'finished', finished_now: true, finished_at: FINISHED_AT }
}

/** Number of upcoming session wipes (a delete from a per-session message table) that fail. */
let wipeFailBudget = 0
async function rpc(name: string, args: Record<string, unknown>) {
  if (name === 'remove_player_if_game_open') {
    let inTxnResult: unknown = null
    const hook = beforeSeatDelete
    beforeSeatDelete = null
    hook?.()
    ;(beforeEverySeatDelete as (() => void) | null)?.()
    if (failPlayerDelete) return { data: null, error: { message: 'delete failed' } }
    const a = args as {
      p_game_id: string
      p_player_id: string
      p_sessions_played?: number | null
      p_participant_name?: string
    }
    removeArgs.push(a)
    // The removal is rejected with an error that left the seat alone (and, for 'unreadable', later reads of the seat fail).
    if (removalRejected) {
      if (removalRejected === 'unreadable') failPlayersRead = true
      return { data: null, error: { message: 'removal failed' } }
    }
    const g = tables.games.find((x) => x.id === a.p_game_id.toUpperCase())
    if (!g) return { data: { status: 'game_missing' }, error: null }
    // A finished game keeps every seat (its result), whatever the reason.
    if (g.status === 'finished') {
      return deleteCommitsButErrors
        ? { data: null, error: { message: 'response lost' } }
        : {
            // (the finish's identity, read under the lock, travels with the refusal)
            data: {
              status: 'game_finished',
              finished_at: g.finished_at ?? FINISHED_AT,
              result_reason: g.result_reason ?? null,
              generation_matches:
                g.sessions_played === ((a as { p_sessions_played?: number | null }).p_sessions_played ?? null),
            },
            error: null,
          }
    }
    // A host leave of ANOTHER generation changes nothing (the SQL rejects it before touching anything).
    if ((a as { p_host_leave?: boolean }).p_host_leave && g.sessions_played !== (a.p_sessions_played ?? null)) {
      return { data: { status: 'session_changed' }, error: null }
    }
    // The locked row decides who the host IS: an ordinary (non-host-leave) removal of the CURRENT host seat is refused (the SQL
    // answers session_changed and deletes nothing), however the seat became the host's after the caller read the game.
    if (
      !(a as { p_host_leave?: boolean }).p_host_leave &&
      g.host_player_id === a.p_player_id &&
      (g.status === 'waiting' || g.status === 'active')
    ) {
      return { data: { status: 'session_changed' }, error: null }
    }
    // The host leaving ALONE: finished under the lock that would delete the seat; the seat is kept.
    if (
      (a as { p_host_leave?: boolean }).p_host_leave &&
      g.status !== 'finished' &&
      g.host_player_id === a.p_player_id &&
      g.sessions_played === (a.p_sessions_played ?? null) &&
      !tables.players.some(
        (p) =>
          p.game_id === g.id &&
          p.id !== a.p_player_id &&
          !p.is_bot &&
          !p.spectator &&
          !recordedLeaver(g.id as string, p.id)
      )
    ) {
      Object.assign(g, {
        status: 'finished',
        finished_at: FINISHED_AT,
        result_reason: 'host_ended',
        pending_host_player_id: null,
      })
      return { data: { status: 'host_ended', finished_at: FINISHED_AT }, error: null }
    }
    // An UNLINKED seat whose name no longer matches the name the caller passed (a rename landed in between): the SQL answers
    // `seat_renamed` BEFORE it counts or selects any participant, and deletes nothing (neither the seat nor a participant).
    const seatToRemove = tables.players.find((p) => p.id === a.p_player_id && p.game_id === g.id)
    if (
      a.p_participant_name !== undefined &&
      seatToRemove &&
      !seatToRemove.participant_id &&
      seatToRemove.name !== a.p_participant_name
    ) {
      return { data: { status: 'seat_renamed' }, error: null }
    }
    // An UNLINKED seat whose name matches several participants: refused before anything is deleted (the seat stays too).
    if (
      a.p_participant_name !== undefined &&
      seatToRemove &&
      !seatToRemove.participant_id &&
      nameCandidates(g.id as string, a.p_participant_name).length > 1
    ) {
      return { data: { status: 'participant_ambiguous' }, error: null }
    }
    // Permitted: BOTH rows go (and the commit hook runs once), whether or not the answer then arrives.
    // The seat's OWN participant row goes (by participant_id), and only when this call removed a seat: an absent seat
    // removes nothing, and a same-named participant of someone else is never touched.
    const seat = tables.players.find((p) => p.id === a.p_player_id && p.game_id === g.id)
    if (a.p_participant_name !== undefined && seat) {
      participantDeletes.push(a.p_participant_name)
      const pid = seat.participant_id
      // (the SQL's candidate set: same-name participants that NO seat references; an own link takes precedence)
      const doomed = pid ? [pid] : nameCandidates(g.id as string, a.p_participant_name).map((r) => r.id)
      tables.participants = (tables.participants ?? []).filter((r) => !doomed.includes(r.id))
    }
    // Only the matched seat of THIS game goes (the SQL filters by game id and player id); an absent seat deletes nothing,
    // runs no commit hook and still answers `deleted` (idempotent).
    if (seat) {
      const wasHost = g.host_player_id === seat.id
      const hostLeave = (a as { p_host_leave?: boolean }).p_host_leave
      deletePlayers([seat.id as string])
      // A same-generation HOST leave hands over IN the transaction that deleted the seat (before anything else can commit).
      if (hostLeave && wasHost && g.sessions_played === (a.p_sessions_played ?? null)) {
        inTxnResult = settleModel(
          {
            p_game_id: g.id as string,
            p_outgoing_player_id: seat.id as string,
            p_outgoing_host_user_id: (g.host_user_id as string | null) ?? null,
            p_session_started_at: (g.session_started_at as string | null) ?? null,
            p_sessions_played: (g.sessions_played as number | null) ?? null,
            p_track_bookkeeping: true,
          },
          true
        )
      }
      afterPlayerDelete?.()
    }
    if (deleteCommitsButErrors) return { data: null, error: { message: 'response lost' } }
    // The real function answers with the settlement that committed WITH the seat deletion (nominated / settled only).
    const settledStatus = (inTxnResult as { status?: string } | null)?.status
    // The real function always acknowledges a handoff it committed, whatever the game. `answerWithHandoff = false` scripts the
    // exception: a lost acknowledgement / an older database function, after which the caller settles itself.
    const acknowledges = answerWithHandoff ?? true
    if (acknowledges && (settledStatus === 'nominated' || settledStatus === 'settled')) {
      return { data: { status: 'deleted', handoff_settled: true, handoff: inTxnResult }, error: null }
    }
    // A finish committed by THIS removal (the delete trigger ended the room) travels with the answer.
    if (seat && g.status === 'finished' && g.result_reason === 'host_ended') {
      return { data: { status: 'deleted', room_ended_at: g.finished_at }, error: null }
    }
    return { data: { status: 'deleted' }, error: null }
  }
  // The per-game engines' open-game seat delete (delete_seat_if_game_open): the game row decides, the caller's earlier reads do not.
  if (name === 'delete_seat_if_game_open') {
    const a = args as { p_game_id: string; p_player_id: string }
    seatDeleteCalls.push(a)
    const hook = beforeSeatDelete
    beforeSeatDelete = null
    hook?.()
    const g = tables.games.find((x) => x.id === a.p_game_id.toUpperCase())
    if (!g) return { data: { status: 'game_missing' }, error: null }
    // Like the database function: the seat of a finished game is kept...
    if (g.status === 'finished') return { data: { status: 'game_finished' }, error: null }
    // ...and the HOST's seat of a live game with nobody else eligible is kept too, while the room is ended (decided under the lock).
    if (
      (g.status === 'waiting' || g.status === 'active') &&
      g.host_player_id === a.p_player_id &&
      !tables.players.some(
        (p) =>
          p.game_id === g.id &&
          p.id !== a.p_player_id &&
          !p.is_bot &&
          !p.spectator &&
          !recordedLeaver(g.id as string, p.id)
      )
    ) {
      Object.assign(g, {
        status: 'finished',
        finished_at: FINISHED_AT,
        result_reason: 'host_ended',
        pending_host_player_id: null,
      })
      return { data: { status: 'host_ended', finished_at: FINISHED_AT }, error: null }
    }
    const seats = builder('players') as unknown as {
      delete: () => { eq: (k: string, v: unknown) => Promise<{ error: { message: string } | null }> }
    }
    // The builder's own answer decides: a blocked delete keeps the seat and errors; a delete that commits but loses its response
    // errors too. `deleted` only when the delete itself succeeded.
    const { error: deleteError } = await seats.delete().eq('id', a.p_player_id)
    if (deleteError) return { data: null, error: deleteError }
    return { data: { status: 'deleted' }, error: null }
  }
  if (name === 'end_game_if_host_alone') {
    if (failEndCheck) return { data: null, error: { message: 'rpc unreachable' } }
    const hook = beforeEndCheck
    beforeEndCheck = null
    hook?.()
    endArgs.push(args as Record<string, unknown>)
    const answer = endModel(args as Parameters<typeof endModel>[0])
    endCalls.push(answer)
    if (endCommitThenLose > 0) {
      // The finish COMMITTED; only the response is lost.
      endCommitThenLose--
      return { data: null, error: { message: 'response lost' } }
    }
    return { data: answer, error: null }
  }
  if (name === 'settle_host_leave') {
    settleAttempts.push(args as SettleArgs)
    if (settleCommitThenLose > 0) {
      // The database COMMITS the settlement (the finish included) and the response is lost on the way back.
      settleCommitThenLose--
      settleResults.push(settleModel(args as SettleArgs))
      return { data: null, error: { message: 'response lost' } }
    }
    if (settleFailBudget > 0) {
      settleFailBudget--
      onSettleFail?.()
      return { data: null, error: { message: 'rpc unreachable' } }
    }
    const outcome = settleModel(args as SettleArgs)
    settleResults.push(outcome)
    afterSettleAnswer?.()
    return { data: outcome, error: null }
  }
  return { data: true, error: null }
}
const client = { from: builder, rpc }
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => client }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => client }))

type Del = typeof import('./route').DELETE
let DELETE: Del

const HOST_PID = '00000000-0000-4000-8000-00000000000a'
const OTHER_PID = '00000000-0000-4000-8000-00000000000b'
const THIRD_PID = '00000000-0000-4000-8000-00000000000c'
const TOKEN = 'ABCD1234'
const request = () =>
  new NextRequest('https://x.test/api/players', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ gameCode: 'abcd', playerId: HOST_PID, resumeToken: TOKEN }),
  })
const leave = () => DELETE(request())

const player = (id: string, name: string, joined: number, extra: Row = {}): Row => ({
  id,
  game_id: 'ABCD',
  name,
  resume_token: id === HOST_PID ? TOKEN : 'ZZZZ9999',
  is_bot: false,
  spectator: false,
  joined_at: joined,
  ...extra,
})

function setup(gameType: string, extra: Row = {}) {
  tables = {
    games: [
      {
        id: 'ABCD',
        status: 'active',
        game_type: gameType,
        participant_mode: 'players',
        host_player_id: HOST_PID,
        host_user_id: 'user-host',
        session_started_at: 'S1',
        sessions_played: 1,
        pending_host_player_id: null,
        pending_host_nominated_at: null,
        ...extra,
      },
    ],
    players: [player(HOST_PID, 'Host', 1), player(OTHER_PID, 'Other', 2)],
    // The departing player's team, captured by the route BEFORE the seat (and its role row) goes.
    codewords_player_roles: [{ game_id: 'ABCD', player_id: HOST_PID, team: 'red' }],
  }
}
const hostOnly = (type: string, extra: Row = {}) => {
  setup(type, extra)
  tables.players = tables.players.filter((p) => p.id === HOST_PID)
}

// The route module is large: load it once, outside any single test's timeout, even on a loaded CI runner.
beforeAll(async () => {
  DELETE = (await import('./route')).DELETE
}, 120_000)

beforeEach(() => {
  failEndCheck = false
  endCalls = []
  settleCommitThenLose = 0
  endCommitThenLose = 0
  endArgs = []
  inTxnSettles = []
  answerWithHandoff = null
  keepSeat = false
  seatDeleteCalls = []
  failPlayerDelete = false
  afterPlayerDelete = null
  beforeEndCheck = null
  beforeSeatDelete = null
  beforeEverySeatDelete = null
  afterFirstGamesRead = null
  removalCalls = 0
  gameUpdateLog = []
  roundUpdateLog = []
  failLinkageClear = false
  settleFailBudget = 0
  onSettleFail = null
  settleResults = []
  afterSettleAnswer = null
  failFinishRounds = false
  settleCalls = []
  wipeFailBudget = 0
  wordRushSync.rollback = null
  wordRushSync.reverts = []
  bookkeeping.calls = []
  bookkeeping.fail = false
  settleAttempts = []
  deleteCommitsButErrors = false
  removeArgs = []
  participantDeletes = []
  playerDeleteLosesResponse = false
  failPlayersRead = false
  failHostStateRead = false
  removalRejected = null
  rummy.result = { error: null }
  rummy.commits = false
  failGamesSessionRead = false
  removal.reconcileError = null
  ludo.error = null
  ludo.onCall = null
  removal.reconcileTeams = []
  removal.seatPresentAtReconcile = []
  removal.uno.error = null
  removal.scrabble.error = null
  removal.uno.onCall = null
  removal.scrabble.onCall = null
})

describe.each(['uno', 'scrabble'] as const)('DELETE /api/players: host leave handoff (%s)', (gameType) => {
  const fail = () => {
    removal[gameType].error = 'Game changed, please try again.'
  }

  it('a failed (conflicting) leave never nominates a successor (the seat still exists)', async () => {
    setup(gameType)
    fail()
    const res = await leave()
    expect(res.status).toBeGreaterThanOrEqual(400)
    const g = tables.games[0]
    expect(g.pending_host_player_id).toBeNull()
    expect(g.pending_host_nominated_at).toBeNull()
    expect(g.host_user_id).toBe('user-host')
    // The database function was asked and answered that the seat is retained: no handoff.
    expect(settleCalls.map((c) => c.seatExisted)).toEqual([true])
  })

  it('a failed leave leaves a pending nomination and host_user_id untouched', async () => {
    setup(gameType, { pending_host_player_id: OTHER_PID, pending_host_nominated_at: 'T' })
    fail()
    await leave()
    const g = tables.games[0]
    expect(g.host_user_id).toBe('user-host')
    expect(g.pending_host_player_id).toBe(OTHER_PID)
    expect(g.pending_host_nominated_at).toBe('T')
  })

  it('the handoff is settled only after the removal ran, once the seat row is gone', async () => {
    setup(gameType)
    let seenDuringRemoval: unknown = 'unset'
    removal[gameType].onCall = () => {
      seenDuringRemoval = tables.games[0].pending_host_player_id
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(seenDuringRemoval).toBeNull()
    expect(settleCalls).toHaveLength(1)
    expect(settleCalls[0].seatExisted).toBe(false)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    expect(tables.games[0].host_user_id).toBeNull()
  })

  it('a pending nominee is kept and only the outgoing linkage is cleared, after a successful leave', async () => {
    setup(gameType, { pending_host_player_id: OTHER_PID, pending_host_nominated_at: 'T' })
    let during: unknown = 'unset'
    removal[gameType].onCall = () => {
      during = tables.games[0].host_user_id
    }
    await leave()
    expect(during).toBe('user-host')
    expect(tables.games[0].host_user_id).toBeNull()
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    expect(tables.games[0].pending_host_nominated_at).toBe('T')
  })
})

describe('DELETE /api/players: what the leave captures and hands to the database function', () => {
  it('passes the linkage and session captured BEFORE the removal, whatever the removal changes afterwards', async () => {
    setup('uno')
    removal.uno.onCall = () => {
      Object.assign(tables.games[0], { sessions_played: 7, session_started_at: 'S9', host_user_id: 'user-other' })
    }
    await leave()
    expect(settleCalls).toHaveLength(1)
    expect(settleCalls[0].args).toEqual({
      p_game_id: 'ABCD',
      p_outgoing_player_id: HOST_PID,
      p_outgoing_host_user_id: 'user-host',
      p_session_started_at: 'S1',
      p_sessions_played: 1,
      // Only Word Rush writes the durable marker (its Play Again honours it); every other game runs its bookkeeping inline.
      p_track_bookkeeping: false,
    })
  })

  it.each(['uno', 'word_rush', 'trivia'])(
    '%s: a leave with a successor succeeds with exactly one settle call, tracked only for Word Rush',
    async (type) => {
      setup(type)
      answerWithHandoff = false
      const res = await leave()
      expect(res.status).toBe(200)
      expect(settleCalls).toHaveLength(1)
      expect(settleCalls[0].args.p_track_bookkeeping).toBe(type === 'word_rush')
      expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    }
  )

  it('a leave by a player who is not the host never settles a handoff', async () => {
    setup('uno')
    const res = await DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId: OTHER_PID, resumeToken: 'ZZZZ9999' }),
      })
    )
    expect(res.status).toBe(200)
    expect(settleCalls).toEqual([])
    // The removal is forwarded the REQUESTED player: Other's seat is gone, the host's remains.
    expect(tables.players.map((p) => p.id)).not.toContain(OTHER_PID)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.games[0].host_player_id).toBe(HOST_PID)
  })

  // The last nominee of a hostless room leaves: the delete trigger ends the room in the removal's own transaction, and no host seat
  // is left to retry the finish's work from.
  const nomineeLeaves = () =>
    DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId: OTHER_PID, resumeToken: 'ZZZZ9999' }),
      })
    )
  const hostlessWithNominee = (type: string) => {
    setup(type, { host_player_id: null, pending_host_player_id: OTHER_PID, pending_host_nominated_at: 'T' })
    tables.players = tables.players.filter((p) => p.id === OTHER_PID)
  }

  it.each([
    ['anonymous_messages', 'anonymous_messages'],
    ['secret_message', 'anonymous_messages'],
    ['codewords', 'codewords_messages'],
  ])(
    '%s: the last nominee leaving a hostless room ends it, and the finish work (bookkeeping, wipe) runs',
    async (type, table) => {
      hostlessWithNominee(type)
      tables[table] = [{ id: 'old', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
      afterPlayerDelete = () => nomineeLeavesAndTheRoomEnds(OTHER_PID)
      const res = await nomineeLeaves()
      expect(res.status).toBe(200)
      expect(tables.games[0]).toMatchObject({ status: 'finished', result_reason: 'host_ended' })
      expect(bookkeeping.calls).toEqual([['ABCD', FINISHED_AT, false]])
      expect(tables[table]).toEqual([])
      expect(settleCalls).toEqual([])
    }
  )

  it('an ordinary leave that ends nothing runs no finish work', async () => {
    setup('anonymous_messages')
    tables.anonymous_messages = [{ id: 'old', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
    const res = await nomineeLeaves()
    expect(res.status).toBe(200)
    expect(bookkeeping.calls).toEqual([])
    expect(tables.anonymous_messages).toHaveLength(1)
  })

  it('the bookkeeping of a finish is skipped once the game has moved to a later session (never written under the earlier finish)', async () => {
    hostlessWithNominee('codewords')
    afterPlayerDelete = () => {
      nomineeLeavesAndTheRoomEnds(OTHER_PID)
      // Play Again and a new Start land before the route reads the game for its bookkeeping.
      Object.assign(tables.games[0], { status: 'active', finished_at: null, result_reason: null, sessions_played: 2 })
    }
    const res = await nomineeLeaves()
    expect(res.status).toBe(200)
    expect(bookkeeping.calls).toEqual([])
  })

  it('a pre-removal end check that cannot be reached fails the leave instead of removing a host from a live game', async () => {
    hostOnly('uno')
    failEndCheck = true
    const res = await leave()
    expect(res.status).toBe(500)
    expect(tables.games[0].status).toBe('active')
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(settleCalls).toEqual([])
  })

  it('a roster whose oldest eligible player is last in storage (bots / spectators first) is not read as empty', async () => {
    setup('uno')
    tables.players = [
      tables.players[0],
      player('bot', 'Bot', 0, { is_bot: true }),
      player('spec', 'Spec', 0, { spectator: true }),
      player(THIRD_PID, 'Third', 9),
      tables.players[1],
    ]
    const res = await leave()
    expect(res.status).toBe(200)
    // Not ended up front: the host seat was removed, and the database function nominated the oldest eligible.
    expect(tables.games[0].status).toBe('active')
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('a codewords host whose seat is gone still hands off when the team cleanup then errors (an older database function that omits the acknowledgement: settled by the route)', async () => {
    setup('codewords')
    answerWithHandoff = false
    removal.reconcileError = 'cleanup failed'
    const res = await leave()
    // The seat is gone and the handoff settled: only the team repair is pending, and a retry could not authenticate.
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'pending' })
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })
})

describe('DELETE /api/players: a lost reply of the Codewords removal', () => {
  it('a delete that COMMITTED but whose reply was lost is an error reply: read back as a confirmed leave, no team reconciliation, the route settles the handoff itself', async () => {
    setup('codewords')
    deleteCommitsButErrors = true
    const res = await leave()
    // The error reply is read back: the seat is gone, so the leaver is told they left with the team repair pending.
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'pending' })
    expect(removal.reconcileTeams).toEqual([])
    // The seat is gone and the route's own settlement made the handoff.
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    expect(settleCalls).toHaveLength(1)
  })
})

describe('DELETE /api/players: retained seats', () => {
  it('an active host whose seat is retained (already in finish_order) is not handed off: still the host', async () => {
    // removeUnoPlayer answers success for a finisher but keeps the row, so a 2xx is NOT proof the seat is gone.
    setup('uno')
    keepSeat = true
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    const g = tables.games[0]
    expect(g.pending_host_player_id).toBeNull()
    expect(g.host_player_id).toBe(HOST_PID)
    expect(g.host_user_id).toBe('user-host')
    expect(g.status).toBe('active')
  })

  it('an active host whose seat is retained keeps an existing nominee untouched too', async () => {
    setup('uno', { pending_host_player_id: OTHER_PID, pending_host_nominated_at: 'T' })
    keepSeat = true
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].host_player_id).toBe(HOST_PID)
    expect(tables.games[0].host_user_id).toBe('user-host')
    expect(tables.games[0].pending_host_nominated_at).toBe('T')
  })

  it('a retained finished Uno host seat (the game finished with this leave) is routed away, never nominated', async () => {
    setup('uno')
    keepSeat = true
    removal.uno.onCall = () => {
      tables.games[0].status = 'finished'
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    const g = tables.games[0]
    expect(g.host_player_id).toBe(HOST_PID)
    expect(g.pending_host_player_id).toBeNull()
    expect(g.host_user_id).toBeNull()
  })

  it('does not undo a host who claimed the finished game meanwhile (the clear is bound to the retained seat)', async () => {
    setup('uno', { pending_host_player_id: OTHER_PID })
    keepSeat = true
    removal.uno.onCall = () => {
      Object.assign(tables.games[0], { status: 'finished', host_player_id: OTHER_PID, host_user_id: 'user-other' })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].host_user_id).toBe('user-other')
  })

  it('the retained-seat clear is bound to the session: a replayed game keeps its linkage', async () => {
    setup('uno')
    keepSeat = true
    removal.uno.onCall = () => {
      Object.assign(tables.games[0], { status: 'finished', sessions_played: 2 })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].host_user_id).toBe('user-host')
    expect(gameUpdateLog.filter((u) => 'host_user_id' in u.patch)).toEqual([
      { patch: { host_user_id: null }, matched: 0 },
    ])
  })

  it('a failed retained-seat clear whose seat was deleted meanwhile is the unresolved response, never advice the token cannot honour', async () => {
    setup('uno')
    keepSeat = true
    failLinkageClear = true
    removal.uno.onCall = () => {
      tables.games[0].status = 'finished'
    }
    // The room reopens and another leave deletes the seat before the clear reports its error.
    onSettleFail = () => deletePlayers([HOST_PID])
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again/i)
  })

  it('a Start in the SAME generation (session_started_at moved, sessions_played did not) does not stop the retained-host clear', async () => {
    setup('uno')
    keepSeat = true
    removal.uno.onCall = () => {
      Object.assign(tables.games[0], { status: 'finished', session_started_at: 'S-NEW' })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].host_user_id).toBeNull()
  })

  it('a failed retained-seat clear answers a 500 (the seat still exists, so the same player can repeat the leave)', async () => {
    setup('uno')
    keepSeat = true
    failLinkageClear = true
    removal.uno.onCall = () => {
      tables.games[0].status = 'finished'
    }
    const res = await leave()
    expect(res.status).toBe(500)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.games[0].host_user_id).toBe('user-host')
    failLinkageClear = false
    const retry = await leave()
    expect(retry.status).toBe(200)
    expect(tables.games[0].host_user_id).toBeNull()
  })

  it('a leave that FAILED never clears the retained seat linkage, even on a finished game', async () => {
    setup('uno')
    keepSeat = true
    removal.uno.error = 'Game changed, please try again.'
    removal.uno.onCall = () => {
      tables.games[0].status = 'finished'
    }
    const res = await leave()
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(tables.games[0].host_user_id).toBe('user-host')
    expect(gameUpdateLog.filter((u) => 'host_user_id' in u.patch)).toEqual([])
  })
})

describe('DELETE /api/players: no-successor end and its cleanup', () => {
  it('ends the game BEFORE the removal when nobody else is eligible: reason in the same update, seat retained', async () => {
    hostOnly('uno')
    const res = await leave()
    expect(res.status).toBe(200)
    const g = tables.games[0]
    expect(g.status).toBe('finished')
    expect(g.result_reason).toBe('host_ended')
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    // Retained seat of a finished game: routed away after the successful retained leave.
    expect(g.host_user_id).toBeNull()
    // The finish THIS call committed owes its bookkeeping, exactly once, inline (only Word Rush tracks a durable marker).
    expect(bookkeeping.calls).toEqual([['ABCD', FINISHED_AT, false]])
  })

  it('a Word Rush end tracks the durable marker, and a finish another caller wrote owes nothing here', async () => {
    hostOnly('word_rush')
    expect((await leave()).status).toBe(200)
    expect(endArgs[0].p_track_bookkeeping).toBe(true)
    expect(bookkeeping.calls).toEqual([['ABCD', FINISHED_AT, true]])
  })

  it('when everyone else left before the handoff, the database function ends the game and its bookkeeping is owed', async () => {
    setup('uno')
    removal.uno.onCall = () => {
      tables.players = tables.players.filter((p) => p.id !== OTHER_PID)
    }
    const res = await leave()
    expect(res.status).toBe(200)
    const g = tables.games[0]
    expect(g.status).toBe('finished')
    expect(g.result_reason).toBe('host_ended')
    expect(g.host_user_id).toBeNull()
    expect(bookkeeping.calls).toEqual([['ABCD', FINISHED_AT, false]])
  })

  it('a host-ended finish the seat DELETE itself committed (the delete trigger) owes its bookkeeping: the settlement only observes it', async () => {
    setup('uno')
    removal.uno.onCall = () => {
      Object.assign(tables.games[0], { status: 'finished', result_reason: 'host_ended', finished_at: FINISHED_AT })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(bookkeeping.calls).toEqual([['ABCD', FINISHED_AT, false]])
  })

  it('does not owe bookkeeping (or relabel) for a game another caller finished first', async () => {
    setup('uno')
    removal.uno.onCall = () => {
      Object.assign(tables.games[0], { status: 'finished', result_reason: null, finished_at: 'THEIRS' })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].result_reason).toBeNull()
    expect(tables.games[0].finished_at).toBe('THEIRS')
    expect(bookkeeping.calls).toEqual([])
  })

  it('a retried leave finishes the stuck round of the finished session and nothing newer', async () => {
    setup('trivia', { status: 'finished', result_reason: 'host_ended', finished_at: '2026-01-01T00:00:00.000Z' })
    tables.rounds = [
      { id: 'old', game_id: 'ABCD', status: 'active', started_at: '2025-12-31T23:59:00.000Z' },
      { id: 'newer', game_id: 'ABCD', status: 'active', started_at: '2026-01-02T00:00:00.000Z' },
    ]
    const res = await leave()
    expect(res.status).toBe(200)
    // Only rounds that started no later than the finish close: a newer round belongs to a later session.
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished', 'active'])
  })

  it('does not touch rounds of a live game (Play Again) when the host leaves', async () => {
    setup('trivia', { result_reason: 'host_ended' })
    tables.rounds = [{ id: 'live', game_id: 'ABCD', status: 'active', started_at: '2025-12-31T00:00:00.000Z' }]
    await leave()
    expect(tables.rounds[0].status).toBe('active')
  })

  it('a database-function finish cleans up the rounds of the session it ended, and nothing newer', async () => {
    setup('trivia')
    removal.uno.onCall = null
    tables.players = tables.players.filter((p) => p.id === HOST_PID)
    keepSeat = false
    // Force the post-removal path: the session moves on (a start) before the pre-removal end check.
    beforeEndCheck = () => Object.assign(tables.games[0], { session_started_at: 'S2' })
    tables.rounds = [
      { id: 'old', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' },
      { id: 'newer', game_id: 'ABCD', status: 'active', started_at: '2999-01-01T00:00:00.000Z' },
    ]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished', 'active'])
  })
})

describe('DELETE /api/players: the handoff commits WITH the guarded seat deletion', () => {
  it('the handoff the removal answered with is used: the route makes NO second settlement and the nominee is committed', async () => {
    answerWithHandoff = true
    setup('trivia')
    expect((await leave()).status).toBe(200)
    expect(inTxnSettles).toHaveLength(1)
    expect(settleCalls).toHaveLength(0)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('without the handoff in the answer (a lost response, an older database function) the route settles itself', async () => {
    setup('trivia')
    answerWithHandoff = false
    expect((await leave()).status).toBe(200)
    expect(settleCalls).toHaveLength(1)
  })

  it('a failing second settlement can no longer turn a committed handoff into an unresolved 500 (it is never attempted)', async () => {
    answerWithHandoff = true
    settleFailBudget = 5
    setup('trivia')
    expect((await leave()).status).toBe(200)
  })

  it('the successor is already nominated when the seat deletion commits (not only by the later settlement)', async () => {
    setup('trivia')
    let nomineeAtCommit: unknown = 'unset'
    afterPlayerDelete = () => {
      nomineeAtCommit = tables.games[0].pending_host_player_id
    }
    expect((await leave()).status).toBe(200)
    expect(nomineeAtCommit).toBe(OTHER_PID)
    expect(inTxnSettles).toHaveLength(1)
  })

  it('a request captured as an ORDINARY leave cannot remove a player who became host before the seat delete', async () => {
    setup('trivia')
    // OTHER leaves with their own token; a claim made them the host after the route read the game.
    beforeSeatDelete = () => Object.assign(tables.games[0], { host_player_id: OTHER_PID, pending_host_player_id: null })
    const res = await DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId: OTHER_PID, resumeToken: 'ZZZZ9999' }),
      })
    )
    expect(res.status).toBe(409)
    expect(tables.players.map((p) => p.id)).toContain(OTHER_PID)
  })

  it('a Codewords host leave of another generation is a 409: the seat stays and no team reconcile runs as if they had left', async () => {
    hostOnly('codewords')
    beforeEndCheck = () => Object.assign(tables.games[0], { sessions_played: 2 })
    const res = await leave()
    expect(res.status).toBe(409)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(removal.reconcileTeams).toEqual([])
  })

  it('a seated player who has RECORDED a leave is no successor: the host leaving with only such a player seated ends the game; a seated player without a record keeps it going', async () => {
    setup('word_rush')
    tables.word_rush_sessions = [{ id: 'WR-S1', game_id: 'ABCD', leavers: [OTHER_PID] }]
    const alone = endModel({
      p_game_id: 'ABCD',
      p_outgoing_player_id: HOST_PID,
      p_session_started_at: 'S1',
      p_sessions_played: 1,
    })
    expect(alone.status).toBe('finished')
    // the control: the same roster with NO recorded leave continues
    setup('word_rush')
    tables.word_rush_sessions = [{ id: 'WR-S1', game_id: 'ABCD', leavers: [] }]
    expect(
      endModel({ p_game_id: 'ABCD', p_outgoing_player_id: HOST_PID, p_session_started_at: 'S1', p_sessions_played: 1 })
        .status
    ).toBe('continue')
  })
})

describe('DELETE /api/players: an older leave never finishes a REPLAYED session', () => {
  it('a replay between the leave read and the removal: the stale leave is REJECTED before anything changes (409, seat kept, nothing settled)', async () => {
    hostOnly('trivia')
    beforeEndCheck = () => Object.assign(tables.games[0], { sessions_played: 2 })
    const res = await leave()
    expect(res.status).toBe(409)
    expect(endCalls.map((c) => c.status)).toEqual(['continue'])
    expect(settleCalls).toHaveLength(0)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    const g = tables.games[0]
    expect(g.status).toBe('active')
    expect(g.result_reason).toBeUndefined()
    // ...and its linkage is not this leave's to clear either.
    expect(g.host_user_id).toBe('user-host')
  })

  it('a replay between the removal and the settlement: the new session is left alone (settled, not finished)', async () => {
    setup('trivia')
    answerWithHandoff = false
    // A successor is seated through the removal (whose own transaction hands over to them); the replay lands right after it.
    afterPlayerDelete = () => Object.assign(tables.games[0], { sessions_played: 2 })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(inTxnSettles).toHaveLength(1)
    // ...so the route's later settlement only observes the new generation: nothing is finished or overwritten.
    expect(settleCalls).toHaveLength(1)
    const g = tables.games[0]
    expect(g.status).toBe('active')
    expect(g.result_reason).toBeUndefined()
    expect(g.pending_host_player_id).toBe(OTHER_PID)
  })
})

describe('DELETE /api/players: a finish observed by the settlement is cleaned up per generation', () => {
  it('a finish of the SAME generation (only session_started_at moved) is cleaned up even when the settlement merely observed it', async () => {
    setup('trivia')
    answerWithHandoff = false
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    // The finish of the same generation committed after the removal (a Start moved session_started_at): the settlement only observes it.
    afterPlayerDelete = () =>
      Object.assign(tables.games[0], {
        status: 'finished',
        result_reason: 'host_ended',
        finished_at: FINISHED_AT,
        session_started_at: 'S2',
      })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleResults[0]).toMatchObject({
      status: 'finished',
      finished_now: false,
      session_changed: true,
      replayed: false,
    })
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished'])
  })

  it('a settlement that OBSERVES the trigger-ended room but loses its response: the retry runs the cleanup', async () => {
    setup('trivia')
    answerWithHandoff = false
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    // The only successor (the nominee) leaves right after the seat is deleted: the delete trigger ends the room in that transaction.
    afterPlayerDelete = () => nomineeLeavesAndTheRoomEnds(OTHER_PID)
    // The first settlement call OBSERVES that finish and its reply is lost: the retry still cleans up the round.
    settleCommitThenLose = 1
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleAttempts).toHaveLength(2)
    expect(settleResults[0]).toMatchObject({ status: 'finished', finished_now: false, finished_at: FINISHED_AT })
    expect(settleResults[1]).toMatchObject({ status: 'finished', finished_now: false, finished_at: FINISHED_AT })
    expect(tables.games[0].status).toBe('finished')
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished'])
  })

  it("a finish that is replaced between the settlement and the cleanup (Play Again, then another host-ended finish) is not this leave's to clean up", async () => {
    setup('trivia')
    answerWithHandoff = false
    tables.rounds = [{ id: 'new', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    afterPlayerDelete = () =>
      Object.assign(tables.games[0], {
        status: 'finished',
        result_reason: 'host_ended',
        finished_at: FINISHED_AT,
        session_started_at: 'S2',
      })
    // The settlement observed the finish at FINISHED_AT; by the time the cleanup reads the row, a NEW session has finished.
    afterSettleAnswer = () => Object.assign(tables.games[0], { finished_at: '2026-05-05T06:06:06.000Z' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleResults[0]).toMatchObject({ status: 'finished', finished_now: false, finished_at: FINISHED_AT })
    // Neither the new session's rounds were closed nor its chat touched by the stale leave.
    expect(tables.rounds.map((r) => r.status)).toEqual(['active'])
  })

  it('a finish of a REPLAYED generation is left to its own leave', async () => {
    setup('trivia')
    answerWithHandoff = false
    tables.rounds = [{ id: 'later', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    afterPlayerDelete = () =>
      Object.assign(tables.games[0], {
        status: 'finished',
        result_reason: 'host_ended',
        finished_at: FINISHED_AT,
        sessions_played: 7,
      })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleResults[0]).toMatchObject({ finished_now: false, session_changed: true, replayed: true })
    expect(tables.rounds.map((r) => r.status)).toEqual(['active'])
  })

  it('a stale nomination reports the changed session', async () => {
    setup('trivia')
    answerWithHandoff = false
    afterPlayerDelete = () => Object.assign(tables.games[0], { status: 'active', sessions_played: 3 })
    await leave()
    // The removal's own transaction already nominated the successor; the route's settlement only reports the changed session.
    expect(inTxnSettles).toHaveLength(1)
    expect(settleResults[0]).toMatchObject({ status: 'settled', session_changed: true })
  })
})

describe('DELETE /api/players: the stale session is never finished by the leave', () => {
  it.each([
    ['session_started_at changed (a start in the same generation)', { status: 'active', session_started_at: 'S2' }],
  ])(
    'a pre-removal finish that misses is not forced; the SETTLEMENT decides against the CURRENT row after the removal: %s',
    async (_name, change) => {
      // A successor stays seated through the guarded removal (so the removal deletes the host seat instead of finishing the
      // game) and leaves right after it: the settlement then sees the host seat absent and nobody left.
      setup('trivia')
      answerWithHandoff = false
      beforeEndCheck = () => Object.assign(tables.games[0], change)
      afterPlayerDelete = () => nomineeLeavesAndTheRoomEnds(OTHER_PID)
      const res = await leave()
      expect(res.status).toBe(200)
      // The end check, bound to the inspected session, did not finish a game whose session moved on.
      expect(endCalls.map((c) => c.status)).toEqual(['continue'])
      expect(removeArgs.length).toBe(1)
      expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
      // The end came from the delete trigger when the nominee left (same generation): the settle step saw the seat absent and only
      // observed it.
      expect(settleCalls).toHaveLength(1)
      expect(settleCalls[0].seatExisted).toBe(false)
      const g = tables.games[0]
      expect(g.status).toBe('finished')
      expect(g.result_reason).toBe('host_ended')
      expect(g.finished_at).toBe(FINISHED_AT)
      // A Start in the SAME generation is the same session: the departed host's linkage is this leave's to clear.
      expect(g.host_user_id).toBeNull()
    }
  )

  it('a replay landing after the removal never lets the settlement finish the NEW generation', async () => {
    setup('trivia')
    // No acknowledgement from the removal: the fallback settlement RUNS after the replay (it is what is under test).
    answerWithHandoff = false
    afterPlayerDelete = () => {
      // (through deletePlayers: the foreign key clears a nomination that points at the removed seat)
      deletePlayers([OTHER_PID])
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
      deletePlayers([HOST_PID])
      Object.assign(tables.games[0], { status: 'active', session_started_at: 'S2', sessions_played: 2 })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleCalls).toHaveLength(1)
    expect(tables.games[0].status).toBe('active')
    expect(tables.games[0].result_reason).toBeUndefined()
  })

  it('a waiting game that STARTED between the leave read and the finish (a bot beside the host) is ended, not left hostless', async () => {
    setup('trivia', { status: 'waiting', session_started_at: null })
    tables.players = [tables.players[0], player('bot', 'Bot', 2, { is_bot: true })]
    beforeEndCheck = () => Object.assign(tables.games[0], { status: 'active', session_started_at: 'S1' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls.map((c) => c.status)).toEqual(['continue'])
    expect(tables.games[0].status).toBe('finished')
    expect(tables.games[0].result_reason).toBe('host_ended')
  })

  it.each([
    ['another existing player took over as host', { host_player_id: OTHER_PID }],
    ['an existing player was nominated', { pending_host_player_id: OTHER_PID }],
  ])('a replayed session where %s is left alone: nothing finished, nothing cleaned up', async (_name, taken) => {
    setup('trivia')
    // OTHER is a real roster row, so the taken-over state is the one the database would hold.
    tables.players = [tables.players[0], tables.players[1]]
    tables.rounds = [{ id: 'r', game_id: 'ABCD', status: 'active', started_at: '2999-01-01T00:00:00.000Z' }]
    // No acknowledgement from the removal: the fallback settlement runs against the replayed row.
    answerWithHandoff = false
    let hookRan = false
    // The replay lands after the guarded removal deleted the seat and before the settlement runs.
    afterPlayerDelete = () => {
      hookRan = true
      Object.assign(tables.games[0], { status: 'active', session_started_at: 'S2', sessions_played: 2, ...taken })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    // The settlement really ran after the replay (and changed nothing of it).
    expect(settleCalls).toHaveLength(1)
    const g = tables.games[0]
    expect(g.status).toBe('active')
    expect(g.result_reason).toBeUndefined()
    expect(g.finished_at).toBeUndefined()
    // The world really moved on: the hook ran, the game is in the replayed session, and the replacement host / nominee
    // is still in place (nothing the stale leave did overwrote it).
    expect(hookRan).toBe(true)
    expect(g.session_started_at).toBe('S2')
    expect(g.sessions_played).toBe(2)
    for (const [key, value] of Object.entries(taken)) expect(g[key]).toBe(value)
    expect(tables.players.map((p) => p.id)).toContain(OTHER_PID)
    // No cleanup of any kind was attempted for a session the leave never finished.
    expect(roundUpdateLog).toEqual([])
    expect(tables.rounds[0].status).toBe('active')
  })
})

describe('DELETE /api/players: an unreachable settle step is an UNRESOLVED handoff, not a retryable one', () => {
  it('retries the CALL itself (the function is idempotent) and still hands off', async () => {
    setup('uno')
    settleFailBudget = 2
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('says so honestly when it cannot be reached, and a second DELETE cannot recover it (the seat is gone)', async () => {
    setup('uno')
    settleFailBudget = 99
    const first = await leave()
    expect(first.status).toBe(500)
    const body = (await first.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again|retry/i)
    // The handoff's outcome is UNKNOWN here (the seat delete's own transaction may have nominated a successor or ended the room): the
    // answer says that, not that the handoff failed.
    expect(body.error).toMatch(/outcome of the host handoff/)
    expect(body.error).not.toMatch(/could not be completed/)
    // The leave itself committed. (This stand-in has no delete trigger, so no nomination shows in the row; in the database the
    // seat delete's transaction nominates or ends the room, whatever happens to the settlement call afterwards.)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    const g = tables.games[0]
    expect(g.pending_host_player_id).toBeNull()
    expect(g.host_player_id).toBeNull()
    expect(g.status).toBe('active')
    // The first request really tried (3 attempts, all unreachable).
    expect(settleAttempts).toHaveLength(3)
    const attempts = settleAttempts.length

    // What a second DELETE with the same resume token actually does: it cannot authenticate, so it neither settles
    // the handoff nor changes anything. Recovery is a manual host transfer, or the idle reaper ending the game.
    const second = await leave()
    expect(second.status).toBeGreaterThanOrEqual(400)
    expect(second.status).toBeLessThan(500)
    // ...and the second DELETE made NO attempt at all: it cannot authenticate.
    expect(settleAttempts).toHaveLength(attempts)
    expect(tables.games[0].pending_host_player_id).toBeNull()
  })

  it('does not replace a failed removal response with the handoff message', async () => {
    setup('uno')
    removal.uno.error = 'Game changed, please try again.'
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBeUndefined()
    expect(body.error).toContain('Game changed')
  })
})

describe('DELETE /api/players: a per-game engine seat delete never erases the seat of a game that finished during the leave', () => {
  // A finish (a normal one, not this leaver's forfeit) commits after the route's reads and before the engine's seat delete.
  it.each(['chess', 'checkers', 'checkers_international', 'ayo', 'tic_tac_toe'])(
    '%s: a host leave whose game finishes before the seat delete keeps the seat and answers the retained leave',
    async (type) => {
      setup(type)
      beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'normal' })
      const res = await leave()
      expect(res.status).toBe(200)
      // The route reports the retained leave, not a plain success (the seat is kept in either case; only the body tells them apart).
      expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
      expect(seatDeleteCalls).toHaveLength(1)
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      // ...and the finished result is untouched (this leave did not end it).
      expect(tables.games[0].result_reason).toBe('normal')
      expect(tables.games[0].status).toBe('finished')
    }
  )

  // The lobby of a heads-up game: the host and one more player, who sits out after the route's end check and before the seat delete.
  it.each(['chess', 'checkers', 'checkers_international', 'ayo', 'tic_tac_toe'])(
    '%s: a host whose only successor sits out before the seat delete ends the room with the host seat KEPT',
    async (type) => {
      setup(type)
      beforeSeatDelete = () => {
        tables.players = tables.players.map((p) => (p.id === OTHER_PID ? { ...p, spectator: true } : p))
      }
      const res = await leave()
      expect(res.status).toBe(200)
      expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
      expect(seatDeleteCalls).toHaveLength(1)
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      expect(tables.games[0]).toMatchObject({ status: 'finished', result_reason: 'host_ended' })
      // The finish the database wrote owes its bookkeeping, once, like any host-left finish.
      expect(bookkeeping.calls).toEqual([['ABCD', FINISHED_AT, false]])
    }
  )

  it('a host-ended room whose cleanup fails is an error (the seat was kept, so the leave can be repeated)', async () => {
    setup('chess')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    beforeSeatDelete = () => {
      tables.players = tables.players.map((p) => (p.id === OTHER_PID ? { ...p, spectator: true } : p))
    }
    failFinishRounds = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
    } finally {
      log.mockRestore()
    }
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('the same leave with the game still open deletes the seat (the guard only refuses a finished game)', async () => {
    setup('chess')
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })
})

describe('DELETE /api/players: retained host leave (forfeit games)', () => {
  const chessFinished = () => {
    setup('chess', { status: 'finished' })
    tables.chess_sessions = [
      {
        game_id: 'ABCD',
        status: 'finished',
        player_white_id: HOST_PID,
        player_black_id: OTHER_PID,
        winner_player_id: OTHER_PID,
        is_draw: false,
        status_message: 'Host left — Other wins!',
      },
    ]
  }

  it('a retried forfeit cleanup removes the seat and clears the departed host linkage (both host fields null)', async () => {
    chessFinished()
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    // ON DELETE SET NULL cleared the seat reference; the settle step cleared the user linkage.
    expect(tables.games[0].host_player_id).toBeNull()
    expect(tables.games[0].host_user_id).toBeNull()
  })

  it('a failed forfeit-cleanup seat delete clears nothing (the seat exists) and the repeat can still resolve it', async () => {
    chessFinished()
    failPlayerDelete = true
    const res = await leave()
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.games[0].host_user_id).toBe('user-host')
    expect(tables.games[0].host_player_id).toBe(HOST_PID)
    expect(gameUpdateLog.filter((u) => 'host_user_id' in u.patch)).toEqual([])
    failPlayerDelete = false
    const retry = await leave()
    expect(retry.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(tables.games[0].host_player_id).toBeNull()
    expect(tables.games[0].host_user_id).toBeNull()
  })

  it.each([
    ['host_player_id and host_user_id', { host_player_id: OTHER_PID, host_user_id: 'user-other' }],
    ['host_player_id only (the user linkage still reads as the outgoing host)', { host_player_id: OTHER_PID }],
    ['host_user_id only (the seat reference still reads null)', { host_user_id: 'user-other' }],
  ])(
    'does not undo a replacement host who took over %s after the leave captured the linkage, before the settle step',
    async (_name, rawClaim) => {
      const claim = rawClaim as { host_player_id?: string; host_user_id?: string }
      chessFinished()
      afterPlayerDelete = () => Object.assign(tables.games[0], claim)
      const res = await leave()
      expect(res.status).toBe(200)
      expect(settleCalls[0].args.p_outgoing_host_user_id).toBe('user-host')
      expect(tables.games[0].host_player_id).toBe(claim.host_player_id ?? null)
      expect(tables.games[0].host_user_id).toBe(claim.host_user_id ?? 'user-host')
    }
  )

  const finishedAt = '2026-01-01T00:00:00.000Z'
  const hostLeft = { status: 'finished', result_reason: 'host_ended', finished_at: finishedAt }

  it.each([
    ['anonymous_messages', ['anonymous_messages', 'anonymous_room_bans']],
    ['secret_message', ['anonymous_messages', 'anonymous_room_bans']],
  ])('%s: a later leave of the retained host finishes the pending wipe of the room', async (type, wiped) => {
    setup(type, hostLeft)
    for (const t of wiped) tables[t] = [{ id: `${t}-old`, game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
    // A second room with rows of its own (a different game id) that must survive.
    tables.games.push({
      id: 'OTHR',
      status: 'finished',
      game_type: type,
      result_reason: 'host_ended',
      finished_at: finishedAt,
    })
    for (const t of wiped)
      tables[t].push({ id: `${t}-other-room`, game_id: 'OTHR', created_at: '2025-12-31T23:59:00.000Z' })
    const res = await leave()
    expect(res.status).toBe(200)
    for (const t of wiped) expect(tables[t].map((r) => r.game_id)).toEqual(['OTHR'])
  })

  it('codewords: the pending chat wipe reaches only messages written up to the finish', async () => {
    setup('codewords', hostLeft)
    tables.codewords_messages = [
      { id: 'old', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' },
      { id: 'newer-session', game_id: 'ABCD', created_at: '2026-01-02T00:00:00.000Z' },
      { id: 'other-room', game_id: 'OTHR', created_at: '2025-12-31T23:59:00.000Z' },
    ]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.codewords_messages.map((r) => r.id)).toEqual(['newer-session', 'other-room'])
  })

  it('codewords: the wipe compares instants (microseconds included), not renderings of them', async () => {
    const at = '2026-05-05T05:05:05.000Z'
    setup('codewords', { ...hostLeft, finished_at: at })
    tables.codewords_messages = [
      { id: 'at-finish', game_id: 'ABCD', created_at: '2026-05-05T05:05:05.000000+00:00' },
      { id: 'newer-100us', game_id: 'ABCD', created_at: '2026-05-05T05:05:05.000100+00:00' },
    ]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.codewords_messages.map((r) => r.id)).toEqual(['newer-100us'])
  })

  it('a failing session wipe fails the leave (repeatable: the seat is retained), and the next leave finishes it', async () => {
    setup('anonymous_messages', hostLeft)
    tables.anonymous_messages = [{ id: 'a', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
    wipeFailBudget = 1
    const first = await leave()
    expect(first.status).toBe(500)
    expect(tables.anonymous_messages).toHaveLength(1)
    const retry = await leave()
    expect(retry.status).toBe(200)
    expect(tables.anonymous_messages).toEqual([])
  })

  it('never wipes while the game is live again (Play Again) or was finished for another reason', async () => {
    for (const extra of [{ status: 'active' }, { result_reason: 'admin_ended' }]) {
      setup('codewords', { ...hostLeft, ...extra })
      tables.codewords_messages = [{ id: 'm', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
      await leave()
      expect(tables.codewords_messages).toHaveLength(1)
    }
  })
})

describe('DELETE /api/players: removal disposition is carried separately from the HTTP status', () => {
  it('a Codewords delete that is rejected with the seat still present (settlement unreachable): a fresh read confirms it, the removal error stands alone and the leave can be repeated', async () => {
    setup('codewords')
    failPlayerDelete = true
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBeUndefined()
    expect(body.error).toBeTruthy()
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('a Codewords delete that COMMITTED but lost its response: original error preserved and handoff unresolved', async () => {
    setup('codewords')
    deleteCommitsButErrors = true
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).toBeTruthy()
    // The seat is gone, so the old resume token cannot retry: the response must not advise it.
    expect(body.error).not.toMatch(/try again|retry/i)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })

  it('...and a seat the read-back CONFIRMS gone is said to be gone, while an unreadable one keeps the "unknown" wording', async () => {
    setup('codewords')
    deleteCommitsButErrors = true
    settleFailBudget = 99
    const gone = (await (await leave()).json()) as { error: string; removalError?: string }
    expect(gone.error).toMatch(/You left the game/)
    expect(gone.removalError).toBeTruthy()

    setup('codewords')
    deleteCommitsButErrors = true
    settleFailBudget = 99
    // The delete commits, then the read-back itself fails.
    afterPlayerDelete = () => {
      failPlayersRead = true
    }
    const unknown = (await (await leave()).json()) as { error: string; handoff?: string }
    expect(unknown.handoff).toBe('unresolved')
    expect(unknown.error).toMatch(/may or may not have completed/)
    expect(unknown.error).toMatch(/outcome of the host handoff is unknown/)
    expect(unknown.error).not.toMatch(/could not be completed/)
  })

  it('a Codewords seat CONFIRMED retained (the game finished first) with an unreachable settle step is retryable', async () => {
    setup('codewords')
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBeUndefined()
    expect(body.error).toMatch(/try again/i)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('a committed Codewords leave (acknowledged handoff) whose team reconcile fails reports that they LEFT, with the repair pending, and no retry advice', async () => {
    setup('codewords')
    removal.reconcileError = 'cleanup failed'
    settleFailBudget = 99
    const res = await leave()
    // Not a 500: the seat is gone and the resume token can no longer retry; the board read repairs the roster.
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'pending' })
    // The handoff committed with the seat deletion and is not settled a second time (the failing settlement is never tried).
    expect(settleCalls).toHaveLength(0)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('a Codewords removal error whose seat is still there keeps the error (a retry still works)', async () => {
    setup('codewords')
    removalRejected = 'present'
    const res = await leave()
    expect(res.status).toBe(500)
    expect(((await res.json()) as { error: string }).error).not.toMatch(/may or may not/)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('a Codewords removal error whose seat cannot be read back is an uncertain outcome, not a clean error', async () => {
    setup('codewords')
    removalRejected = 'unreadable'
    const res = await leave()
    expect(res.status).toBe(500)
    expect(((await res.json()) as { error: string }).error).toMatch(/may or may not have completed/)
  })
})

describe('DELETE /api/players: an ORDINARY Codewords leave whose removal reports an error', () => {
  const ordinaryLeave = () =>
    DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId: THIRD_PID, resumeToken: 'YYYY8888' }),
      })
    )
  const withThird = () => {
    setup('codewords')
    tables.players.push(player(THIRD_PID, 'Third', 3, { resume_token: 'YYYY8888' }))
  }

  it('a delete that committed with its reply lost is a confirmed departure with the team repair pending (the token cannot retry)', async () => {
    withThird()
    deleteCommitsButErrors = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await ordinaryLeave()
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'pending' })
    } finally {
      log.mockRestore()
    }
    expect(tables.players.map((p) => p.id)).not.toContain(THIRD_PID)
  })

  it('a rejected removal whose seat is still there keeps the removal error (a retry works)', async () => {
    withThird()
    removalRejected = 'present'
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await ordinaryLeave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).not.toMatch(/may or may not/)
    } finally {
      log.mockRestore()
    }
    expect(tables.players.map((p) => p.id)).toContain(THIRD_PID)
  })

  it('an unreadable seat is reported as uncertain, never as a clean error or a departure', async () => {
    withThird()
    removalRejected = 'unreadable'
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await ordinaryLeave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).toMatch(/may or may not have completed/)
    } finally {
      log.mockRestore()
    }
  })
})

describe('DELETE /api/players: a host leave that finds its own generation already ended by the host', () => {
  // Another leave committed the host-ended finish after this one passed its end check; the removal answers `game_finished` with the
  // finish's identity, and the seat is kept. The session-bound cleanup that request may not have completed is retried here (not the
  // bookkeeping, which belongs to the request that committed the finish).
  const alreadyEnded = () =>
    Object.assign(tables.games[0], { status: 'finished', result_reason: 'host_ended', finished_at: FINISHED_AT })

  it('generic: the cleanup is retried and the leave is reported retained', async () => {
    setup('trivia')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    beforeSeatDelete = alreadyEnded
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.rounds?.[0].status).not.toBe('active')
    expect(bookkeeping.calls).toEqual([])
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('generic: a cleanup that fails again is an error (the seat is kept, so the leave can be repeated)', async () => {
    setup('trivia')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    beforeSeatDelete = alreadyEnded
    failFinishRounds = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { retained?: boolean }).retained).toBeUndefined()
    } finally {
      log.mockRestore()
    }
    expect(bookkeeping.calls).toEqual([])
  })

  it('Codewords: a cleanup that fails again is an error too', async () => {
    setup('codewords')
    beforeSeatDelete = alreadyEnded
    wipeFailBudget = 99
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await leave()).status).toBe(500)
    } finally {
      log.mockRestore()
    }
    expect(bookkeeping.calls).toEqual([])
  })

  it("a finish of ANOTHER generation is not this leave's to clean up", async () => {
    setup('trivia')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    beforeSeatDelete = () => Object.assign(alreadyEnded(), { sessions_played: 9 })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.rounds?.[0].status).toBe('active')
    expect(bookkeeping.calls).toEqual([])
  })
})

describe('DELETE /api/players: a finish that lands after the status was read never loses a seat', () => {
  it.each(['codewords', 'trivia'])(
    '%s: a non-host leave whose game finishes right before the delete keeps the seat and answers a retained leave',
    async (type) => {
      setup(type)
      tables.players.push(player(THIRD_PID, 'Third', 3, { resume_token: 'YYYY8888' }))
      beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
      const res = await DELETE(
        new NextRequest('https://x.test/api/players', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ gameCode: 'abcd', playerId: THIRD_PID, resumeToken: 'YYYY8888' }),
        })
      )
      expect(res.status).toBe(200)
      expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
      expect(tables.players.map((p) => p.id)).toContain(THIRD_PID)
    }
  )

  it('a Codewords HOST whose game finished (another reason) between the capture and the end check keeps the seat', async () => {
    setup('codewords')
    beforeEndCheck = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    // The seat belongs to a result now: not deleted, no handoff written.
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBeNull()
    expect(endCalls).toEqual([expect.objectContaining({ status: 'continue', game_status: 'finished' })])
  })

  it.each([
    ['host-ended', { result_reason: 'host_ended' }],
    ['finished another way', { result_reason: 'admin_ended' }],
  ])(
    'a Codewords host leave whose generation was replayed AND finished (%s) before the end check keeps the seat and cleans up nothing of that other session',
    async (name, reason) => {
      setup('codewords')
      tables.codewords_messages = [{ id: 'b-chat', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
      tables.rounds = [{ id: 'r-b', game_id: 'ABCD', status: 'active', started_at: '2025-12-31T23:00:00.000Z' }]
      // Generation B opened (Play Again) and finished before the locked end check of the leave that inspected generation A.
      beforeEndCheck = () =>
        Object.assign(tables.games[0], {
          status: 'finished',
          sessions_played: 2,
          session_started_at: 'S2',
          finished_at: '2026-01-01T00:00:00.000Z',
          ...reason,
        })
      const res = await leave()
      expect(res.status).toBe(200)
      expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
      expect(endCalls.map((c) => c.status)).toEqual([name === 'host-ended' ? 'finished' : 'continue'])
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      // The finish is another session's: its chat and rounds are not this stale leave's to close or wipe.
      expect(tables.codewords_messages).toHaveLength(1)
      expect(roundUpdateLog).toEqual([])
      expect(tables.rounds[0].status).toBe('active')
    }
  )

  it('a Codewords host whose game finishes AFTER the end check but before the delete keeps the seat (the delete itself is conditional)', async () => {
    setup('codewords')
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBeNull()
  })

  it('a Word Rush leave whose game finished before the delete leaves the roster change alone (the compensation writes by game id and would clobber a replay)', async () => {
    setup('word_rush')
    wordRushSync.rollback = { session_id: 'S', roster: [HOST_PID, OTHER_PID], prompt_setter_player_id: null }
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(wordRushSync.reverts).toEqual([])
  })

  it('a Word Rush host leave captured in another generation answers a 409 and never writes the new session', async () => {
    setup('word_rush')
    wordRushSync.rollback = { session_id: 'S', roster: [HOST_PID, OTHER_PID], prompt_setter_player_id: null }
    beforeSeatDelete = () => Object.assign(tables.games[0], { sessions_played: 9 })
    const res = await leave()
    expect(res.status).toBe(409)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(wordRushSync.reverts).toEqual([])
  })

  it('a Word Rush removal that failed with the seat still there undoes the roster change (as before)', async () => {
    setup('word_rush')
    wordRushSync.rollback = { session_id: 'S', roster: [HOST_PID, OTHER_PID], prompt_setter_player_id: null }
    removalRejected = 'present'
    const res = await leave()
    expect(res.status).toBe(500)
    expect(wordRushSync.reverts).toEqual([wordRushSync.rollback])
  })

  it('a Word Rush leave that deleted the seat keeps the roster change', async () => {
    setup('word_rush')
    wordRushSync.rollback = { session_id: 'S', roster: [HOST_PID, OTHER_PID], prompt_setter_player_id: null }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(wordRushSync.reverts).toEqual([])
  })

  it('a still-open game deletes the seat as before', async () => {
    setup('codewords')
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })
})

describe('DELETE /api/players: a finish that landed before the host capture is seen by every removal helper', () => {
  it('a game finished (another reason) between the session read and the host-capture read: the removal helper never runs', async () => {
    setup('uno')
    afterFirstGamesRead = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(removalCalls).toBe(0)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('a game finished (another reason) between the capture and the end check: the removal helper never runs', async () => {
    setup('uno')
    beforeEndCheck = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(removalCalls).toBe(0)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })
})

describe('DELETE /api/players: a known-retained seat is never reported as an unresolved handoff', () => {
  it('a retained finished-game leave whose settle step is unreachable answers a retryable error, and the repeat works', async () => {
    setup('uno', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    settleFailBudget = 99
    const first = await leave()
    expect(first.status).toBe(500)
    const body = (await first.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBeUndefined()
    expect(body.error).toMatch(/try again/i)
    // The seat is retained, so the resume token still works.
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    settleFailBudget = 0
    const retry = await leave()
    expect(retry.status).toBe(200)
  })

  it('a retained seat whose resume token was rotated by another device is not offered a retry that cannot work', async () => {
    setup('uno', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    settleFailBudget = 99
    // Another device continues the seat after this leave authorized the old token.
    onSettleFail = () => {
      tables.players.find((p) => p.id === HOST_PID)!.resume_token = 'ROTATED1'
    }
    const res = await leave()
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again|retry/i)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('a SEAT THAT WAS DELETED with an unreachable settle step is still reported as unresolved, never as retryable', async () => {
    setup('uno')
    settleFailBudget = 99
    const res = await leave()
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again|retry/i)
  })
})

describe('DELETE /api/players: a pending nominee counts only while it is ELIGIBLE (same rule as the SQL)', () => {
  it('a spectator nominee with an eligible player remaining is replaced by the eligible player', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3, { spectator: true }))
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('a bot nominee is replaced the same way', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3, { is_bot: true }))
    await leave()
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('an eligible nominee is kept', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3))
    await leave()
    expect(tables.games[0].pending_host_player_id).toBe(THIRD_PID)
  })
})

describe('DELETE /api/players: an engine that KEEPS a finisher seat reports it, and a failed settlement is retryable', () => {
  it('an active host who is already in finish_order keeps the seat: unreachable settlement answers a retryable error, not "you left"', async () => {
    setup('uno')
    keepSeat = true
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBeUndefined()
    expect(body.error).toMatch(/try again/i)
    expect(body.error).not.toMatch(/you left|without a host/i)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('a seat the engine really deleted is still reported unresolved when the settlement is unreachable', async () => {
    setup('uno')
    settleFailBudget = 99
    const res = await leave()
    expect(((await res.json()) as { handoff?: string }).handoff).toBe('unresolved')
  })
})

describe('DELETE /api/players: a forfeit cleanup whose delete response was lost', () => {
  it('carries the uncertain deletion into the handoff response (the old token cannot retry)', async () => {
    setup('chess', { status: 'finished' })
    tables.chess_sessions = [
      {
        game_id: 'ABCD',
        status: 'finished',
        player_white_id: HOST_PID,
        player_black_id: OTHER_PID,
        winner_player_id: OTHER_PID,
        is_draw: false,
        status_message: 'Host left — Other wins!',
      },
    ]
    playerDeleteLosesResponse = true
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string; removalError?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again|retry/i)
    expect(body.removalError).toBeTruthy()
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })
})

describe('DELETE /api/players: a leave whose host state cannot be read deletes nothing', () => {
  it.each(['chess', 'trivia', 'codewords'])(
    '%s: the host-state read fails, so the answer is a retryable error and no seat is removed or settled',
    async (type) => {
      setup(type, { status: 'waiting' })
      failHostStateRead = true
      const res = await leave()
      expect(res.status).toBe(503)
      expect(removeArgs).toEqual([])
      expect(settleCalls).toHaveLength(0)
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      // The same leave goes through once the read works again.
      failHostStateRead = false
      expect((await leave()).status).toBe(200)
    }
  )
})

describe('DELETE /api/players: joiners mode removes the participant and the seat in ONE guarded database step', () => {
  it('passes the participant name to the same conditional removal, and deletes both', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    // An UNLINKED seat: matched by its name alone, and the matching participant row must really go (not just be named).
    tables.participants = [{ id: 'p-host', game_id: 'ABCD', name: 'Host' }]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(removeArgs[0]).toMatchObject({ p_participant_name: 'Host' })
    expect(participantDeletes).toEqual(['Host'])
    expect(tables.participants).toEqual([])
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })

  it('a finish that lands before the delete keeps BOTH rows and answers a retained leave', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    // An UNLINKED seat's participant (matched by name): an eager delete outside the guarded removal would take it.
    tables.participants = [{ id: 'p-host', game_id: 'ABCD', name: 'Host' }]
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(participantDeletes).toEqual([])
    expect(tables.participants.map((r) => r.id)).toEqual(['p-host'])
  })

  it('a seat renamed while it is being removed: nothing is deleted (both rows survive) and the leave reports the refusal', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    tables.participants = [{ id: 'p-host', game_id: 'ABCD', name: 'Host' }]
    // The rename lands between the route's read (which passes the name 'Host') and the locked removal.
    beforeSeatDelete = () => {
      tables.players = tables.players.map((p) => (p.id === HOST_PID ? { ...p, name: 'Renamed' } : p))
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      // a definite refusal before any write (a conflict a new request resolves), not a storage failure
      expect(res.status).toBe(409)
      expect(((await res.json()) as { error: string }).error).toMatch(/renamed/i)
    } finally {
      log.mockRestore()
    }
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(participantDeletes).toEqual([])
    expect(tables.participants.map((r) => r.id)).toEqual(['p-host'])
  })

  it('other modes never pass a participant name', async () => {
    setup('trivia')
    await leave()
    expect(removeArgs[0]).not.toHaveProperty('p_participant_name')
  })
})

describe('DELETE /api/players: the lost response of a delete that the SQL guards refused', () => {
  it('a finish that wins and a lost response overlap: the seat is NOT deleted, so it is retained (a repeatable error)', async () => {
    setup('trivia')
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    deleteCommitsButErrors = true
    const res = await leave()
    // The answer was lost, but the read-back proves the seat survived: a plain repeatable error.
    expect(res.status).toBe(500)
    expect(((await res.json()) as { handoff?: string }).handoff).toBeUndefined()
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })
})

describe('DELETE /api/players: a joiners-mode delete whose response was lost still committed BOTH rows', () => {
  it('deletes the participant and the seat, then reports the error; the read-back sees the seat gone and the leave goes through', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    tables.participants = [
      { id: 'p-host', game_id: 'ABCD', name: 'Host' },
      { id: 'p-same-name', game_id: 'ABCD', name: 'Host' },
    ]
    Object.assign(tables.players[0], { participant_id: 'p-host' })
    deleteCommitsButErrors = true
    const res = await leave()
    expect(res.status).toBe(200)
    expect(participantDeletes).toEqual(['Host'])
    // Only the seat's OWN linked participant row went with it; a same-named participant of someone else stays.
    expect(tables.participants.map((r) => r.id)).toEqual(['p-same-name'])
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })
})

describe('DELETE /api/players: a per-game helper whose delete response was lost', () => {
  it('the delete committed, the response was lost and the handoff settled: a confirmed departure for any game (no team repair outside Codewords)', async () => {
    setup('uno')
    removal.uno.error = 'Something went wrong. Please try again.'
    removal.uno.onCall = () => deletePlayers([HOST_PID])
    const res = await leave()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true })
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('the same lost response with the seat still there keeps the removal error (a retry still works)', async () => {
    setup('uno')
    removal.uno.error = 'Something went wrong. Please try again.'
    const res = await leave()
    expect(res.status).toBe(500)
    expect(((await res.json()) as { left?: boolean }).left).toBeUndefined()
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('the seat is gone (the delete committed) and the settle step is unreachable: unresolved, no retry advice', async () => {
    setup('uno')
    removal.uno.error = 'Something went wrong. Please try again.'
    removal.uno.onCall = () => deletePlayers([HOST_PID])
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string; removalError?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again|retry/i)
    expect(body.removalError).toBeTruthy()
  })

  it('the seat is still there (the delete was rejected): the removal error stands alone and the leave is repeatable', async () => {
    setup('uno')
    removal.uno.error = 'Game changed, please try again.'
    settleFailBudget = 99
    const res = await leave()
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBeUndefined()
    expect(body.error).toContain('Game changed')
  })

  it('the seat cannot be read back: reported unresolved rather than claimed retryable', async () => {
    setup('uno')
    removal.uno.error = 'Game changed, please try again.'
    removal.uno.onCall = () => {
      failPlayersRead = true
    }
    settleFailBudget = 99
    const res = await leave()
    expect(((await res.json()) as { handoff?: string }).handoff).toBe('unresolved')
  })
})

describe('DELETE /api/players: a pending nominee who stopped being eligible does not keep the host alive', () => {
  it('the host leaving with only a spectator nominee left ends the game BEFORE the seat is removed', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players = [player(HOST_PID, 'Host', 1), player(THIRD_PID, 'Third', 3, { spectator: true })]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls).toEqual([{ status: 'finished', finished_now: true, finished_at: FINISHED_AT }])
    // The finished game keeps the host's seat (and their results).
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.games[0].result_reason).toBe('host_ended')
    expect(removalCalls).toBe(0)
  })

  it('an ELIGIBLE nominee keeps the handoff path: the end check answers continue and the seat is removed', async () => {
    setup('uno', { pending_host_player_id: OTHER_PID, pending_host_nominated_at: 'T' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls).toEqual([{ status: 'continue', game_status: 'active' }])
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })
})

describe('DELETE /api/players: the Codewords team is captured before the seat goes', () => {
  it("passes the departing player's seeded team to the reconciliation after the seat is deleted", async () => {
    setup('codewords')
    await leave()
    expect(removal.reconcileTeams).toEqual(['red'])
    // The team was captured BEFORE the seat (and its role row) went: reconciliation runs after the deletion.
    expect(removal.seatPresentAtReconcile).toEqual([false])
  })
})

describe('DELETE /api/players: joiners mode keeps or removes the participant row WITH the seat', () => {
  const participants = () => [
    { id: 'p-host', game_id: 'ABCD', name: 'Host' },
    { id: 'p-same-name', game_id: 'ABCD', name: 'Host' },
    { id: 'p-other', game_id: 'ABCD', name: 'Other' },
  ]
  const link = () => Object.assign(tables.players[0], { participant_id: 'p-host' })

  it('a successful removal deletes the seat and ITS participant row, nothing else', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    tables.participants = participants()
    link()
    await leave()
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    // The linked row went; the same-named one of someone else did not (and does not after a repeat of the leave).
    expect(tables.participants.map((r) => r.id)).toEqual(['p-same-name', 'p-other'])
    const repeat = await leave()
    expect(repeat.status).toBeGreaterThanOrEqual(400)
    expect(tables.participants.map((r) => r.id)).toEqual(['p-same-name', 'p-other'])
  })

  it('a finish that wins keeps BOTH rows (no direct participant delete happens before the guarded step)', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    tables.participants = participants()
    link()
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    await leave()
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.participants.map((r) => r.id)).toEqual(['p-host', 'p-same-name', 'p-other'])
  })
})

describe('DELETE /api/players: a Codewords room reopened between the two status reads takes the removal path', () => {
  it('the newer (waiting) status selects the removal: the seat is deleted, not answered as a retained leave', async () => {
    setup('codewords', { status: 'finished', result_reason: 'admin_ended' })
    // Play Again reopens the room right after the first read authorised the leave.
    afterFirstGamesRead = () => Object.assign(tables.games[0], { status: 'waiting', result_reason: null })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBeUndefined()
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })
})

describe('DELETE /api/players: a retained seat is re-checked before "try again" is advised', () => {
  it('the seat was deleted while the settlement was unreachable: the unresolved response, never a retry the token cannot honour', async () => {
    setup('trivia', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    settleFailBudget = 99
    onSettleFail = () => deletePlayers([HOST_PID])
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again/i)
  })

  it('the seat is still there: a plain repeatable error', async () => {
    setup('trivia', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBeUndefined()
    expect(body.error).toMatch(/try again/i)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })
})

describe('DELETE /api/players: a failed cleanup after the removal finished the game is not a successful leave', () => {
  it('generic: the seat is kept and the answer is an error, so a repeat leave can rerun the cleanup', async () => {
    setup('trivia')
    Object.assign(tables.games[0], { host_player_id: HOST_PID })
    // (started before the finish: the finish-bounded round close can match it once the cleanup works again)
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    failFinishRounds = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { retained?: boolean }).retained).toBeUndefined()
      expect(tables.games[0].result_reason).toBe('host_ended')
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      expect(tables.rounds[0].status).toBe('active')
      // The repeat leave (the seat was kept) reruns the cleanup and closes the round.
      failFinishRounds = false
      const retry = await leave()
      expect(retry.status).toBe(200)
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      expect(tables.rounds[0].status).toBe('finished')
    } finally {
      log.mockRestore()
    }
  })

  it('Codewords: the same, through the Codewords removal', async () => {
    setup('codewords')
    Object.assign(tables.games[0], { host_player_id: HOST_PID })
    // A successor is eligible for the pre-removal end check and leaves before the removal decides.
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    wipeFailBudget = 99
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
    } finally {
      log.mockRestore()
    }
    expect(tables.games[0].result_reason).toBe('host_ended')
    expect(removeArgs.some((a) => (a as { p_host_leave?: boolean }).p_host_leave)).toBe(true)
    // Codewords owns no durable bookkeeping marker: only Word Rush asks for one.
    expect(removeArgs.every((a) => (a as { p_track_bookkeeping?: boolean }).p_track_bookkeeping === false)).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })
})

describe('DELETE /api/players: the name fallback only considers participants no seat references', () => {
  it('an unlinked seat leaves; a same-named participant linked to ANOTHER seat is neither counted nor deleted', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    tables.participants = [
      { id: 'p-free', game_id: 'ABCD', name: 'Host' },
      { id: 'p-other', game_id: 'ABCD', name: 'Host' },
    ]
    // the other seat is linked to p-other; the leaving host seat has no link
    tables.players = tables.players.map((p) => (p.id === OTHER_PID ? { ...p, participant_id: 'p-other' } : p))
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.participants.map((r) => r.id)).toEqual(['p-other'])
  })
})

describe('DELETE /api/players: an unlinked seat whose name matches several participants', () => {
  it('is refused before anything is deleted: the seat and both participants stay, and the answer is an error', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    tables.participants = [
      { id: 'p1', game_id: 'ABCD', name: 'Host' },
      { id: 'p2', game_id: 'ABCD', name: 'Host' },
    ]
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      // A conflict the host resolves (rename / remove the duplicate), not a server error and not advice to the leaver.
      expect(res.status).toBe(409)
      expect(((await res.json()) as { error: string }).error).toMatch(/host should rename or remove the duplicate/)
    } finally {
      log.mockRestore()
    }
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.participants.map((r) => r.id)).toEqual(['p1', 'p2'])
  })
})

describe('DELETE /api/players: a Codewords departure whose team repair fails', () => {
  it('an ordinary player (no host handoff) whose seat deletion is confirmed reports left with the repair pending, not a 500', async () => {
    setup('codewords')
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    removal.reconcileError = 'cleanup failed'
    const res = await DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId: OTHER_PID, resumeToken: 'ZZZZ9999' }),
      })
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'pending' })
    expect(tables.players.map((p) => p.id)).not.toContain(OTHER_PID)
  })
})

describe('DELETE /api/players: a per-game engine removal that reports only an error', () => {
  it('Ludo: an error whose seat cannot be read back is "may or may not have completed", not the bare removal error', async () => {
    setup('ludo')
    ludo.error = 'ludo failed'
    answerWithHandoff = false
    ludo.onCall = () => {
      failPlayersRead = true
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).toMatch(/may or may not/i)
    } finally {
      log.mockRestore()
    }
  })

  it('Ludo: an error whose seat is confirmed still there keeps the original error', async () => {
    setup('ludo')
    ludo.error = 'ludo failed'
    const res = await leave()
    expect(res.status).toBe(500)
    expect(((await res.json()) as { error: string }).error).toBe('ludo failed')
  })
})

describe('DELETE /api/players: the unresolved response does not claim what could not be checked', () => {
  it('a removal error whose seat cannot be read back is neither a retained leave nor a completed one', async () => {
    setup('trivia')
    failPlayerDelete = true
    beforeSeatDelete = () => {
      failPlayersRead = true
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).toMatch(/could not confirm/i)
    } finally {
      log.mockRestore()
    }
  })

  it('a seat that cannot be read back is neither "you left" nor "try again"', async () => {
    setup('trivia', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    settleFailBudget = 99
    // The players read fails only once the settlement has failed (the seat re-check), not for the earlier authority read.
    onSettleFail = () => {
      failPlayersRead = true
    }
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).toMatch(/may or may not/i)
    expect(body.error).not.toMatch(/^You left the game/)
  })
})

describe('DELETE /api/players: the last successor leaves between the end check and the seat removal', () => {
  it('the removal finishes the game as host_ended in the same locked check, keeps the seat, and runs the finish bookkeeping and cleanup', async () => {
    setup('trivia')
    Object.assign(tables.games[0], { host_player_id: HOST_PID })
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    // Eligible when the end check ran; gone by the time the seat removal runs.
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(removeArgs[0].p_host_leave).toBe(true)
    // The marker is written only for Word Rush.
    expect(removeArgs[0].p_track_bookkeeping).toBe(false)
    expect(tables.games[0].status).toBe('finished')
    expect(tables.games[0].result_reason).toBe('host_ended')
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    // The cleanup ran bound to the finish the database wrote.
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished'])
    // ...and so did the finish's bookkeeping, independently of the round cleanup.
    expect(bookkeeping.calls).toEqual([['ABCD', expect.any(String), false]])
  })

  it('the last successor RECORDS a leave (seat kept) between the end check and the removal: the guarded removal counts nobody eligible, finishes the game and keeps the host seat', async () => {
    setup('word_rush')
    // Eligible when the end check ran; recorded as having left (the seat itself stays) by the time the removal runs.
    beforeSeatDelete = () => {
      tables.word_rush_sessions = [{ id: 'WR-S1', game_id: 'ABCD', leavers: [OTHER_PID] }]
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(removeArgs[0].p_host_leave).toBe(true)
    // Word Rush's finish is the one that owes durable bookkeeping.
    expect(removeArgs[0].p_track_bookkeeping).toBe(true)
    expect(tables.games[0].status).toBe('finished')
    expect(tables.games[0].result_reason).toBe('host_ended')
    expect(tables.players.map((p) => p.id)).toEqual(expect.arrayContaining([HOST_PID, OTHER_PID]))
  })
})

describe('PATCH /api/players on a finished Codewords game', () => {
  it('is still rejected: only DELETE may reach the finished-game leave branch', async () => {
    setup('codewords', { status: 'finished' })
    const { PATCH } = await import('./route')
    const res = await PATCH(
      new NextRequest('https://x.test/api/players', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId: HOST_PID, playerName: 'Renamed', resumeToken: TOKEN }),
      })
    )
    expect(res.status).toBe(400)
    expect(tables.players.find((p) => p.id === HOST_PID)?.name).toBe('Host')
  })
})

describe('DELETE /api/players: a host-token removal of the current host seat', () => {
  const HOST_TOKEN = 'host-token-1'
  const removeWithHostToken = (playerId: string) =>
    DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId, hostToken: HOST_TOKEN }),
      })
    )

  // Decided: such a removal carries no host-leave handoff, so the locked database row refuses it, and the route answers a definite 400 that
  // says what to do (leave from the host's own seat), NOT the "game was reset" 409 (nothing is stale, and a retry would only repeat it).
  it.each(['codewords', 'trivia'])(
    '%s: refused with a 400 that is not the stale-leave 409; the seat stays',
    async (type) => {
      setup(type, { host_token: HOST_TOKEN })
      const res = await removeWithHostToken(HOST_PID)
      expect(res.status).toBe(400)
      const { error } = (await res.json()) as { error: string }
      expect(error).toMatch(/host's own seat/)
      expect(error).not.toMatch(/reset/)
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    }
  )

  it.each(['codewords', 'trivia'])('%s: the host token still removes any OTHER player', async (type) => {
    setup(type, { host_token: HOST_TOKEN })
    const res = await removeWithHostToken(OTHER_PID)
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(OTHER_PID)
  })
})
