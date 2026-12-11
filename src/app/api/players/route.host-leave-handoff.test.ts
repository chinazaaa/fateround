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
// Word Rush's own per-player bookkeeping (roster / prompt setter) is not what these tests are about: its leave is dev's (the sync runs
// BEFORE a plain seat delete and the roster is restored when the seat is known to remain). What is recorded is when the sync ran
// (whether the seat was still there), how many times, and whether the roster was restored.
const wordRushSync = vi.hoisted(() => ({
  syncCalls: 0,
  seatPresentAtSync: [] as boolean[],
  fail: null as 'error' | 'throw' | null,
  seatPresent: (() => false) as () => boolean,
  reverts: 0,
}))
vi.mock('@/lib/word-rush-server', async (importOriginal) => ({
  ...(await importOriginal()),
  syncWordRushAfterPlayerRemoved: async () => {
    wordRushSync.syncCalls++
    wordRushSync.seatPresentAtSync.push(wordRushSync.seatPresent())
    if (wordRushSync.fail === 'throw') throw new Error('sync blew up')
    return wordRushSync.fail === 'error'
      ? { error: 'sync failed', internal: true }
      : { rollback: { roster: ['a', 'b'], prompt_setter_player_id: null } }
  },
  revertWordRushRosterAfterFailedPlayerDelete: async () => {
    wordRushSync.reverts++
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
  if (!r.error && !keepSeat) {
    deletePlayers([playerId])
    // The BEFORE DELETE trigger (modelled once, in `deletePlayers`) nominates in the delete's own transaction: no second model here.
  }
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
/** Deleting a players row fails (the forfeit cleanup cannot remove the seat). */
let failPlayerDelete = false
/** A players DELETE commits and then reports an error (its response was lost). */
let playerDeleteLosesResponse = false
/** Reading the players table fails (the read-back after an ambiguous delete cannot tell what happened). */
let failPlayersRead = false
let readsFailAfterRejectedDelete = 0
/** Reads of the departing player's Codewords role row fail (the team cannot be captured). */
let failRolesRead = false
/** The next N reads of the players table fail, then reads work again. */
let failPlayersReadCount = 0
/** The guarded removal answers an error that deleted nothing; 'unreadable' also makes the seat read-back fail afterwards. */
let removalRejected: 'present' | 'unreadable' | 'flaky' | null = null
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
/** Runs after the end check committed its finish and before the route reads the game again (a Play Again and a new finish land in between). */
let afterEndAnswer: (() => void) | null = null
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
  // The BEFORE DELETE trigger, for a leaving NOMINEE (it runs before the seat goes): a hostless room elects the oldest other
  // eligible seat in its place (nobody: the nomination is cleared); a room whose host is still seated just drops the nomination.
  for (const g of tables.games ?? []) {
    if (!ids.includes(g.pending_host_player_id) || (g.status !== 'waiting' && g.status !== 'active')) continue
    const hostSeated = tables.players.some((p) => p.id === g.host_player_id && p.game_id === g.id)
    const successor = hostSeated
      ? undefined
      : tables.players
          .filter(
            (p) =>
              p.game_id === g.id && !ids.includes(p.id) && isEligibleSeat(p) && !recordedLeaver(g.id as string, p.id)
          )
          .sort(
            (x, y) => (x.joined_at as number) - (y.joined_at as number) || String(x.id).localeCompare(String(y.id))
          )[0]
    g.pending_host_player_id = successor?.id ?? null
    g.pending_host_nominated_at = successor ? 'NOW' : null
  }
  // ... and for a leaving HOST (the same trigger, the same transaction as the delete): an eligible nominee that stays keeps the nomination;
  // otherwise the oldest other eligible seat is nominated (nobody: a dead nomination is cleared). A bare seat delete (Word Rush) is
  // therefore committed WITH its nominee, before anything the caller does next.
  for (const g of tables.games ?? []) {
    if (!ids.includes(g.host_player_id) || (g.status !== 'waiting' && g.status !== 'active')) continue
    const nomineeStays = tables.players.some(
      (p) =>
        p.id === g.pending_host_player_id &&
        p.game_id === g.id &&
        !ids.includes(p.id) &&
        isEligibleSeat(p) &&
        !recordedLeaver(g.id as string, p.id)
    )
    if (nomineeStays) continue
    const successor = tables.players
      .filter(
        (p) => p.game_id === g.id && !ids.includes(p.id) && isEligibleSeat(p) && !recordedLeaver(g.id as string, p.id)
      )
      .sort((x, y) => (x.joined_at as number) - (y.joined_at as number) || String(x.id).localeCompare(String(y.id)))[0]
    g.pending_host_player_id = successor?.id ?? null
    g.pending_host_nominated_at = successor ? 'NOW' : null
  }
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
      if (['anonymous_messages', 'anonymous_room_bans', 'codewords_messages'].includes(table) && wipeFailBudget > 0) {
        wipeFailBudget--
        return { data: null, error: { message: 'wipe failed' } }
      }
      if (table === 'players' && failPlayerDelete) {
        // (the seat reads that follow a rejected direct delete fail this many times)
        if (readsFailAfterRejectedDelete) failPlayersReadCount = readsFailAfterRejectedDelete
        return { data: null, error: { message: 'delete failed' } }
      }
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
      if (table === 'rounds' && failTtlMetadataUpdate && 'ttl_metadata' in patch) {
        return { data: null, error: { message: 'reveal write failed' } }
      }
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
    if (table === 'players' && failPlayersReadCount > 0) {
      failPlayersReadCount--
      return { data: null, error: { message: 'read failed' } }
    }
    if (table === 'players' && failPlayersRead) return { data: null, error: { message: 'read failed' } }
    if (table === 'codewords_player_roles' && failRolesRead) return { data: null, error: { message: 'read failed' } }
    if (table === 'games' && failGamesReads && failGamesReads.count > 0 && selectedCols === failGamesReads.cols) {
      failGamesReads.count--
      return { data: null, error: { message: 'read failed' } }
    }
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
      // ...and the `col.lte.<instant>,col.lte.<instant>` shape of the Two Truths reveal fence (an instant has dots of its own).
      if (expr.includes('.lte.')) {
        const bounds = expr.split(',').map((a) => a.split('.lte.') as [string, string])
        filters.push((r) => bounds.some(([k, v]) => r[k] != null && instantMicros(r[k] as string) <= instantMicros(v)))
        return api
      }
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
/** Only the Two Truths reveal write (a rounds update that folds `ttl_metadata`) fails: the round status update still lands. */
let failTtlMetadataUpdate = false
/** The finish timestamp the guarded removal reports for a finished game (default: the row's own): lets a test report finish A while the row holds finish B. */
let reportedFinishedAt: string | null = null
/** The next N reads of the games table that select exactly these columns fail (the game cannot be read). */
let failGamesReads: { cols: string; count: number } | null = null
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
// The ONE eligibility predicate the fakes model (the SQL's: not a bot, not a spectator, not eliminated); recorded leavers are checked beside it.
const isEligibleSeat = (p: Row) => !p.is_bot && !p.spectator && !p.is_eliminated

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
  if (seatExisted)
    return {
      status: 'seat_retained',
      game_status: g.status,
      session_changed: changed,
      finished_at: g.finished_at ?? null,
    }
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
  // Eligible like the SQL: in this game, not a bot, not a spectator, not eliminated.
  const nominee =
    g.pending_host_player_id &&
    players.some(
      (p) =>
        p.id === g.pending_host_player_id &&
        p.game_id === g.id &&
        isEligibleSeat(p) &&
        !recordedLeaver(g.id as string, p.id)
    )
  const other = g.host_player_id && g.host_player_id !== out && players.some((p) => p.id === g.host_player_id)
  if (nominee || other) {
    clear()
    return { status: 'settled', session_changed: changed }
  }
  const successor = players
    .filter((p) => p.game_id === g.id && isEligibleSeat(p) && p.id !== out && !recordedLeaver(g.id as string, p.id))
    .sort((x, y) => (x.joined_at as number) - (y.joined_at as number) || String(x.id).localeCompare(String(y.id)))[0]
  if (successor) {
    Object.assign(g, {
      pending_host_player_id: successor.id,
      pending_host_nominated_at: 'NOW',
      host_user_id: g.host_user_id === a.p_outgoing_host_user_id && !replay ? null : g.host_user_id,
    })
    return { status: 'nominated', nominee: successor.id, session_changed: changed }
  }
  // Nobody eligible after the seat is gone: the settlement never finishes (the finish with a retained seat is end_game_if_host_alone's).
  // It drops the dead nomination and releases the linkage; the room stays live for the reaper.
  Object.assign(g, {
    pending_host_player_id: null,
    host_user_id: g.host_user_id === a.p_outgoing_host_user_id && !replay ? null : g.host_user_id,
  })
  return { status: 'settled', no_successor: true, session_changed: changed }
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
      isEligibleSeat(p) &&
      p.id !== a.p_outgoing_player_id &&
      !recordedLeaver(g.id as string, p.id)
  )
  // (a pending nominee blocks the end only while it is eligible itself, and the outgoing seat never counts: `eligible` covers both)
  if (
    (g.status !== 'waiting' && g.status !== 'active') ||
    g.sessions_played !== a.p_sessions_played ||
    ((g.session_started_at as string | null) ?? null) !== a.p_session_started_at ||
    g.host_player_id !== a.p_outgoing_player_id ||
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
  closeActiveRounds(g.id)
  return { status: 'finished', finished_now: true, finished_at: FINISHED_AT }
}

/** The finishing statements close the game's active rounds in the SAME transaction (end_game_if_host_alone / remove_player_if_game_open). */
function closeActiveRounds(gameId: unknown) {
  for (const r of tables.rounds ?? []) {
    if (r.game_id === gameId && r.status === 'active') Object.assign(r, { status: 'finished', ended_at: FINISHED_AT })
  }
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
      // The three read-backs of the removal fail, later reads work.
      if (removalRejected === 'flaky') failPlayersReadCount = 3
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
              finished_at: reportedFinishedAt ?? g.finished_at ?? FINISHED_AT,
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
    // answers host_changed and deletes nothing), however the seat became the host's after the caller read the game.
    if (
      !(a as { p_host_leave?: boolean }).p_host_leave &&
      g.host_player_id === a.p_player_id &&
      (g.status === 'waiting' || g.status === 'active')
    ) {
      return { data: { status: 'host_changed' }, error: null }
    }
    // The host leaving ALONE: finished under the lock that would delete the seat; the seat is kept.
    if (
      (a as { p_host_leave?: boolean }).p_host_leave &&
      g.status !== 'finished' &&
      g.host_player_id === a.p_player_id &&
      g.sessions_played === (a.p_sessions_played ?? null) &&
      !tables.players.some(
        (p) =>
          p.game_id === g.id && p.id !== a.p_player_id && isEligibleSeat(p) && !recordedLeaver(g.id as string, p.id)
      )
    ) {
      Object.assign(g, {
        status: 'finished',
        finished_at: FINISHED_AT,
        result_reason: 'host_ended',
        pending_host_player_id: null,
      })
      closeActiveRounds(g.id)
      // The finish COMMITTED above; with the reply-loss switch on, only the answer is lost on the way back.
      if (deleteCommitsButErrors) return { data: null, error: { message: 'response lost' } }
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
    const afterEnd = afterEndAnswer
    afterEndAnswer = null
    afterEnd?.()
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
  is_eliminated: false,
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
  failPlayerDelete = false
  afterPlayerDelete = null
  beforeEndCheck = null
  afterEndAnswer = null
  reportedFinishedAt = null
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
  failTtlMetadataUpdate = false
  failGamesReads = null
  settleCalls = []
  wipeFailBudget = 0
  wordRushSync.syncCalls = 0
  wordRushSync.reverts = 0
  wordRushSync.seatPresentAtSync = []
  wordRushSync.fail = null
  wordRushSync.seatPresent = () => tables.players.some((p) => p.id === HOST_PID)
  bookkeeping.calls = []
  bookkeeping.fail = false
  settleAttempts = []
  deleteCommitsButErrors = false
  removeArgs = []
  participantDeletes = []
  playerDeleteLosesResponse = false
  failPlayersRead = false
  readsFailAfterRejectedDelete = 0
  failRolesRead = false
  failPlayersReadCount = 0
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
    // The delete's own transaction already nominated the eligible successor (the BEFORE DELETE trigger); the settlement that follows
    // finds it and only releases the leaver's user linkage.
    expect(seenDuringRemoval).toBe(OTHER_PID)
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

  it('a pre-removal end check that cannot be reached fails the leave instead of removing a host from a live game', async () => {
    hostOnly('uno')
    failEndCheck = true
    const res = await leave()
    expect(res.status).toBe(500)
    expect(tables.games[0].status).toBe('active')
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(settleCalls).toEqual([])
  })

  it('an end check that cannot be reached invites a repeat only where a repeat can reach it (Codewords: a committed finish answers 400)', async () => {
    hostOnly('uno')
    failEndCheck = true
    const generic = (await (await leave()).json()) as { error: string }
    expect(generic.error).toMatch(/try again/i)
    hostOnly('codewords')
    const cw = (await (await leave()).json()) as { error: string }
    expect(cw.error).not.toMatch(/try again|retry/i)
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

  it('the retained-seat clear is bound to the FINISH it observed: a board reopened and finished again keeps its host link', async () => {
    setup('uno', { finished_at: 'F1' })
    keepSeat = true
    removal.uno.onCall = () => {
      tables.games[0].status = 'finished'
    }
    // After the settlement answered for finish F1 and before the clear: the board reopens and finishes again (same generation, same host seat and user).
    afterSettleAnswer = () => {
      tables.games[0].finished_at = 'F2'
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].host_user_id).toBe('user-host')
  })

  it('a retained leave of the SAME finish still clears the host link', async () => {
    setup('uno', { finished_at: 'F1' })
    keepSeat = true
    removal.uno.onCall = () => {
      tables.games[0].status = 'finished'
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].host_user_id).toBeNull()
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
    // The seat read-back CONFIRMS it gone: the departure is a success (the Leave button must navigate away), with the handoff marked.
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, handoff: 'unresolved' })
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

  it('when everyone else left after the host seat was deleted, the settlement finishes NOTHING (no result without its host seat); the room stays live for the reaper', async () => {
    setup('uno')
    removal.uno.onCall = () => {
      tables.players = tables.players.filter((p) => p.id !== OTHER_PID)
    }
    const res = await leave()
    expect(res.status).toBe(200)
    const g = tables.games[0]
    expect(g.status).toBe('active')
    expect(g.result_reason).toBeUndefined()
    expect(g.pending_host_player_id).toBeNull()
    expect(g.host_user_id).toBeNull()
    expect(bookkeeping.calls).toEqual([])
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

  it('a later leave of the retained host seat re-runs NO cleanup (a delayed re-run could not tell its finish from a replay)', async () => {
    setup('trivia', { status: 'finished', result_reason: 'host_ended', finished_at: '2026-01-01T00:00:00.000Z' })
    tables.rounds = [
      { id: 'old', game_id: 'ABCD', status: 'active', started_at: '2025-12-31T23:59:00.000Z' },
      { id: 'newer', game_id: 'ABCD', status: 'active', started_at: '2026-01-02T00:00:00.000Z' },
    ]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.rounds.map((r) => r.status)).toEqual(['active', 'active'])
    expect(bookkeeping.calls).toEqual([])
  })

  it('does not touch rounds of a live game (Play Again) when the host leaves', async () => {
    setup('trivia', { result_reason: 'host_ended' })
    tables.rounds = [{ id: 'live', game_id: 'ABCD', status: 'active', started_at: '2025-12-31T00:00:00.000Z' }]
    await leave()
    expect(tables.rounds[0].status).toBe('active')
  })

  it('a database-function finish cleans up every active round of the session it ended (no clock comparison; a replay is excluded by the game row, above)', async () => {
    setup('trivia')
    removal.uno.onCall = null
    tables.players = tables.players.filter((p) => p.id === HOST_PID)
    keepSeat = false
    // Force the post-removal path: the session moves on (a start) before the pre-removal end check.
    beforeEndCheck = () => Object.assign(tables.games[0], { session_started_at: 'S2' })
    tables.rounds = [
      { id: 'old', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' },
      { id: 'ahead', game_id: 'ABCD', status: 'active', started_at: '2999-01-01T00:00:00.000Z' },
    ]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.rounds.map((r) => r.status)).toEqual(['finished', 'finished'])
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
    // No generation changed: the answer says the host changed, not that the game was reset.
    const message = ((await res.json()) as { error: string }).error
    expect(message).toMatch(/became the host/i)
    expect(message).not.toMatch(/reset/i)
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
  it('a finish of the SAME generation (only session_started_at moved) that the settlement merely observed is left to the request that committed it', async () => {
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
    expect(tables.rounds.map((r) => r.status)).toEqual(['active'])
  })

  it('...and a failed first settlement attempt does not make it own a finish it only observed (the settlement never commits one)', async () => {
    setup('trivia')
    answerWithHandoff = false
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    afterPlayerDelete = () =>
      Object.assign(tables.games[0], {
        status: 'finished',
        result_reason: 'host_ended',
        finished_at: FINISHED_AT,
        session_started_at: 'S2',
      })
    settleFailBudget = 1
    const res = await leave()
    expect(res.status).toBe(200)
    expect(settleResults[0]).toMatchObject({ status: 'finished', finished_now: false, replayed: false })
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
      afterPlayerDelete = () => deletePlayers([OTHER_PID])
      const res = await leave()
      expect(res.status).toBe(200)
      // The end check, bound to the inspected session, did not finish a game whose session moved on.
      expect(endCalls.map((c) => c.status)).toEqual(['continue'])
      expect(removeArgs.length).toBe(1)
      expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
      // The settle step saw the seat absent and nobody left (same generation): it finishes nothing (the host seat is already gone).
      expect(settleCalls).toHaveLength(1)
      expect(settleCalls[0].seatExisted).toBe(false)
      const g = tables.games[0]
      expect(g.status).toBe('active')
      expect(g.result_reason).toBeUndefined()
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
    // Two failed attempts and the third one ran (a DELETE that skipped the settlement would still find the nominee in place).
    expect(settleAttempts).toHaveLength(3)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    expect(tables.games[0].host_user_id).toBeNull()
  })

  it('says so honestly when it cannot be reached, and a second DELETE cannot recover it (the seat is gone)', async () => {
    setup('uno')
    settleFailBudget = 99
    const first = await leave()
    // The seat is confirmed gone: a successful departure (never an error the Leave button would keep its credential for), with the
    // handoff marked unresolved (the seat delete's own transaction may have nominated a successor; the settlement only releases the linkage).
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ success: true, left: true, handoff: 'unresolved' })
    // The leave itself committed, and so did the nomination the delete trigger wrote in the seat delete's own transaction: an unavailable
    // settlement does not undo it (it only leaves the departed host's user linkage to be released).
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    const g = tables.games[0]
    expect(g.pending_host_player_id).toBe(OTHER_PID)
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
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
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

describe('DELETE /api/players: a per-game engine seat delete (unchanged here)', () => {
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

  // The cleanup of a host-left finish runs once, in the request that committed it. A LATER leave of the retained host seat re-runs
  // nothing: it could pass a "still this finish" check and then wipe the chat / messages of a replay that opened in between.
  it.each([
    ['anonymous_messages', ['anonymous_messages', 'anonymous_room_bans']],
    ['secret_message', ['anonymous_messages', 'anonymous_room_bans']],
  ])('%s: a later leave of the retained host wipes nothing', async (type, wiped) => {
    setup(type, hostLeft)
    for (const t of wiped) tables[t] = [{ id: `${t}-old`, game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
    const res = await leave()
    expect(res.status).toBe(200)
    for (const t of wiped) expect(tables[t]).toHaveLength(1)
  })

  it('codewords: a leave of a finished room is refused as on dev (the round has ended) and wipes no chat', async () => {
    setup('codewords', hostLeft)
    tables.codewords_messages = [{ id: 'old', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
    const res = await leave()
    expect(res.status).toBe(400)
    expect(tables.codewords_messages).toHaveLength(1)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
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
    // The seat is gone (read back): a departure that succeeded, handoff unresolved, the removal's own error kept for diagnosis.
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      success?: boolean
      left?: boolean
      error?: string
      handoff?: string
      removalError?: string
    }
    expect(body).toMatchObject({ success: true, left: true, handoff: 'unresolved', teamRepair: 'pending' })
    expect(body.error).toBeUndefined()
    expect(body.removalError).toBeTruthy()
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
  })

  it('...and a seat the read-back CONFIRMS gone is said to be gone, while an unreadable one keeps the "unknown" wording', async () => {
    setup('codewords')
    deleteCommitsButErrors = true
    settleFailBudget = 99
    const goneRes = await leave()
    const gone = (await goneRes.json()) as { success?: boolean; left?: boolean; removalError?: string }
    expect(goneRes.status).toBe(200)
    expect(gone).toMatchObject({ success: true, left: true })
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

  it('a Codewords seat CONFIRMED retained (the game finished first) with an unreachable settle step invites no repeat (a finished round answers 400)', async () => {
    setup('codewords')
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again|retry/i)
    expect(body.error).toMatch(/will not work/i)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    // The repeat the old answer invited is refused before it can reach the failed operation.
    settleFailBudget = 0
    const repeat = await leave()
    expect(repeat.status).toBe(400)
  })

  it('a retained Codewords seat whose round a Play Again REOPENED before the failed settle is told to try again (the status decides, not the game type)', async () => {
    setup('codewords')
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    onSettleFail = () => Object.assign(tables.games[0], { status: 'active', result_reason: null })
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/try again/i)
    expect(body.error).not.toMatch(/will not work/i)
  })

  it('a retained Codewords seat whose round status cannot be read gets neutral wording: neither "will not work" nor "try again"', async () => {
    setup('codewords')
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    onSettleFail = () => {
      failGamesReads = { cols: 'status', count: 99 }
    }
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).toMatch(/could not be read/)
    expect(body.error).not.toMatch(/will not work|try again/i)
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

  it('a Trivia host whose removal fails and whose first three seat reads fail is answered by the final read: seat kept, the removal error stands', async () => {
    setup('trivia')
    removalRejected = 'flaky'
    const res = await leave()
    expect(res.status).toBe(500)
    const msg = ((await res.json()) as { error: string }).error
    expect(msg).toMatch(/try again/i)
    expect(msg).not.toMatch(/Could not confirm/)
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

  it('a rejected removal with the seat still there but the round FINISHED (lost reply) gives no retry advice and no host-handoff claim', async () => {
    withThird()
    removalRejected = 'present'
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await ordinaryLeave()
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string; handoff?: string }
      expect(body.error).toMatch(/round has ended/)
      expect(body.error).not.toMatch(/try again|retry/i)
      expect(body.handoff).toBeUndefined()
    } finally {
      log.mockRestore()
    }
  })

  it('a rejected removal with the seat still there and the round status unreadable gives neutral wording without a handoff claim', async () => {
    withThird()
    removalRejected = 'present'
    failGamesReads = { cols: 'status', count: 99 }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await ordinaryLeave()
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string; handoff?: string }
      expect(body.error).toMatch(/could not be read/)
      expect(body.handoff).toBeUndefined()
    } finally {
      log.mockRestore()
    }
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
  // finish's identity, and the seat is kept. Neither the bookkeeping nor the cleanup is run here: both belong to the request that
  // committed the finish (nothing retries them; accepted limit).
  const alreadyEnded = () =>
    Object.assign(tables.games[0], { status: 'finished', result_reason: 'host_ended', finished_at: FINISHED_AT })

  it("generic: the finish is another request's: the leave is reported retained and cleans up nothing", async () => {
    setup('trivia')
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    beforeSeatDelete = alreadyEnded
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.rounds?.[0].status).toBe('active')
    expect(bookkeeping.calls).toEqual([])
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
  })

  it('Codewords: the same, and the chat of the room is not wiped by the observer', async () => {
    setup('codewords')
    tables.codewords_messages = [{ id: 'm', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
    beforeSeatDelete = alreadyEnded
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.codewords_messages).toHaveLength(1)
    expect(bookkeeping.calls).toEqual([])
  })

  it.each(['trivia', 'codewords'])(
    "%s: a finish of ANOTHER generation is not this leave's to clean up, and the stale leave neither answers retained nor unsubscribes the seat",
    async (type) => {
      setup(type)
      tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
      beforeSeatDelete = () => Object.assign(alreadyEnded(), { sessions_played: 9 })
      // The replayed seat's registrations in BOTH push tables: a stale leave must leave them alone.
      tables.push_subscriptions = [{ id: 'ps-r', game_id: 'ABCD', player_id: HOST_PID }]
      tables.mobile_push_tokens = [{ id: 'mt-r', game_id: 'ABCD', player_id: HOST_PID }]
      const res = await leave()
      // A stale leave: the caller retries against the generation that is current (no `retained` answer, which would drop its push
      // registrations by game and player id from the NEW game).
      expect(res.status).toBe(409)
      expect(((await res.json()) as { retained?: boolean }).retained).toBeUndefined()
      expect(tables.rounds?.[0].status).toBe('active')
      expect(bookkeeping.calls).toEqual([])
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      expect(tables.push_subscriptions.map((r) => r.id)).toEqual(['ps-r'])
      expect(tables.mobile_push_tokens.map((r) => r.id)).toEqual(['mt-r'])
    }
  )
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
      tables.push_subscriptions = [{ id: 'ps-b', game_id: 'ABCD', player_id: HOST_PID }]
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
      // A stale leave (as the guarded removal answers it): not `retained`, so generation B's push registrations stay.
      expect(res.status).toBe(409)
      expect(((await res.json()) as { retained?: boolean }).retained).toBeUndefined()
      expect(tables.push_subscriptions).toHaveLength(1)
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
    // The retained seat is registered for push (a replay may have opened since the finish this leave saw): not unsubscribed here.
    tables.push_subscriptions = [{ id: 'ps-b', game_id: 'ABCD', player_id: HOST_PID }]
    tables.mobile_push_tokens = [{ id: 'mt-b', game_id: 'ABCD', player_id: HOST_PID }]
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.games[0].pending_host_player_id).toBeNull()
    expect(tables.push_subscriptions).toHaveLength(1)
    expect(tables.mobile_push_tokens).toHaveLength(1)
  })

  it('a generic leave whose game finished before the delete keeps the seat and the push registrations of whatever generation is current', async () => {
    setup('trivia')
    tables.push_subscriptions = [{ id: 'ps-b', game_id: 'ABCD', player_id: HOST_PID }]
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.push_subscriptions).toHaveLength(1)
  })

  // Word Rush keeps its dev leave (its durable leave is a later slice): the sync, which resumes pending round scoring while the
  // leaver's answers still exist, runs BEFORE a plain seat delete, never through the guarded database function.
  it('a Word Rush leave syncs the session once BEFORE the seat delete, and deletes without the guarded function', async () => {
    setup('word_rush')
    wordRushSync.seatPresent = () => tables.players.some((p) => p.id === HOST_PID)
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(wordRushSync.syncCalls).toBe(1)
    expect(wordRushSync.seatPresentAtSync).toEqual([true])
    expect(wordRushSync.reverts).toBe(0)
    expect(removeArgs).toEqual([])
  })

  it('a Word Rush bare seat delete commits the nominee in the same transaction, before any settlement can fill it', async () => {
    setup('word_rush')
    wordRushSync.seatPresent = () => tables.players.some((p) => p.id === HOST_PID)
    const atCommit: unknown[] = []
    afterPlayerDelete = () => atCommit.push(tables.games[0].pending_host_player_id)
    const res = await leave()
    expect(res.status).toBe(200)
    // (the hook runs at the delete's commit: the delete trigger has nominated the one eligible successor, not a later settlement)
    expect(atCommit).toEqual([OTHER_PID])
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
  })

  it('a Word Rush seat of an ALREADY finished game is never deleted: the finished guard answers retained before any sync or delete', async () => {
    setup('word_rush', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(wordRushSync.syncCalls).toBe(0)
  })

  it('a Word Rush session sync that fails before the delete fails the leave and deletes nothing', async () => {
    setup('word_rush')
    wordRushSync.fail = 'error'
    const res = await leave()
    expect(res.status).toBe(500)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(wordRushSync.reverts).toBe(0)
  })

  it('a Word Rush delete that failed with the seat still there restores the roster', async () => {
    setup('word_rush')
    failPlayerDelete = true
    const res = await leave()
    expect(res.status).toBe(500)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(wordRushSync.reverts).toBe(1)
  })

  it('a Word Rush delete that COMMITTED but lost its response is a confirmed departure: the roster is NOT restored', async () => {
    setup('word_rush')
    playerDeleteLosesResponse = true
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(HOST_PID)
    expect(wordRushSync.reverts).toBe(0)
  })

  it('a Word Rush delete whose seat cannot be read back neither restores the roster nor claims an outcome', async () => {
    setup('word_rush')
    playerDeleteLosesResponse = true
    afterPlayerDelete = () => {
      failPlayersRead = true
    }
    const res = await leave()
    expect(res.status).toBe(500)
    expect(wordRushSync.reverts).toBe(0)
  })

  it('a Word Rush delete rejected while every seat read-back failed restores nothing late and claims no outcome', async () => {
    setup('word_rush')
    failPlayerDelete = true
    readsFailAfterRejectedDelete = 3
    const res = await leave()
    // No late compensation (it could not be bound to the exact turn state): the answer is the uncertainty, the roster is left to the next leave.
    expect(res.status).toBe(500)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(wordRushSync.reverts).toBe(0)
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
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, handoff: 'unresolved' })
  })
})

describe('DELETE /api/players: a pending nominee counts only while it is ELIGIBLE (same rule as the SQL)', () => {
  it('a spectator nominee with an eligible player remaining is replaced by the eligible player', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3, { spectator: true }))
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    // A replacement is a NEW nomination: its timestamp is refreshed (the eligible nominee's below stays 'T').
    expect(tables.games[0].pending_host_nominated_at).toBe('NOW')
  })

  it('a bot nominee is replaced the same way', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3, { is_bot: true }))
    await leave()
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    expect(tables.games[0].pending_host_nominated_at).toBe('NOW')
  })

  it('an eligible nominee is kept', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3))
    await leave()
    expect(tables.games[0].pending_host_player_id).toBe(THIRD_PID)
    expect(tables.games[0].pending_host_nominated_at).toBe('T')
  })

  // The replacement is made by the seat delete's own transaction (the BEFORE DELETE trigger), BEFORE any settlement call: with the
  // settlement unreachable the fallback cannot repair anything, so these cases only pass when the delete itself re-elected.
  it('the delete itself replaces a spectator nominee, before the first settlement call (the settlement cannot repair it)', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3, { spectator: true }))
    settleFailBudget = 99
    let nomineeAtFirstSettle: unknown = 'no settle call'
    onSettleFail = () => {
      if (nomineeAtFirstSettle === 'no settle call') nomineeAtFirstSettle = tables.games[0].pending_host_player_id
    }
    await leave()
    expect(nomineeAtFirstSettle).toBe(OTHER_PID)
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    expect(tables.games[0].pending_host_nominated_at).toBe('NOW')
  })

  it('the delete itself replaces a bot nominee the same way', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3, { is_bot: true }))
    settleFailBudget = 99
    await leave()
    expect(tables.games[0].pending_host_player_id).toBe(OTHER_PID)
    expect(tables.games[0].pending_host_nominated_at).toBe('NOW')
  })

  it('control: the delete keeps an eligible existing nominee (the settlement unreachable)', async () => {
    setup('uno', { pending_host_player_id: THIRD_PID, pending_host_nominated_at: 'T' })
    tables.players.push(player(THIRD_PID, 'Third', 3))
    settleFailBudget = 99
    await leave()
    expect(tables.games[0].pending_host_player_id).toBe(THIRD_PID)
    expect(tables.games[0].pending_host_nominated_at).toBe('T')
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
    expect(res.status).toBe(200)
    const body = (await res.json()) as { success?: boolean; left?: boolean; handoff?: string; removalError?: string }
    expect(body).toMatchObject({ success: true, left: true, handoff: 'unresolved' })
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

  // The refusal happens before any write, so a settlement that cannot run (and a seat that cannot be read back) must not turn it into
  // the unknown outcome "may or may not have completed": the host keeps the instruction to retry with the seat's current name.
  it('a renamed seat whose settlement and seat read-back both fail still answers the rename refusal', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    tables.participants = [{ id: 'p-host', game_id: 'ABCD', name: 'Host' }]
    beforeSeatDelete = () => {
      tables.players = tables.players.map((p) => (p.id === HOST_PID ? { ...p, name: 'Renamed' } : p))
      failPlayersRead = true
    }
    settleFailBudget = 99
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(409)
      const body = (await res.json()) as { error: string; handoff?: string }
      expect(body.error).toMatch(/renamed/i)
      expect(body.error).not.toMatch(/may or may not/)
      expect(body.handoff).toBeUndefined()
    } finally {
      log.mockRestore()
    }
  })

  it('an ambiguous participant whose settlement and seat read-back both fail still answers the ambiguity refusal', async () => {
    setup('trivia', { participant_mode: 'joiners' })
    tables.participants = [
      { id: 'p1', game_id: 'ABCD', name: 'Host' },
      { id: 'p2', game_id: 'ABCD', name: 'Host' },
    ]
    beforeSeatDelete = () => {
      failPlayersRead = true
    }
    settleFailBudget = 99
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(409)
      const body = (await res.json()) as { error: string; handoff?: string }
      expect(body.error).not.toMatch(/may or may not/)
      expect(body.handoff).toBeUndefined()
    } finally {
      log.mockRestore()
    }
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
    expect(res.status).toBe(200)
    const body = (await res.json()) as { success?: boolean; left?: boolean; handoff?: string; removalError?: string }
    expect(body).toMatchObject({ success: true, left: true, handoff: 'unresolved' })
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

  it('the host leaving with only an ELIMINATED (seated, non-spectating) opponent ends the game and keeps the host seat; a non-eliminated one is the control', async () => {
    setup('uno')
    tables.players = [player(HOST_PID, 'Host', 1), player(THIRD_PID, 'Third', 3, { is_eliminated: true })]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls).toEqual([{ status: 'finished', finished_now: true, finished_at: FINISHED_AT }])
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(removalCalls).toBe(0)
  })

  it('control: the same roster with a NON-eliminated opponent continues and removes the seat', async () => {
    setup('uno')
    tables.players = [player(HOST_PID, 'Host', 1), player(THIRD_PID, 'Third', 3)]
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls).toEqual([{ status: 'continue', game_status: 'active' }])
    expect(removalCalls).toBe(1)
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

describe('DELETE /api/players: a retained seat is re-checked before "try again" is advised', () => {
  it('the seat was deleted while the settlement was unreachable: the unresolved response, never a retry the token cannot honour', async () => {
    setup('trivia', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    settleFailBudget = 99
    onSettleFail = () => deletePlayers([HOST_PID])
    const res = await leave()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, handoff: 'unresolved' })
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

describe('DELETE /api/players: a failed cleanup after the removal finished the game is logged, not retried', () => {
  it("generic: the round closed with the finish itself and the application never updates rounds again (a replay's round is not its to close); the seat is kept and the leave is answered retained", async () => {
    setup('trivia')
    Object.assign(tables.games[0], { host_player_id: HOST_PID })
    tables.rounds = [{ id: 'r1', game_id: 'ABCD', status: 'active', started_at: '2000-01-01T00:00:00.000Z' }]
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    // A round update from the application would fail here: the cleanup must not attempt one at all (it would also close a replay's
    // first round after a Play Again + Start that landed between the finish and the cleanup).
    failFinishRounds = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(200)
      expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining('cleanup after host-left finish failed'),
        expect.anything()
      )
      expect(tables.games[0].result_reason).toBe('host_ended')
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      // The finish closed the round in its own transaction; the application issued no round update of its own.
      expect(tables.rounds[0].status).toBe('finished')
      expect(roundUpdateLog).toEqual([])
      failFinishRounds = false
      const retry = await leave()
      expect(retry.status).toBe(200)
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
      expect(res.status).toBe(200)
      expect(((await res.json()) as { retained?: boolean }).retained).toBe(true)
      // The wipe really ran (it consumed the injected failure) and the operator log carries its error.
      expect(wipeFailBudget).toBeLessThan(99)
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('cleanup after host-left finish failed'),
        expect.anything()
      )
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

describe('DELETE /api/players: a Two Truths host-left finish whose reveal failed stays recoverable', () => {
  const finishedRounds = () => tables.rounds.map((r) => r.status)
  it('the first leave answers a repeatable error (the seat is kept); the repeat re-runs the reveal and is then retained', async () => {
    hostOnly('two_truths')
    tables.rounds = [
      {
        id: 'r1',
        game_id: 'ABCD',
        status: 'active',
        started_at: '2000-01-01T00:00:00.000Z',
        ttl_metadata: { statements: ['a', 'b', 'c'] },
      },
    ]
    tables.ttl_round_lies = [{ round_id: 'r1', lie_index: 2 }]
    failTtlMetadataUpdate = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).toMatch(/try again/i)
      expect(tables.games[0].result_reason).toBe('host_ended')
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      // Still failing: the repeat is a repeatable error too, not "retained".
      const again = await leave()
      expect(again.status).toBe(500)
      failTtlMetadataUpdate = false
      const done = await leave()
      expect(done.status).toBe(200)
      expect(((await done.json()) as { retained?: boolean }).retained).toBe(true)
      expect(finishedRounds()).toEqual(['finished'])
    } finally {
      log.mockRestore()
    }
  })
})

describe('DELETE /api/players: a Two Truths reveal that fails AFTER its round closed is retried and published', () => {
  const seedTwoTruthsRound = (startedAt = '2000-01-01T00:00:00.000Z') => {
    tables.rounds = [
      {
        id: 'r1',
        game_id: 'ABCD',
        status: 'active',
        started_at: startedAt,
        ttl_metadata: { statements: ['a', 'b', 'c'] },
      },
    ]
    tables.ttl_round_lies = [{ round_id: 'r1', lie_index: 2 }]
    tables.ttl_guesses = [
      { id: 'g1', round_id: 'r1', player_id: OTHER_PID, guessed_index: 0, is_correct: false, points: 0, guessed_at: 1 },
    ]
  }
  const published = () => tables.rounds[0].ttl_metadata as { lie_index?: number; guesses?: unknown[] }

  it('the round is already finished but its metadata write failed: the repeat leave publishes the lie and the guesses', async () => {
    hostOnly('two_truths')
    seedTwoTruthsRound()
    failTtlMetadataUpdate = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).toMatch(/try again/i)
      // The status update landed, the reveal did not: a retry that only looked at ACTIVE rounds would leave it so forever.
      expect(tables.rounds[0].status).toBe('finished')
      expect(published().lie_index).toBeUndefined()
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      failTtlMetadataUpdate = false
      const done = await leave()
      expect(done.status).toBe(200)
      expect(((await done.json()) as { retained?: boolean }).retained).toBe(true)
      expect(published().lie_index).toBe(2)
      expect(published().guesses).toHaveLength(1)
    } finally {
      log.mockRestore()
    }
  })

  it('a round the application clock stamped AFTER the database finish time is still closed and revealed', async () => {
    hostOnly('two_truths')
    // FINISHED_AT is database time; Two Truths stamps started_at with the application clock, which can run ahead of it.
    seedTwoTruthsRound('2999-01-01T00:00:00.000Z')
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.rounds[0].status).toBe('finished')
    expect(published().lie_index).toBe(2)
    expect(published().guesses).toHaveLength(1)
  })

  it('the last successor leaves after the end check: the guarded removal finishes the game, the reveal fails, and the leave is NOT answered as a success', async () => {
    setup('two_truths')
    seedTwoTruthsRound()
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    failTtlMetadataUpdate = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      // A 200 here would make the leave button drop the credential, and nothing would ever retry the reveal.
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).toMatch(/try again/i)
      expect(tables.games[0].status).toBe('finished')
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      failTtlMetadataUpdate = false
      const done = await leave()
      expect(done.status).toBe(200)
      expect(published().lie_index).toBe(2)
      expect(published().guesses).toHaveLength(1)
    } finally {
      log.mockRestore()
    }
  })

  it('a finish ANOTHER leave committed (this leave only observes it) keeps its Two Truths reveal retryable: a failed reveal is not a success', async () => {
    setup('two_truths')
    seedTwoTruthsRound()
    beforeSeatDelete = () => {
      Object.assign(tables.games[0], { status: 'finished', result_reason: 'host_ended', finished_at: FINISHED_AT })
      // The finishing statement closed the round in its own transaction (same instant as the finish).
      Object.assign(tables.rounds[0], { status: 'finished', ended_at: FINISHED_AT })
    }
    failTtlMetadataUpdate = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).toMatch(/try again/i)
      expect(bookkeeping.calls).toEqual([])
      expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
      failTtlMetadataUpdate = false
      const done = await leave()
      expect(done.status).toBe(200)
      expect(published().lie_index).toBe(2)
    } finally {
      log.mockRestore()
    }
  })

  describe('the observed finish is bound to its identity', () => {
    const FINISH_B = '2026-06-06T06:06:06.000Z'
    // The row holds a later finish B (a Play Again opened and ended in between): its round is FINISHED at B with the lie still
    // unpublished, i.e. exactly what a stale cleanup of finish A could wrongly reveal (the reveal selects only finished rounds).
    const finishBWithUnpublishedLie = () => {
      beforeSeatDelete = () => {
        Object.assign(tables.games[0], { status: 'finished', result_reason: 'host_ended', finished_at: FINISH_B })
        Object.assign(tables.rounds[0], { status: 'finished', ended_at: FINISH_B })
      }
    }

    it('a replay that finished since (another finish) is not revealed or wiped by the stale finish A', async () => {
      setup('two_truths')
      seedTwoTruthsRound()
      // The removal reports finish A while the row now holds finish B.
      reportedFinishedAt = FINISHED_AT
      finishBWithUnpublishedLie()
      const res = await leave()
      expect(res.status).toBe(200)
      expect(tables.rounds[0].status).toBe('finished')
      expect(published().lie_index).toBeUndefined()
      expect(bookkeeping.calls).toEqual([])
    })

    it('control: a response naming finish B itself publishes the lie', async () => {
      setup('two_truths')
      seedTwoTruthsRound()
      reportedFinishedAt = FINISH_B
      finishBWithUnpublishedLie()
      const res = await leave()
      expect(res.status).toBe(200)
      expect(published().lie_index).toBe(2)
    })
  })

  it('control: the same race with a reveal that works is a retained success', async () => {
    setup('two_truths')
    seedTwoTruthsRound()
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(published().lie_index).toBe(2)
  })
})

describe('DELETE /api/players: a finish another leave committed is not cleaned up twice', () => {
  const room = () => {
    hostOnly('codewords')
    tables.codewords_messages = [{ id: 'm1', game_id: 'ABCD' }]
  }
  it('a finish this request only OBSERVED (the racing leave cleans up after it) keeps its chat untouched', async () => {
    room()
    beforeEndCheck = () =>
      Object.assign(tables.games[0], { status: 'finished', finished_at: FINISHED_AT, result_reason: 'host_ended' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls[0]).toMatchObject({ status: 'finished', finished_now: false })
    expect(tables.codewords_messages).toHaveLength(1)
  })
  it('a finish this request committed itself wipes the chat (control)', async () => {
    room()
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.codewords_messages).toHaveLength(0)
  })
  it("an end check that errored AFTER committing hides this request's own finish: the repeat that observes it still cleans up", async () => {
    room()
    endCommitThenLose = 1
    const res = await leave()
    expect(res.status).toBe(200)
    expect(endCalls.map((c) => c.finished_now)).toEqual([true, false])
    expect(tables.codewords_messages).toHaveLength(0)
  })
})

describe('DELETE /api/players: bookkeeping after a host-left finish needs a verified finish', () => {
  it('a finish identity read that keeps failing is logged and runs no bookkeeping against an unverified finish', async () => {
    hostOnly('trivia')
    failGamesReads = { cols: 'status, finished_at', count: 99 }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(200)
      expect(bookkeeping.calls).toEqual([])
      expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be verified'))
    } finally {
      log.mockRestore()
    }
  })
  it('a single failed read is read again, and the bookkeeping the finish owes still runs', async () => {
    hostOnly('trivia')
    failGamesReads = { cols: 'status, finished_at', count: 1 }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(bookkeeping.calls).toEqual([['ABCD', FINISHED_AT, false]])
  })
  it('a finish that is confirmed to be a different one is skipped without an error log or a bookkeeping call', async () => {
    hostOnly('trivia')
    // The end check answers finish A; before the route verifies it the room has been reopened and finished again (finish B).
    afterEndAnswer = () => Object.assign(tables.games[0], { finished_at: '2026-06-06T06:06:06.000Z' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(200)
      expect(endCalls[0]).toMatchObject({ status: 'finished', finished_at: FINISHED_AT })
      expect(bookkeeping.calls).toEqual([])
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })
  it('control: the matching finish runs its bookkeeping exactly once', async () => {
    hostOnly('trivia')
    const res = await leave()
    expect(res.status).toBe(200)
    expect(bookkeeping.calls).toEqual([['ABCD', FINISHED_AT, false]])
  })
})

describe('DELETE /api/players: the credential is checked before a repeat is advised after a removal error', () => {
  const rotate = () => {
    tables.players.find((p) => p.id === HOST_PID)!.resume_token = 'ROTATED1'
  }
  it('the removal fails, the settlement is unreachable and another device took the seat over: no repeat is advised', async () => {
    setup('trivia')
    removalRejected = 'present'
    settleFailBudget = 99
    onSettleFail = rotate
    const res = await leave()
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.handoff).toBe('unresolved')
    expect(body.error).not.toMatch(/try again|retry/i)
  })
  it('the removal fails, the settlement answers, and another device took the seat over: the same answer', async () => {
    setup('trivia')
    removalRejected = 'present'
    afterSettleAnswer = rotate
    const res = await leave()
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: string; handoff?: string }
    expect(body.error).toMatch(/no longer signed in/i)
    // The settlement succeeded: the credential conflict is reported alone, with no unresolved-handoff marker.
    expect(body.handoff).toBeUndefined()
  })
  it('the generic removal read-back sees the rotated credential too', async () => {
    setup('trivia')
    removalRejected = 'present'
    beforeSeatDelete = rotate
    const res = await leave()
    expect(res.status).toBe(409)
    expect(((await res.json()) as { handoff?: string }).handoff).toBeUndefined()
  })
  it('control: the seat is open and the credential still matches, so the removal error stands', async () => {
    setup('trivia')
    removalRejected = 'present'
    settleFailBudget = 99
    const res = await leave()
    expect(res.status).toBe(500)
    expect(((await res.json()) as { error: string }).error).not.toMatch(/no longer signed in/i)
  })
})

describe('DELETE /api/players: an unreadable Codewords game is not a finished round', () => {
  const unreadable = () => {
    failGamesReads = { cols: 'status', count: 99 }
  }
  it('removal error, seat open, game unreadable (settlement unreachable): neither "the round ended" nor "repeat it" is claimed', async () => {
    setup('codewords')
    removalRejected = 'present'
    settleFailBudget = 99
    onSettleFail = unreadable
    const res = await leave()
    expect(res.status).toBe(500)
    const { error } = (await res.json()) as { error: string }
    expect(error).not.toMatch(/round has ended/i)
    expect(error).not.toMatch(/try again/i)
    expect(error).toMatch(/could not be read/i)
  })
  it('the same when the settlement answered', async () => {
    setup('codewords')
    removalRejected = 'present'
    afterSettleAnswer = unreadable
    const res = await leave()
    expect(res.status).toBe(500)
    const { error } = (await res.json()) as { error: string }
    expect(error).not.toMatch(/round has ended/i)
    expect(error).toMatch(/could not be read/i)
  })
})

describe('DELETE /api/players: a retained host leave never unlinks a board that Play Again reopened', () => {
  it('the linkage clear only applies while the game is still finished', async () => {
    setup('secret_message', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    // Play Again reopens the board between the settlement's answer and the clear.
    afterSettleAnswer = () => Object.assign(tables.games[0], { status: 'active' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].host_user_id).toBe('user-host')
  })
  it('control: the same leave of a board that stays finished does release the link', async () => {
    setup('secret_message', { status: 'finished', result_reason: 'admin_ended', finished_at: 'F' })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].host_user_id).toBeNull()
  })
})

describe('DELETE /api/players: a Codewords leave whose removal finished the round never invites a retry', () => {
  const lostReplyOverFinishedRound = async (replyLost: boolean) => {
    setup('codewords')
    tables.codewords_messages = [{ id: 'msg-1', game_id: 'ABCD', created_at: '2025-12-31T23:59:00.000Z' }]
    // The last successor leaves after the host-alone check, so the GUARDED removal itself (the fake's host-leave branch, which
    // commits status 'finished' / 'host_ended' under its lock) finishes the round and keeps the host seat. The reply-loss switch
    // applies only AFTER that commit; the fixture does not set the finish itself.
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    deleteCommitsButErrors = replyLost
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      return await leave()
    } finally {
      log.mockRestore()
    }
  }
  it('the seat is kept in a finished round: the answer says reload (a repeat is refused up front)', async () => {
    const res = await lostReplyOverFinishedRound(true)
    // The finish was committed by the removal itself, not seeded.
    expect(tables.games[0].status).toBe('finished')
    expect(tables.games[0].result_reason).toBe('host_ended')
    expect(res.status).toBe(500)
    const { error } = (await res.json()) as { error: string }
    expect(error).toMatch(/reload/i)
    expect(error).not.toMatch(/try again/i)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    // Accepted limit (H2 / F1): the finish's cleanup is bound to a reply that never arrived, and a repeat leave of a finished Codewords
    // room is refused (400), so the chat of the room is not wiped here.
    expect(tables.codewords_messages).toHaveLength(1)
  })
  it('control: the acknowledged finish (the reply arrives) is cleaned up by the request that committed it', async () => {
    const res = await lostReplyOverFinishedRound(false)
    expect(tables.games[0].status).toBe('finished')
    expect(tables.games[0].result_reason).toBe('host_ended')
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).toContain(HOST_PID)
    expect(tables.codewords_messages).toHaveLength(0)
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

// A host kick authenticates the HOST (the target is not the caller), unlike a leave, where the target removes their own seat.
const KICK_HOST_TOKEN = 'host-token-1'
const kick = (playerId: string) =>
  DELETE(
    new NextRequest('https://x.test/api/players', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameCode: 'abcd', playerId, hostToken: KICK_HOST_TOKEN }),
    })
  )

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

describe('DELETE /api/players: team-repair guidance and a room deleted under the leave', () => {
  const leaveAs = (playerId: string) =>
    DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId, resumeToken: 'ZZZZ9999' }),
      })
    )

  it('a waiting Codewords lobby has no board to reload: the unchecked team is reported as `lobby`, not `pending`', async () => {
    setup('codewords', { status: 'waiting' })
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    removal.reconcileError = 'read failed'
    const res = await leaveAs(OTHER_PID)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'lobby' })
  })

  it('the same through a lost-reply host leave of a waiting lobby (the read-back answer)', async () => {
    setup('codewords', { status: 'waiting' })
    deleteCommitsButErrors = true
    const res = await leave()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'lobby' })
  })

  it('an active round keeps the board-reload answer (`pending`): the board read can repair it', async () => {
    setup('codewords')
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    removal.reconcileError = 'read failed'
    const res = await leaveAs(OTHER_PID)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'pending' })
  })

  it('a room deleted after the seat was read (game_missing) is acknowledged without reconciling a team of a room that no longer exists', async () => {
    setup('codewords')
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    removal.reconcileError = 'read failed'
    beforeSeatDelete = () => {
      tables.games = []
    }
    const res = await leaveAs(OTHER_PID)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(removal.reconcileTeams).toEqual([])
  })

  it('a deleted room is also acknowledged by the generic removal (no engine follow-up runs against a missing game)', async () => {
    setup('sudoku')
    beforeSeatDelete = () => {
      tables.games = []
    }
    const res = await leaveAs(OTHER_PID)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
  })

  it('an actual deletion still reconciles the team (control)', async () => {
    setup('codewords')
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    const res = await leaveAs(OTHER_PID)
    expect(res.status).toBe(200)
    expect(removal.reconcileTeams).toEqual(['blue'])
  })
})

describe('DELETE /api/players: a known Two Truths reveal failure keeps its retry advice when the seat cannot be read back', () => {
  it('the repeat leave of the kept host seat answers the reveal retry, not "repeating the leave may not work"', async () => {
    hostOnly('two_truths')
    tables.rounds = [
      {
        id: 'r1',
        game_id: 'ABCD',
        status: 'active',
        started_at: '2000-01-01T00:00:00.000Z',
        ttl_metadata: { statements: ['a', 'b', 'c'] },
      },
    ]
    tables.ttl_round_lies = [{ round_id: 'r1', lie_index: 2 }]
    failTtlMetadataUpdate = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await leave()).status).toBe(500)
      // The repeat re-runs the reveal (still failing); the settlement confirms the seat is retained, and the read-back then fails.
      afterSettleAnswer = () => {
        failPlayersRead = true
      }
      const again = await leave()
      expect(again.status).toBe(500)
      const body = (await again.json()) as { error: string }
      expect(body.error).toMatch(/revealing the final round did not complete — try again/)
      expect(body.error).not.toMatch(/may or may not/)
    } finally {
      log.mockRestore()
    }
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

describe('DELETE /api/players: review 6278809218 (marker, final seat read, current team-repair state)', () => {
  const leaveAs = (playerId: string) =>
    DELETE(
      new NextRequest('https://x.test/api/players', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameCode: 'abcd', playerId, resumeToken: 'ZZZZ9999' }),
      })
    )

  it('a Codewords removal error with the seat retained after a SUCCESSFUL settlement carries no unresolved-handoff marker', async () => {
    setup('codewords')
    removalRejected = 'present'
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string; handoff?: string }
      expect(body.error).toMatch(/round has ended/)
      expect(body.handoff).toBeUndefined()
    } finally {
      log.mockRestore()
    }
  })

  it('an unreachable settlement whose final seat read confirms the seat answers the removal error, not the earlier uncertainty (handoff still marked)', async () => {
    setup('trivia')
    removalRejected = 'flaky'
    settleFailBudget = 99
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await leave()
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string; handoff?: string }
      expect(body.error).toMatch(/Something went wrong/)
      expect(body.error).not.toMatch(/Could not confirm/)
      expect(body.handoff).toBe('unresolved')
    } finally {
      log.mockRestore()
    }
  })

  it('a Play Again that returned the room to its lobby during the kick: the unchecked team is reported as `lobby`, not `pending`', async () => {
    setup('codewords', { host_token: KICK_HOST_TOKEN })
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    removal.reconcileError = 'read failed'
    // A real Play Again reopens the room AND bumps the generation; it can only win after the removal commits (before it, the RPC rejects the stale leave).
    afterPlayerDelete = () => Object.assign(tables.games[0], { status: 'waiting', sessions_played: 2 })
    const res = await kick(OTHER_PID)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'lobby' })
  })

  it("a host kick whose active round could not be checked reports `pending` (control: the same through the player's own leave)", async () => {
    setup('codewords', { host_token: KICK_HOST_TOKEN })
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    removal.reconcileError = 'read failed'
    const res = await kick(OTHER_PID)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'pending' })
  })

  it("a kick whose departing player's team could not be read still succeeds and reports repair guidance (nothing could reconcile it)", async () => {
    setup('codewords', { host_token: KICK_HOST_TOKEN })
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    failRolesRead = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await kick(OTHER_PID)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'pending' })
      expect(tables.players.map((p) => p.id)).not.toContain(OTHER_PID)
      expect(removal.reconcileTeams).toEqual([])
    } finally {
      log.mockRestore()
    }
  })

  it('control: a role read that succeeded with no role row stays a plain success (the player had no team to repair)', async () => {
    setup('codewords', { host_token: KICK_HOST_TOKEN })
    const res = await kick(OTHER_PID)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.success).toBe(true)
    expect(body.teamRepair).toBeUndefined()
    expect(body.left).toBeUndefined()
  })

  it('a team that could not be read in a waiting lobby reports `lobby` (no board to reload)', async () => {
    setup('codewords', { host_token: KICK_HOST_TOKEN, status: 'waiting' })
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    failRolesRead = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await (await kick(OTHER_PID)).json()).toEqual({ success: true, left: true, teamRepair: 'lobby' })
    } finally {
      log.mockRestore()
    }
  })

  it('the same through a lost-reply host leave (the read-back answer uses the room as it is now)', async () => {
    setup('codewords')
    deleteCommitsButErrors = true
    // A real Play Again reopens the room AND bumps the generation; it can only win after the removal commits (before it, the RPC rejects the stale leave).
    afterPlayerDelete = () => Object.assign(tables.games[0], { status: 'waiting', sessions_played: 2 })
    const res = await leave()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, left: true, teamRepair: 'lobby' })
  })

  it('a round that finished after the kick committed gets no repair guidance at all (the board repairs a roster only while active); the departure stands', async () => {
    setup('codewords', { host_token: KICK_HOST_TOKEN })
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    removal.reconcileError = 'read failed'
    afterPlayerDelete = () => Object.assign(tables.games[0], { status: 'finished' })
    const res = await kick(OTHER_PID)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true })
    expect(tables.players.map((p) => p.id)).not.toContain(OTHER_PID)
  })

  it('a room deleted after the kick committed (successful status read, no row) gets no repair guidance at all', async () => {
    setup('codewords', { host_token: KICK_HOST_TOKEN })
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    failRolesRead = true
    afterPlayerDelete = () => {
      tables.games.splice(0, tables.games.length)
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await kick(OTHER_PID)
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.teamRepair).toBeUndefined()
      expect(body.success).toBe(true)
    } finally {
      log.mockRestore()
    }
  })

  it('a room state that cannot be read gets neutral guidance and the confirmed departure stands', async () => {
    setup('codewords')
    tables.codewords_player_roles.push({ game_id: 'ABCD', player_id: OTHER_PID, team: 'blue' })
    removal.reconcileError = 'read failed'
    afterPlayerDelete = () => {
      failGamesReads = { cols: 'status', count: 99 }
    }
    const res = await leaveAs(OTHER_PID)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, left: true, teamRepair: 'unknown' })
    expect(tables.players.map((p) => p.id)).not.toContain(OTHER_PID)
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

  it('anonymous_messages: the session cleanup the route owes after the guarded finish wipes the messages and bans', async () => {
    setup('anonymous_messages')
    Object.assign(tables.games[0], { host_player_id: HOST_PID })
    const old = { game_id: 'ABCD', created_at: '2000-01-01T00:00:00.000Z' }
    tables.anonymous_messages = [{ id: 'm1', ...old }]
    tables.anonymous_room_bans = [{ id: 'b1', ...old }]
    beforeSeatDelete = () => {
      tables.players = tables.players.filter((p) => p.id === HOST_PID)
    }
    const res = await leave()
    expect(res.status).toBe(200)
    expect(tables.games[0].result_reason).toBe('host_ended')
    // The database function wrote the finish; clearing the session's messages and bans is the ROUTE's work after it.
    expect(tables.anonymous_messages).toEqual([])
    expect(tables.anonymous_room_bans).toEqual([])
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

  // A kick that loses to a finish keeps the seat: the host must hear that nobody was removed (a success answer would make the host UI
  // drop the player locally while the database kept the seat). A player's own leave that loses the same race stays a retained success.
  it.each(['codewords', 'trivia'])(
    '%s: a host kick that loses to a finish is a conflict, not a success; the seat stays',
    async (type) => {
      setup(type, { host_token: HOST_TOKEN })
      beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
      const res = await removeWithHostToken(OTHER_PID)
      expect(res.status).toBe(409)
      const body = (await res.json()) as { error?: string; success?: boolean; retained?: boolean }
      expect(body.error).toMatch(/not removed/i)
      expect(body.success).toBeUndefined()
      expect(body.retained).toBeUndefined()
      expect(tables.players.map((p) => p.id)).toContain(OTHER_PID)
    }
  )

  it('codewords: a host kick refused by a finish whose reply was LOST reports the target as not removed (409), not the self-leave wording', async () => {
    setup('codewords', { host_token: HOST_TOKEN })
    removalRejected = 'present'
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await removeWithHostToken(OTHER_PID)
      expect(res.status).toBe(409)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/not removed/i)
      expect(body.error).not.toMatch(/your seat was kept/i)
      expect(tables.players.map((p) => p.id)).toContain(OTHER_PID)
    } finally {
      log.mockRestore()
    }
  })

  it('trivia: a host kick refused by a finish whose reply was LOST is the same 409 (a finished room cannot accept the retry)', async () => {
    setup('trivia', { host_token: HOST_TOKEN })
    removalRejected = 'present'
    beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await removeWithHostToken(OTHER_PID)
      expect(res.status).toBe(409)
      expect(((await res.json()) as { error: string }).error).toMatch(/not removed/i)
      expect(tables.players.map((p) => p.id)).toContain(OTHER_PID)
    } finally {
      log.mockRestore()
    }
  })

  it('trivia: a host kick whose reply was lost in an OPEN room keeps the removal error and its retry advice', async () => {
    setup('trivia', { host_token: HOST_TOKEN })
    removalRejected = 'present'
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await removeWithHostToken(OTHER_PID)
      expect(res.status).toBe(500)
      expect(((await res.json()) as { error: string }).error).not.toMatch(/not removed/i)
    } finally {
      log.mockRestore()
    }
  })

  it("codewords: a host kick whose removal reply was lost and whose target seat cannot be read names the TARGET, not the host's own seat", async () => {
    setup('codewords', { host_token: HOST_TOKEN })
    removalRejected = 'unreadable'
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await removeWithHostToken(OTHER_PID)
      expect(res.status).toBe(500)
      const { error } = (await res.json()) as { error: string }
      expect(error).toMatch(/could not confirm whether that player was removed/i)
      expect(error).toMatch(/reload/i)
      expect(error).not.toMatch(/your seat/i)
    } finally {
      log.mockRestore()
    }
  })

  it.each(['codewords', 'trivia'])(
    '%s: a player leaving their own seat that loses to a finish is still a retained 200',
    async (type) => {
      setup(type, { host_token: HOST_TOKEN })
      beforeSeatDelete = () => Object.assign(tables.games[0], { status: 'finished', result_reason: 'admin_ended' })
      const res = await DELETE(
        new NextRequest('https://x.test/api/players', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ gameCode: 'abcd', playerId: OTHER_PID, resumeToken: 'ZZZZ9999' }),
        })
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ success: true, retained: true })
      expect(tables.players.map((p) => p.id)).toContain(OTHER_PID)
    }
  )

  // The delete trigger elects a replacement when the pending nominee of a HOSTLESS room is removed (the fake models it).
  it('codewords: removing the nominee of a hostless room nominates the next eligible player and leaves the room open', async () => {
    setup('codewords', { host_token: HOST_TOKEN, host_player_id: null, pending_host_player_id: OTHER_PID })
    tables.players = [player(OTHER_PID, 'Other', 2), player(THIRD_PID, 'Third', 3)]
    const res = await removeWithHostToken(OTHER_PID)
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).toEqual([THIRD_PID])
    expect(tables.games[0].pending_host_player_id).toBe(THIRD_PID)
    expect(tables.games[0].status).toBe('active')
  })

  it('codewords: removing the last nominee of a hostless room clears the nomination and leaves the game active', async () => {
    setup('codewords', { host_token: HOST_TOKEN, host_player_id: null, pending_host_player_id: OTHER_PID })
    tables.players = [player(OTHER_PID, 'Other', 2)]
    const res = await removeWithHostToken(OTHER_PID)
    expect(res.status).toBe(200)
    expect(tables.players).toHaveLength(0)
    expect(tables.games[0].pending_host_player_id).toBeNull()
    expect(tables.games[0].status).toBe('active')
  })

  it.each(['codewords', 'trivia'])('%s: the host token still removes any OTHER player', async (type) => {
    setup(type, { host_token: HOST_TOKEN })
    const res = await removeWithHostToken(OTHER_PID)
    expect(res.status).toBe(200)
    expect(tables.players.map((p) => p.id)).not.toContain(OTHER_PID)
  })
})
