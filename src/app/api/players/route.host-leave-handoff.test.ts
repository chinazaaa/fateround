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
// Word Rush leaves go through leaveWordRushPlayer (one database function plus the application's round decision, covered by
// word-rush-leave.test.ts and supabase/tests/settle-host-leave.sql). Here its OUTCOME is scripted and every call recorded.
const wordRush = vi.hoisted(() => ({
  outcome: { status: 'deleted' } as { status: string; [key: string]: unknown },
  calls: [] as Array<{ playerId: string; opts: unknown }>,
  /** Runs when the leave is called (the world moves on while it runs). */
  onLeave: null as (() => void) | null,
}))
vi.mock('@/lib/word-rush-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/word-rush-server')>()),
  leaveWordRushPlayer: async (_s: unknown, _g: string, playerId: string, opts: unknown) => {
    wordRush.calls.push({ playerId, opts })
    wordRush.onLeave?.()
    // A host leave of ANOTHER generation changes nothing (the database rejects it before touching anything).
    const hostLeave = (
      opts as { hostLeave?: { sessionsPlayed: number | null; sessionStartedAt: string | null } } | undefined
    )?.hostLeave
    if (hostLeave && tables.games[0].sessions_played !== hostLeave.sessionsPlayed) return { status: 'session_changed' }
    // A `deleted` outcome means the database deleted the seat.
    if (wordRush.outcome.status === 'deleted') {
      const g = tables.games[0]
      const wasHost = g.host_player_id === playerId
      deletePlayers([playerId])
      // A durable host leave: the database settles the handoff in the transaction that deletes the seat.
      if (hostLeave && wasHost && wordRush.outcome.durableHandoff) {
        settleModel(
          {
            p_game_id: g.id as string,
            p_outgoing_player_id: playerId,
            p_outgoing_host_user_id: (g.host_user_id as string | null) ?? null,
            p_session_started_at: hostLeave.sessionStartedAt as string | null,
            p_sessions_played: hostLeave.sessionsPlayed,
            p_track_bookkeeping: true,
          },
          true
        )
      }
    }
    return wordRush.outcome
  },
}))
// The bookkeeping a host-left finish owes is resumed by claiming its durable marker (recoverFinishBookkeeping).
const recovery = vi.hoisted(() => ({
  /** Pinned answer for the own-finish recovery (null: the host-left bookkeeping state below). */
  state: null as string | null,
  calls: 0,
  games: (() => []) as () => unknown[],
}))
const bookkeeping = vi.hoisted(() => ({
  calls: [] as string[],
  /** The finish each claim was bound to (null: unbound). */
  expected: [] as Array<string | null>,
  state: 'none' as string,
  throws: false,
  /** Runs while the bookkeeping is in progress (the world moves on: a replay that ends again). */
  during: null as (() => void) | null,
}))
vi.mock('@/lib/game-finish', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/game-finish')>()),
  recoverFinishBookkeeping: async (_s: unknown, gameId: string, expectedFinishedAt?: string) => {
    bookkeeping.calls.push(gameId)
    bookkeeping.expected.push(expectedFinishedAt ?? null)
    recovery.calls++
    bookkeeping.during?.()
    if (bookkeeping.throws) throw new Error('recovery threw')
    const state = recovery.state ?? bookkeeping.state
    // `done` clears the marker (the bookkeeping completed).
    if (state === 'done') {
      const g = recovery.games()[0] as Record<string, unknown> | undefined
      if (g) g.finish_bookkeeping = null
    }
    return { state, ...(state === 'error' ? { error: 'claim failed' } : {}) }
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
/** Deleting a players row fails (the forfeit cleanup cannot remove the seat). */
let failPlayerDelete = false
/** A players DELETE commits and then reports an error (its response was lost). */
let playerDeleteLosesResponse = false
/** Reading the players table fails (the read-back after an ambiguous delete cannot tell what happened). */
let failPlayersRead = false
/** The games read that captures the Word Rush session identity before the roster change fails. */
let failGamesSessionRead = false
/** Runs right after a players delete committed (and its ON DELETE SET NULL ran): e.g. a claim lands. */
let afterPlayerDelete: (() => void) | null = null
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
    lte: (k: string, v: string) => (filters.push((r) => r[k] != null && (r[k] as string) <= v), api),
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
/** The post-finish round cleanup (finish_rounds_of_finished_session) fails. */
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
let removeWordRushDeletes: string[] = []
let removeWordRushArgs: Array<Record<string, unknown>> = []
/** What word_rush_remove_player (stage `delete`) answers. */
let wordRushDeleteAnswer: { status: string } = { status: 'game_finished' }
/** The participant name each ACCEPTED removal deleted together with the seat (joiners mode). */
let participantDeletes: Array<string | null> = []
const FINISHED_AT = '2026-05-05T05:05:05.000Z'
/**
 * A model of public.settle_host_leave (supabase/migrations/20261203900000_settle_host_leave.sql; the SQL itself is
 * tested against a real database in supabase/tests/settle-host-leave.sql). The route's contract is what is tested
 * here: what it captures before the removal, when it calls, and what it does with each outcome.
 */
/** Settlements made INSIDE the guarded removal's own transaction (kept apart from the route's later settle_host_leave calls). */
let inTxnSettles: SettleArgs[] = []
/**
 * Whether the removal's answer carries the settlement that committed with the seat deletion (the real function always does for
 * a nominated / settled handoff). Off by default: most tests here exercise the route's OWN settlement (the paths whose first
 * answer was lost, or that did not settle); the tests that pin the in-transaction answer turn it on.
 */
let answerWithHandoff = false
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

/** Number of upcoming session wipes (the database function) that fail. */
let wipeFailBudget = 0
/** Every wipe the route asked the database for. */
let wipeCalls: Array<{ p_game_id: string; p_finished_at: string; p_kind: string }> = []
/**
 * wipe_finished_session_rows: deletes the session's rows only while the game is still finished with exactly the
 * finished_at the caller names (no created_at comparison at all).
 */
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
    const g = tables.games.find((x) => x.id === a.p_game_id.toUpperCase())
    if (!g) return { data: { status: 'game_missing' }, error: null }
    // A host leave of ANOTHER generation changes nothing (the SQL rejects it before touching anything).
    if ((a as { p_host_leave?: boolean }).p_host_leave && g.sessions_played !== (a.p_sessions_played ?? null)) {
      return { data: { status: 'session_changed' }, error: null }
    }
    // A finished game keeps every seat (its result), whatever the reason.
    if (g.status === 'finished') {
      return deleteCommitsButErrors
        ? { data: null, error: { message: 'response lost' } }
        : { data: { status: 'game_finished' }, error: null }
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
      !tables.players.some((p) => p.game_id === g.id && p.id !== a.p_player_id && !p.is_bot && !p.spectator)
    ) {
      Object.assign(g, {
        status: 'finished',
        finished_at: FINISHED_AT,
        result_reason: 'host_ended',
        pending_host_player_id: null,
      })
      return { data: { status: 'host_ended', finished_at: FINISHED_AT }, error: null }
    }
    // An UNLINKED seat whose name matches several participants: refused before anything is deleted (the seat stays too).
    const seatToRemove = tables.players.find((p) => p.id === a.p_player_id && p.game_id === g.id)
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
    if (answerWithHandoff && (settledStatus === 'nominated' || settledStatus === 'settled')) {
      return { data: { status: 'deleted', handoff_settled: true, handoff: inTxnResult }, error: null }
    }
    return { data: { status: 'deleted' }, error: null }
  }
  if (name === 'word_rush_remove_player') {
    // Stage `delete` for a player who LEFT a finished Word Rush game (the retained-leave completion): scripted answer.
    const a = args as { p_player_id: string; p_session_id?: string; p_finished_at?: string }
    removeWordRushDeletes.push(a.p_player_id)
    removeWordRushArgs.push(a as Record<string, unknown>)
    // The real function answers from the RECORD: the session must be the one named, the game still the finish observed, and the
    // player recorded as a leaver; anything else is `session_changed` / `game_finished` and nothing is touched.
    const session = (tables.word_rush_sessions ?? [])[0]
    const game = tables.games[0]
    if (a.p_session_id && session?.id !== a.p_session_id) return { data: { status: 'session_changed' }, error: null }
    if (a.p_finished_at && game.finished_at !== a.p_finished_at) {
      return { data: { status: 'session_changed' }, error: null }
    }
    if (!((session?.leavers as string[] | undefined) ?? []).includes(a.p_player_id)) {
      return { data: { status: 'game_finished' }, error: null }
    }
    if (wordRushDeleteAnswer.status === 'deleted') deletePlayers([a.p_player_id])
    return { data: wordRushDeleteAnswer, error: null }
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
    return { data: outcome, error: null }
  }
  if (name === 'finish_rounds_of_finished_session') {
    if (failFinishRounds) return { data: null, error: { message: 'cleanup rpc unreachable' } }
    // Bound to the finished session in the database: only while the game is still finished with exactly this finished_at.
    const a = args as { p_game_id: string; p_finished_at: string }
    const game = tables.games.find((x) => x.id === a.p_game_id.toUpperCase())
    if (!game) return { data: { status: 'game_missing' }, error: null }
    if (game.status !== 'finished' || game.finished_at !== a.p_finished_at) {
      return { data: { status: 'not_current_session' }, error: null }
    }
    for (const r of tables.rounds ?? []) {
      // Every active round of the (locked, still finished with this finished_at) game: no clock comparison.
      if (r.game_id === game.id && r.status === 'active') {
        Object.assign(r, { status: 'finished', ended_at: a.p_finished_at })
        roundUpdateLog.push({ status: 'finished' })
      }
    }
    return {
      data: {
        status: 'finished_session',
        round_ids: (tables.rounds ?? [])
          .filter((r) => r.game_id === game.id && r.status === 'finished')
          .map((r) => r.id),
      },
      error: null,
    }
  }
  if (name !== 'wipe_finished_session_rows') return { data: true, error: null }
  const a = args as { p_game_id: string; p_finished_at: string; p_kind: string }
  wipeCalls.push(a)
  if (wipeFailBudget > 0) {
    wipeFailBudget--
    return { data: null, error: { message: 'wipe failed' } }
  }
  const game = tables.games.find((x) => x.id === a.p_game_id.toUpperCase())
  if (!game || game.status !== 'finished' || game.finished_at !== a.p_finished_at) {
    return { data: { status: 'not_current_session' }, error: null }
  }
  const doomed = a.p_kind === 'anonymous' ? ['anonymous_messages', 'anonymous_room_bans'] : ['codewords_messages']
  // Only THIS game's rows: another room's data is never touched.
  for (const table of doomed) tables[table] = (tables[table] ?? []).filter((r) => r.game_id !== game.id)
  return { data: { status: 'wiped' }, error: null }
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
  answerWithHandoff = false
  keepSeat = false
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
  failFinishRounds = false
  settleCalls = []
  wipeFailBudget = 0
  wipeCalls = []
  bookkeeping.calls = []
  bookkeeping.expected = []
  bookkeeping.state = 'none'
  bookkeeping.throws = false
  bookkeeping.during = null
  recovery.state = null
  recovery.calls = 0
  recovery.games = () => tables.games
  removeWordRushDeletes = []
  removeWordRushArgs = []
  wordRushDeleteAnswer = { status: 'game_finished' }
  settleAttempts = []
  deleteCommitsButErrors = false
  removeArgs = []
  participantDeletes = []
  playerDeleteLosesResponse = false
  failPlayersRead = false
  wordRush.outcome = { status: 'deleted' }
  rummy.result = { error: null }
  rummy.commits = false
  wordRush.calls = []
  wordRush.onLeave = null
  failGamesSessionRead = false
  removal.reconcileError = null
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
      // Every host-left finish writes the durable marker (Play Again honours it for every game type).
      p_track_bookkeeping: true,
    })
  })

  it.each(['uno', 'word_rush', 'trivia'])(
    '%s: a leave with a successor succeeds with exactly one settle call, tracked',
    async (type) => {
      setup(type)
      const res = await leave()
      expect(res.status).toBe(200)
      expect(settleCalls).toHaveLength(1)
      expect(settleCalls[0].args.p_track_bookkeeping).toBe(true)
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

  it('a codewords host whose seat is gone still hands off when the team cleanup then errors', async () => {
    setup('codewords')
    removal.reconcileError = 'cleanup failed'
    const res = await leave()
    expect(res.status).toBe(500)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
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
    expect(bookkeeping.calls).toEqual(['ABCD'])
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

  it('a retried leave finishes the stuck round of the finished session and nothing else', async () => {
    setup('trivia', { status: 'finished', result_reason: 'host_ended', finished_at: '2026-01-01T00:00:00.000Z' })
    tables.rounds = [
      { id: 'old', game_id: 'ABCD', status: 'active', started_at: '2025-12-31T23:59:00.000Z' },
      { id: 'newer', game_id: 'ABCD', status: 'active', started_at: '2026-01-02T00:00:00.000Z' },
    ]
    const res = await leave()
    expect(res.status).toBe(200)
    // Both rounds close, whatever clock stamped them (a skewed app clock must not leave a live round open).
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished', 'finished'])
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
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished', 'finished'])
  })

  it('a cleanup for a DIFFERENT finished_at (an older finish of a replayed game) leaves every round alone', async () => {
    setup('trivia', { status: 'finished', result_reason: 'host_ended', finished_at: 'F2', sessions_played: 2 })
    tables.rounds = [{ id: 'r', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    const res = await rpc('finish_rounds_of_finished_session', { p_game_id: 'ABCD', p_finished_at: 'F1' })
    expect((res.data as { status: string }).status).toBe('not_current_session')
    expect(tables.rounds[0].status).toBe('active')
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

  it('the Word Rush completion is bound to the finish observed by the SECOND (fresh) read, not the first', async () => {
    setup('word_rush')
    tables.word_rush_sessions = [{ id: 'WR-S1', game_id: 'ABCD', leavers: [HOST_PID] }]
    // The first read sees an active game; the fresh read (the one that authorises the finished-game branch) sees the finish.
    afterFirstGamesRead = () =>
      Object.assign(tables.games[0], { status: 'finished', result_reason: null, finished_at: 'WR-FINISH-2' })
    wordRushDeleteAnswer = { status: 'deleted' }
    await leave()
    expect(removeWordRushArgs[0]).toMatchObject({ p_finished_at: 'WR-FINISH-2' })
  })

  it('a finish by ANOTHER reason that lands between the route read and the locked host-alone check binds the completion (no stale 409)', async () => {
    setup('word_rush')
    tables.word_rush_sessions = [{ id: 'WR-S1', game_id: 'ABCD', leavers: [HOST_PID] }]
    // The route read an active game; the locked check (an admin finish landed in between) sees a finished one with no host_ended.
    beforeEndCheck = () =>
      Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended', finished_at: 'WR-ADMIN-F' })
    wordRushDeleteAnswer = { status: 'deleted' }
    const res = await leave()
    expect(res.status).not.toBe(409)
    expect(removeWordRushArgs[0]).toMatchObject({ p_finished_at: 'WR-ADMIN-F' })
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

  it('a Word Rush host leave of another generation is rejected: 409, nothing settled', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'session_changed' }
    const res = await leave()
    expect(res.status).toBe(409)
    expect(settleCalls).toHaveLength(0)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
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
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    // The first settle's answer was lost after it committed the finish: the retry only observes it.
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

  it('a finish of a REPLAYED generation is left to its own leave', async () => {
    setup('trivia')
    tables.rounds = [{ id: 'later', game_id: 'ABCD', status: 'active' }]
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
      beforeEndCheck = () => Object.assign(tables.games[0], change)
      afterPlayerDelete = () => {
        tables.players = tables.players.filter((p) => p.id === HOST_PID)
        deletePlayers([HOST_PID])
      }
      const res = await leave()
      expect(res.status).toBe(200)
      // The end check, bound to the inspected session, did not finish a game whose session moved on.
      expect(endCalls.map((c) => c.status)).toEqual(['continue'])
      expect(removeArgs.length).toBe(1)
      expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
      // The end came from the settle step: it saw the seat absent and committed the finish itself.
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
    afterPlayerDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
      deletePlayers([HOST_PID])
      Object.assign(tables.games[0], { status: 'active', session_started_at: 'S2', sessions_played: 2 })
    }
    const res = await leave()
    expect(res.status).toBe(200)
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
    let hookRan = false
    // The replay lands after the guarded removal deleted the seat and before the settlement runs.
    afterPlayerDelete = () => {
      hookRan = true
      Object.assign(tables.games[0], { status: 'active', session_started_at: 'S2', sessions_played: 2, ...taken })
    }
    const res = await leave()
    expect(res.status).toBe(200)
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
    // The leave itself committed; nobody was nominated and the game is live without a host.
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
    ['anonymous_messages', ['anonymous_messages', 'anonymous_room_bans'], 'anonymous'],
    ['secret_message', ['anonymous_messages', 'anonymous_room_bans'], 'anonymous'],
    ['codewords', ['codewords_messages'], 'codewords'],
  ])(
    '%s: a later leave of the retained host finishes the pending wipe, decided in the database for the finished session',
    async (type, wiped, kind) => {
      setup(type, hostLeft)
      for (const t of wiped) {
        // A row stamped AFTER the finished_at (clock skew) must not survive the wipe either.
        tables[t] = [
          { id: `${t}-old`, game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' },
          { id: `${t}-late`, game_id: 'ABCD', created_at: '2026-01-02T00:00:00.000Z' },
        ]
      }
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
      expect(wipeCalls).toEqual([{ p_game_id: 'ABCD', p_finished_at: finishedAt, p_kind: kind }])
      for (const t of wiped) expect(tables[t].map((r) => r.game_id)).toEqual(['OTHR'])
    }
  )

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

describe('DELETE /api/players: a host-left finish owes its bookkeeping, durably', () => {
  it.each(['uno', 'trivia', 'word_rush', 'codewords'])(
    '%s: the pre-removal end resumes the bookkeeping its marker owes (every game type)',
    async (type) => {
      hostOnly(type)
      const res = await leave()
      expect(res.status).toBe(200)
      expect(endCalls).toEqual([{ status: 'finished', finished_now: true, finished_at: FINISHED_AT }])
      // The finish is asked to write the durable marker (whatever the recovery mock reports afterwards).
      expect(endArgs.map((a) => a.p_track_bookkeeping)).toEqual([true])
      expect(bookkeeping.calls).toEqual(['ABCD'])
    }
  )

  it('a repeat after a lost response (the game is already ended by this leave) resumes the same marker, bound to that finish', async () => {
    hostOnly('uno', { status: 'finished', result_reason: 'host_ended', finished_at: FINISHED_AT })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(bookkeeping.calls).toEqual(['ABCD'])
    expect(bookkeeping.expected).toEqual([FINISHED_AT])
  })

  it('the end check itself reports a repeat (already ended by this leave) as finished and resumes the marker', async () => {
    hostOnly('uno')
    // The first answer was lost: the game is finished by the time the check runs again.
    beforeEndCheck = () =>
      Object.assign(tables.games[0], { status: 'finished', result_reason: 'host_ended', finished_at: FINISHED_AT })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls).toEqual([
      { status: 'finished', finished_now: false, finished_at: FINISHED_AT, generation_matches: true },
    ])
    expect(bookkeeping.calls).toEqual(['ABCD'])
  })

  it('the settlement of a RETRY (finished_now: false, the first answer was lost) resumes the marker the finish wrote', async () => {
    setup('trivia')
    // A successor is eligible while the seat goes; the game is then ended by the lost first attempt (host_ended, same
    // session) before this settlement runs, so it only OBSERVES the finish.
    afterPlayerDelete = () => {
      tables.players = []
      Object.assign(tables.games[0], { status: 'finished', result_reason: 'host_ended', finished_at: FINISHED_AT })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleResults[0]).toMatchObject({ status: 'finished', finished_now: false, result_reason: 'host_ended' })
    expect(bookkeeping.calls).toEqual(['ABCD'])
  })

  it('...and never for a finish of another reason that the settlement merely observes', async () => {
    setup('trivia')
    afterPlayerDelete = () => {
      tables.players = []
      Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended', finished_at: 'THEIRS' })
    }
    expect((await leave()).status).toBe(200)
    expect(bookkeeping.calls).toEqual([])
  })

  it('an end check that COMMITTED the finish but lost its response: the retry observes it (finished_now false) and resumes the marker', async () => {
    hostOnly('uno')
    endCommitThenLose = 1
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls).toEqual([
      { status: 'finished', finished_now: true, finished_at: FINISHED_AT },
      { status: 'finished', finished_now: false, finished_at: FINISHED_AT, generation_matches: true },
    ])
    expect(bookkeeping.calls).toEqual(['ABCD'])
  })

  it('a finish observed by the pre-removal check after a Start moved the session start (same generation) is cleaned up and resumed, bound to THAT finish', async () => {
    hostOnly('codewords')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    // The request that committed the finish has not cleaned up yet; a Start in the same generation moved session_started_at.
    beforeEndCheck = () =>
      Object.assign(tables.games[0], {
        status: 'finished',
        result_reason: 'host_ended',
        finished_at: FINISHED_AT,
        session_started_at: 'S2',
      })
    expect((await leave()).status).toBe(200)
    expect(wipeCalls).toEqual([{ p_game_id: 'ABCD', p_finished_at: FINISHED_AT, p_kind: 'codewords' }])
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished'])
    expect(bookkeeping.expected).toEqual([FINISHED_AT])
  })

  it('a Start in the same generation AND a settlement that commits the finish but loses its response: the retry observes that finish and cleans up', async () => {
    setup('codewords')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    // A Start moved session_started_at before the pre-removal check, so the check does not finish the game; the successor then
    // leaves right after the guarded removal, so the SETTLEMENT finds nobody and writes the finish itself.
    beforeEndCheck = () => Object.assign(tables.games[0], { session_started_at: 'S2' })
    afterPlayerDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
      deletePlayers([HOST_PID])
    }
    settleCommitThenLose = 1
    expect((await leave()).status).toBe(200)
    expect(settleAttempts).toHaveLength(2)
    expect(settleResults[0]).toMatchObject({ status: 'finished', finished_now: true })
    expect(settleResults[1]).toMatchObject({ status: 'finished', finished_now: false, finished_at: FINISHED_AT })
    expect(wipeCalls).toEqual([{ p_game_id: 'ABCD', p_finished_at: FINISHED_AT, p_kind: 'codewords' }])
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished'])
    expect(bookkeeping.expected).toEqual([FINISHED_AT])
  })

  it("...but a finish of a LATER generation is never this leave's to clean up or resume", async () => {
    hostOnly('codewords')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    beforeEndCheck = () =>
      Object.assign(tables.games[0], {
        status: 'finished',
        result_reason: 'host_ended',
        finished_at: FINISHED_AT,
        sessions_played: 2,
      })
    expect((await leave()).status).toBe(200)
    expect(wipeCalls).toEqual([])
    expect(tables.rounds.map((r) => r.status)).toEqual(['active'])
    expect(bookkeeping.calls).toEqual([])
  })

  it('a finish by someone else (another reason) is never resumed by this leave', async () => {
    hostOnly('uno', { status: 'finished', result_reason: 'admin_ended', finished_at: 'THEIRS' })
    await leave()
    expect(bookkeeping.calls).toEqual([])
  })

  it('a post-removal finish committed by the settle step resumes its marker too, once', async () => {
    setup('uno')
    removal.uno.onCall = () => {
      tables.players = tables.players.filter((p) => p.id !== OTHER_PID)
    }
    await leave()
    expect(settleCalls).toHaveLength(1)
    expect(bookkeeping.calls).toEqual(['ABCD'])
  })

  it('a settlement that COMMITTED the finish but lost its response: the retry observes that same finish and still resumes bookkeeping and cleans up', async () => {
    setup('uno')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    removal.uno.onCall = () => {
      tables.players = tables.players.filter((p) => p.id !== OTHER_PID)
    }
    settleCommitThenLose = 1
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleAttempts).toHaveLength(2)
    expect(settleResults).toHaveLength(2)
    expect(settleResults[0]).toMatchObject({ status: 'finished', finished_now: true })
    expect(settleResults[1]).toMatchObject({
      status: 'finished',
      finished_now: false,
      finished_at: FINISHED_AT,
    })
    expect(bookkeeping.calls).toEqual(['ABCD'])
    // ...bound to the finish the settlement observed, not to whichever finish the game has later.
    expect(bookkeeping.expected).toEqual([FINISHED_AT])
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished'])
  })

  it.each([
    ['an error state', { state: 'error', throws: false }, 'resuming post-finish bookkeeping failed'],
    ['a thrown error', { state: 'none', throws: true }, 'resuming post-finish bookkeeping threw'],
  ])(
    'a resume that fails (%s) is logged with its diagnostic and never fails the leave',
    async (_name, mode, diagnostic) => {
      hostOnly('uno')
      bookkeeping.state = mode.state
      bookkeeping.throws = mode.throws
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const res = await leave()
        expect(res.status).toBe(200)
        // Recovery really was attempted, and the failure reached the operator log with the expected diagnostic.
        expect(bookkeeping.calls).toEqual(['ABCD'])
        expect(log.mock.calls.some(([m]) => typeof m === 'string' && m.includes(diagnostic))).toBe(true)
      } finally {
        log.mockRestore()
      }
    }
  )
})

describe('DELETE /api/players: removal disposition is carried separately from the HTTP status', () => {
  it('a Codewords seat deleted and then a failed reconcile, with the settle step unreachable: reconcile error AND unresolved', async () => {
    setup('codewords')
    removal.reconcileError = 'cleanup failed'
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    // The original status and the removal's own message are kept (as `removalError`); the retry advice is not.
    expect((body as { removalError?: string }).removalError).toBe('cleanup failed')
    // The read-back CONFIRMS the seat is gone, so it is said to be gone (not "unknown").
    expect(body.error).toMatch(/You left the game/)
    expect(body.error).not.toMatch(/try again|retry/i)
    expect(body.handoff).toBe('unresolved')
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })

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

  it('a Codewords reconcile error with a reachable settle step still reports only the reconcile error', async () => {
    setup('codewords')
    removal.reconcileError = 'cleanup failed'
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBeUndefined()
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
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

  it('a Codewords host whose game finishes AFTER the end check but before the delete keeps the seat (the delete itself is conditional)', async () => {
    setup('codewords')
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBeNull()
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

describe('DELETE /api/players: joiners mode removes the participant and the seat in ONE guarded database step', () => {
  it('passes the participant name to the same conditional removal, and deletes both', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(removeArgs[0]).toMatchObject({ p_participant_name: 'Host' })
    expect(participantDeletes).toEqual(['Host'])
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })

  it('a finish that lands before the delete keeps BOTH rows and answers a retained leave', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(participantDeletes).toEqual([])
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

describe('DELETE /api/players: a Word Rush leave is ONE durable database step, never compensated', () => {
  it('deleted (lobby, durable handoff): the seat is gone and the database settles the handoff with no extra call', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'deleted', durableHandoff: true }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(wordRush.calls).toHaveLength(1)
    expect(wordRush.calls[0]).toMatchObject({
      playerId: HOST_PID,
      opts: {
        hostLeave: {
          sessionsPlayed: tables.games[0].sessions_played ?? null,
          sessionStartedAt: tables.games[0].session_started_at ?? null,
          trackBookkeeping: true,
        },
      },
    })
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    // The generic removal function is not used for Word Rush.
    expect(removeArgs).toEqual([])
    // settled inside the deleting transaction (the committed nominee), never a second time from the route
    expect(inTxnSettles).toHaveLength(1)
    expect(settleCalls).toHaveLength(0)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('the leave carries the generation and session start CAPTURED before the roster change, not a later read', async () => {
    setup('word_rush')
    const captured = {
      sessionsPlayed: tables.games[0].sessions_played,
      sessionStartedAt: tables.games[0].session_started_at,
    }
    // The game moves on (a replay) after the capture and before the Word Rush removal runs (the end check sits between).
    beforeEndCheck = () => Object.assign(tables.games[0], { sessions_played: 2, session_started_at: 'S2' })
    const res = await leave()
    // The leave sent the generation it CAPTURED (1), the game is in generation 2: rejected, the seat stays.
    expect(res.status).toBe(409)
    expect(wordRush.calls[0]).toMatchObject({
      opts: { hostLeave: { sessionsPlayed: captured.sessionsPlayed, sessionStartedAt: captured.sessionStartedAt } },
    })
    expect(tables.games[0].sessions_played).toBe(2)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(settleCalls).toHaveLength(0)
  })

  it('a host-token removal of ANOTHER player is lobby-only (the database decides); a started game answers 409 and keeps the seat', async () => {
    setup('word_rush', { host_token: 'HT-1' })
    const kick = () =>
      DELETE(
        new NextRequest('https://x.test/api/players', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ gameCode: 'abcd', playerId: OTHER_PID, hostToken: 'HT-1' }),
        })
      )
    wordRush.outcome = { status: 'game_started' }
    const res = await kick()
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('Game has already started')
    expect(wordRush.calls).toEqual([{ playerId: OTHER_PID, opts: { lobbyOnly: true } }])
    expect(tables.players.map((p) => p.id)).toContain(OTHER_PID)
  })

  it('a self-leave with the resume token during play is NOT lobby-only', async () => {
    setup('word_rush')
    const res = await DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId: OTHER_PID, resumeToken: 'ZZZZ9999' }),
      })
    )
    expect(res.status).toBe(200)
    expect(wordRush.calls[0].opts).toEqual({})
  })

  it('a durable handoff (recorded with the leave, settled by the database in the deleting transaction) is NOT settled by this request', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'deleted', durableHandoff: true }
    expect((await leave()).status).toBe(200)
    expect(settleCalls).toHaveLength(0)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })

  it('a deferred seat deletion (pending, durable handoff) settles nothing early either: the seat stays and still names the host', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'pending', durableHandoff: true }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(settleCalls).toHaveLength(0)
    expect(tables.games[0].host_player_id).toBe(HOST_PID)
  })

  it('pending: the leave is durable but the seat stays until what it owes is applied: a retained success, no rollback of anything', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'pending' }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('game_finished: the seat is part of the result (retained)', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'game_finished' }
    const res = await leave()
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('a retained leave stops pushes for THAT player only (web and mobile), and keeps every other row', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'game_finished' }
    tables.push_subscriptions = [
      { id: 'w1', game_id: 'ABCD', player_id: HOST_PID },
      { id: 'w2', game_id: 'ABCD', player_id: OTHER_PID },
      { id: 'w3', game_id: 'OTHR', player_id: HOST_PID },
    ]
    tables.mobile_push_tokens = [
      { id: 'm1', game_id: 'ABCD', player_id: HOST_PID },
      { id: 'm2', game_id: 'ABCD', player_id: OTHER_PID },
      { id: 'm3', game_id: 'OTHR', player_id: HOST_PID },
    ]
    expect((await leave()).status).toBe(200)
    expect(tables.push_subscriptions.map((r) => r.id)).toEqual(['w2', 'w3'])
    expect(tables.mobile_push_tokens.map((r) => r.id)).toEqual(['m2', 'm3'])
  })

  it('participant_ambiguous: refused with a conflict, nothing changed, and no handoff is claimed', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'participant_ambiguous' }
    const res = await leave()
    expect(res.status).toBe(409)
    expect(((await res.json()) as { handoff?: string }).handoff).toBeUndefined()
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('an error: an internal error, with no claim that the seat is gone', async () => {
    setup('word_rush')
    wordRush.outcome = { status: 'error', error: 'Could not finish leaving the game — try again', internal: true }
    const res = await leave()
    expect(res.status).toBe(500)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('host_ended: the database finished the game instead of deleting the seat; the finish owes its bookkeeping and cleanup', async () => {
    setup('word_rush')
    Object.assign(tables.games[0], { host_player_id: HOST_PID })
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    wordRush.outcome = { status: 'host_ended', finishedAt: FINISHED_AT }
    // The other player is still eligible at the end check; they have left by the time the database function looks (it only
    // finishes a game whose host is alone).
    wordRush.onLeave = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
      Object.assign(tables.games[0], { status: 'finished', finished_at: FINISHED_AT, result_reason: 'host_ended' })
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished'])
    // ...and the bookkeeping every finish owes ran for the finish the database wrote.
    expect(recovery.calls).toBe(1)
  })

  it('host_ended whose cleanup fails is an error (the seat is kept, so a repeat leave reruns the cleanup), not a success', async () => {
    setup('word_rush')
    Object.assign(tables.games[0], { host_player_id: HOST_PID })
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    wordRush.outcome = { status: 'host_ended', finishedAt: FINISHED_AT }
    // The other player is still eligible at the end check; they have left by the time the database function looks (it only
    // finishes a game whose host is alone).
    wordRush.onLeave = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
      Object.assign(tables.games[0], { status: 'finished', finished_at: FINISHED_AT, result_reason: 'host_ended' })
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

  it('a leave of a finished game completes a RECORDED leave through the delete stage; owed bookkeeping is a retryable 409', async () => {
    setup('word_rush', { status: 'finished', result_reason: null, finished_at: 'WR-FINISH' })
    // The recorded departure (the session and its leavers) the delete stage answers from.
    tables.word_rush_sessions = [{ id: 'WR-S1', game_id: 'ABCD', leavers: [HOST_PID] }]
    wordRushDeleteAnswer = { status: 'bookkeeping_owed' }
    const early = await leave()
    expect(early.status).toBe(409)
    expect(removeWordRushDeletes).toEqual([HOST_PID])
    // The completion carries the session and the finish this request observed (the database checks both under its lock).
    expect(removeWordRushArgs[0]).toMatchObject({ p_session_id: 'WR-S1', p_finished_at: 'WR-FINISH' })
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    wordRushDeleteAnswer = { status: 'deleted' }
    const repeat = await leave()
    expect(repeat.status).toBe(200)
    expect(((await repeat.json()) as { retained?: boolean }).retained).toBeUndefined()
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })

  it('a finished game with nobody recorded keeps every seat (retained)', async () => {
    setup('word_rush', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })
})

describe('DELETE /api/players: a Rummy seat delete that reported an error after it was issued', () => {
  const issued = { error: 'delete failed', seatDeleteIssued: true }

  it('the seat is GONE (the delete committed): the leave is reported complete, and the handoff was settled', async () => {
    setup('rummy')
    rummy.result = issued
    rummy.commits = true
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleCalls).toHaveLength(1)
    // the settlement observed the host seat ABSENT, and the successor is the committed nominee
    expect(settleCalls[0].seatExisted).toBe(false)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('the seat is still THERE (rejected): the error stands and the leave can be repeated', async () => {
    setup('rummy')
    rummy.result = issued
    rummy.commits = false
    const res = await leave()
    expect(res.status).toBe(500)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('an error raised BEFORE the delete is the plain failure it always was (no read-back)', async () => {
    setup('rummy')
    rummy.result = { error: 'busy', conflict: true }
    const res = await leave()
    expect(res.status).toBe(409)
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

describe('DELETE /api/players: the host-left cleanup is bound to the finish THIS leave observed', () => {
  const replayedAndEndedAgain = () =>
    Object.assign(tables.games[0], {
      sessions_played: 2,
      finished_at: '2030-05-05T00:00:00.000Z',
      result_reason: 'host_ended',
    })

  it('baseline: the leave finishes its own session and wipes it, bound to its finished_at', async () => {
    hostOnly('codewords')
    const res = await leave()
    expect(res.status).toBe(200)
    expect(wipeCalls).toEqual([{ p_game_id: 'ABCD', p_finished_at: FINISHED_AT, p_kind: 'codewords' }])
  })

  it('a finish observed from the settlement (F1) is not swapped for a later finish (F2) of a replayed session', async () => {
    setup('codewords')
    // Force the post-removal settlement (not the guarded removal) to commit the finish: the pre-removal end check is
    // skipped (the session identity moved), a successor is eligible while the removal decides (the seat is deleted), and
    // leaves right after it, so the settlement finds nobody left and ends the game itself.
    beforeEndCheck = () => Object.assign(tables.games[0], { session_started_at: 'S2' })
    afterPlayerDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
      deletePlayers([HOST_PID])
    }
    // The world moves on only while the bookkeeping runs: F1 must already be committed by the settlement then.
    let committedWhenBookkeepingRan: unknown
    bookkeeping.during = () => {
      committedWhenBookkeepingRan = { ...tables.games[0] }
      replayedAndEndedAgain()
      // F2's own round is live from the moment F2 is installed.
      tables.rounds = [{ id: 'f2-round', game_id: 'ABCD', status: 'active' }]
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(committedWhenBookkeepingRan).toMatchObject({
      status: 'finished',
      result_reason: 'host_ended',
      finished_at: FINISHED_AT,
    })
    expect(settleCalls).toHaveLength(1)
    expect(removeArgs.some((a) => (a as { p_host_leave?: boolean }).p_host_leave)).toBe(true)
    expect(bookkeeping.calls).toEqual(['ABCD'])
    expect(wipeCalls).toEqual([])
    // F2 was installed WHILE the bookkeeping ran (the settlement had already committed F1): the cleanup is bound to F1, so F2's
    // live round is not closed. (Distinct from the schedule below, where the settlement itself observes F2 before any
    // bookkeeping starts.)
    expect(tables.rounds.map((r) => r.status)).toEqual(['active'])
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

describe('DELETE /api/players: a stale settlement never selects a later finish for cleanup', () => {
  it('a finish the settlement only OBSERVED under a changed session (replayed and finished again) closes and wipes nothing', async () => {
    setup('codewords')
    // The seat delete commits, then the room is replayed and ends again before the settlement runs.
    afterPlayerDelete = () =>
      Object.assign(tables.games[0], {
        status: 'finished',
        sessions_played: 2,
        finished_at: '2030-05-05T00:00:00.000Z',
        result_reason: 'host_ended',
      })
    tables.rounds = [{ id: 'later-round', game_id: 'ABCD', status: 'active' }]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(wipeCalls).toEqual([])
    // The later session's live round was never closed by the stale settlement.
    expect(tables.rounds.map((r) => r.status)).toEqual(['active'])
    expect(roundUpdateLog).toEqual([])
    // ...and its bookkeeping lease was never claimed on behalf of the replayed session's finish.
    expect(bookkeeping.calls).toEqual([])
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
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    failFinishRounds = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { retained?: boolean }).retained).toBeUndefined()
    } finally {
      log.mockRestore()
    }
    expect(tables.games[0].result_reason).toBe('host_ended')
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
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

describe('DELETE /api/players: the unresolved response does not claim what could not be checked', () => {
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
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active' }]
    // Eligible when the end check ran; gone by the time the seat removal runs.
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(removeArgs[0].p_host_leave).toBe(true)
    // The finish it may write records the durable bookkeeping marker (every game type).
    expect(removeArgs[0].p_track_bookkeeping).toBe(true)
    expect(tables.games[0].status).toBe('finished')
    expect(tables.games[0].result_reason).toBe('host_ended')
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    // The cleanup ran bound to the finish the database wrote.
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished'])
    // ...and so did the finish's bookkeeping, independently of the round cleanup.
    expect(bookkeeping.calls).toEqual(['ABCD'])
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
