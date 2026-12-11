import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * The host's "end game" on a Word Rush game must take the same durable post-finish bookkeeping lease as
 * every other finish path: Play Again deletes the rows the bookkeeping reads, so a host finish that ran
 * it untracked would let a replay delete them mid-read.
 */
// `after` only QUEUES the callback (as the framework does: it runs once the response is out); a test runs it with `flush`
const deferred: (() => Promise<unknown>)[] = []
const flush = () => Promise.all(deferred.map((fn) => fn()))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<unknown>) => {
    deferred.push(fn)
  },
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/trophies/outcome', () => ({
  resolveWinners: async () => winnerReads[Math.min(winnerCalls++, winnerReads.length - 1)],
}))

let game: Record<string, unknown> = gameRow({ status: 'active', game_type: 'word_rush' })
// the games row as read AFTER a lost compare-and-set (the second games select of one request)
let reread: Record<string, unknown> | null = null
let gameSelects = 0
const resultReasonUpdates: unknown[] = []
const resultReasonFilters: Record<string, unknown>[] = []
const snapshotInserts: unknown[] = []
// session_numbers that already have a game_snapshots row; the select answers only for the round it filters on (a select
// with no session_number filter matches any of them, as the database would)
let existingRounds: number[] = []
// the session_started_at the existing marked rows were written for (a select filtering on another start does not match them)
let existingStartedAt: string | undefined
// legacy ordinal rows (written before snapshots carried the round marker `snapshot_data.unoRound`): they hold a session_number only
let legacyRounds: number[] = []
// the generation (session_started_at / sessions_played) as read AFTER the winner read; null answers the request's own round
let afterWinnerRead: Record<string, unknown> | null = null
// how many of the generation lookups fail before they answer, and the status lookup of the push check
let generationFailures = 0
let statusFails = false
let votes: unknown[] = [{ id: 'v1' }]
// winner ids as resolved per call (the last entry repeats), and the players table name rows
let winnerReads: (string[] | null)[] = [null]
let winnerCalls = 0
let roomStatusAtPush = 'finished'
const notifyGameEvent = vi.fn(async () => {})
const supabase = makeSupabaseStub({
  games: ({ op, payload, selects, filters }) => {
    if (op === 'update') {
      resultReasonUpdates.push(payload)
      resultReasonFilters.push({ ...filters })
      return { data: null, error: null }
    }
    // the generation check that follows a UNO winner read is its own select (it must not consume the lost-CAS reread)
    // the push's staleness re-check (run when the notification runs, after the response)
    if (selects[0] === 'status')
      return statusFails
        ? { data: null, error: { message: 'status boom' } }
        : { data: { status: roomStatusAtPush }, error: null }
    if (selects[0] === 'session_started_at, sessions_played') {
      if (generationFailures > 0) {
        generationFailures -= 1
        return { data: null, error: { message: 'generation boom' } }
      }
      return { data: afterWinnerRead ?? game, error: null }
    }
    gameSelects += 1
    return { data: gameSelects > 1 && reread ? reread : game, error: null }
  },
  rounds: () => ({ data: null, error: null }),
  votes: () => ({ data: votes, error: null }),
  players: () => ({ data: [{ id: 'p1', name: 'Ada' }], error: null }),
  game_snapshots: ({ op, payload, filters }) => {
    if (op === 'insert') snapshotInserts.push(payload)
    const marker = filters['snapshot_data->>unoRound']
    const hit =
      op === 'select' &&
      (existingRounds.some(
        (r) =>
          (filters.session_number === undefined || filters.session_number === r) &&
          (marker === undefined || marker === String(r)) &&
          (filters['snapshot_data->>unoStartedAt'] === undefined ||
            filters['snapshot_data->>unoStartedAt'] === existingStartedAt)
      ) ||
        legacyRounds.some(
          (r) => (filters.session_number === undefined || filters.session_number === r) && marker === undefined
        ))
    return { data: hit ? [{ id: 's1' }] : null, error: null }
  },
})
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({
  notifyGameEvent: (...a: unknown[]) => (notifyGameEvent as (...x: unknown[]) => unknown)(...a),
}))
vi.mock('@/lib/word-rush-server', () => ({ finishWordRushGameEarly: async () => ({}) }))

const markGameFinished = vi.fn()
vi.mock('@/lib/game-finish', () => ({ markGameFinished: (...a: unknown[]) => markGameFinished(...a) }))

type Post = typeof import('./route').POST
let POST: Post
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  game = gameRow({ status: 'active', game_type: 'word_rush' })
  reread = null
  gameSelects = 0
  deferred.length = 0
  resultReasonUpdates.length = 0
  resultReasonFilters.length = 0
  snapshotInserts.length = 0
  existingRounds = []
  existingStartedAt = undefined
  legacyRounds = []
  afterWinnerRead = null
  generationFailures = 0
  statusFails = false
  votes = [{ id: 'v1' }]
  winnerReads = [null]
  winnerCalls = 0
  roomStatusAtPush = 'finished'
  notifyGameEvent.mockClear()
  markGameFinished.mockReset()
  markGameFinished.mockResolvedValue({ error: null, won: true })
})

const post = () => POST(jsonRequest(`/api/games/${GAME_CODE}/finish-game`, { hostToken: HOST_TOKEN }), codeParams())

describe('POST /api/games/[code]/finish-game — Word Rush bookkeeping', () => {
  it('finishes a Word Rush game with the durable bookkeeping tracked', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(markGameFinished.mock.calls[0][3]).toEqual({ trackBookkeeping: true })
  })

  it('sends "Game over" while the room is still finished', async () => {
    const res = await post()
    await flush()
    expect(res.status).toBe(200)
    expect(notifyGameEvent).toHaveBeenCalledTimes(1)
  })

  it('keeps the 200 but drops "Game over" when a rematch already left the finished state', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    // the push is only queued so far: the rematch starts AFTER the route scheduled it and before it runs
    expect(deferred).toHaveLength(1)
    expect(notifyGameEvent).not.toHaveBeenCalled()
    roomStatusAtPush = 'active'
    await flush()
    expect(notifyGameEvent).not.toHaveBeenCalled()
  })

  it('does not track the bookkeeping of any other game type', async () => {
    game = gameRow({ status: 'active', game_type: 'trivia' })
    await post()
    expect(markGameFinished.mock.calls[0][3]).toEqual({ trackBookkeeping: false })
  })

  it('does not stamp host_ended over a game another request already finished (lost flip)', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: false })
    const res = await post()
    expect(res.status).toBe(200)
    expect(resultReasonUpdates).toEqual([])
  })

  it("stamps host_ended when the host's own finish won and there was no winner", async () => {
    await post()
    expect(resultReasonUpdates).toEqual([{ result_reason: 'host_ended' }])
  })

  it('a UNO host finish is a compare-and-set on the active round (never replaces a published finish)', async () => {
    game = gameRow({ status: 'active', game_type: 'uno', session_started_at: '2026-06-01T12:00:00.000Z' })
    await post()
    // bound to the round it read: Play Again + Start give round B a new session_started_at, so a stale finish misses B
    expect(markGameFinished.mock.calls[0][3]).toEqual({
      trackBookkeeping: false,
      onlyIfActive: true,
      onlySessionStartedAt: '2026-06-01T12:00:00.000Z',
    })
  })

  it('binds host_ended on a UNO round to the generation and start instant of the claim it won', async () => {
    game = gameRow({
      status: 'active',
      game_type: 'uno',
      session_started_at: '2026-06-01T12:00:00.000Z',
      sessions_played: 2,
    })
    expect((await post()).status).toBe(200)
    // without these a request that stalled across Play Again + Start would stamp round B
    expect(resultReasonUpdates).toEqual([{ result_reason: 'host_ended' }])
    expect(resultReasonFilters[0]).toMatchObject({
      sessions_played: 2,
      session_started_at: '2026-06-01T12:00:00.000Z',
    })
  })

  it('logs a failed "Game over" status check and still drops the push', async () => {
    statusFails = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await post()).status).toBe(200)
      await flush()
      expect(notifyGameEvent).not.toHaveBeenCalled()
      expect(errors.mock.calls.some((c) => String(c[0]).includes('status check failed'))).toBe(true)
    } finally {
      errors.mockRestore()
    }
  })

  describe('an unverifiable UNO winner (the generation lookup fails)', () => {
    const round = { session_started_at: '2026-06-01T12:00:00.000Z', sessions_played: 2 }
    beforeEach(() => {
      game = gameRow({ status: 'active', game_type: 'uno', ...round })
      votes = []
      winnerReads = [['p1']]
      vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => vi.restoreAllMocks())

    it('is read again once the claim is won, and the saved snapshot keeps the winner (no host_ended)', async () => {
      generationFailures = 1
      expect((await post()).status).toBe(200)
      expect(resultReasonUpdates).toEqual([])
      expect((snapshotInserts[0] as { snapshot_data: { winnerNames: string[] } }).snapshot_data.winnerNames).toEqual([
        'Ada',
      ])
    })

    it('never stamps host_ended while it stays unverified', async () => {
      generationFailures = 5
      expect((await post()).status).toBe(200)
      expect(resultReasonUpdates).toEqual([])
    })
  })

  it('a UNO lobby keeps the plain host finish', async () => {
    game = gameRow({ status: 'waiting', game_type: 'uno' })
    await post()
    expect(markGameFinished.mock.calls[0][3]).toEqual({ trackBookkeeping: false })
  })
})

describe('POST /api/games/[code]/finish-game — a lost UNO compare-and-set is not a game end', () => {
  const round = { session_started_at: '2026-06-01T12:00:00.000Z', sessions_played: 2 }
  beforeEach(() => {
    markGameFinished.mockResolvedValue({ error: null, won: false })
  })
  const settle = () => flush()

  it('answers "already ended" for the same finished round, with no notification and no host_ended stamp', async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'finished', ...round }
    const res = await post()
    await settle()
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Game already ended' })
    expect(deferred).toHaveLength(0)
    expect(resultReasonUpdates).toEqual([])
  })

  it('is a conflict when Play Again reopened the room, and when a different round finished', async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'waiting', ...round }
    expect((await post()).status).toBe(409)
    gameSelects = 0
    reread = { status: 'finished', ...round, sessions_played: 3 }
    expect((await post()).status).toBe(409)
    await settle()
    expect(deferred).toHaveLength(0)
  })

  it('a lost claim on the same finished round still saves the round snapshot, keyed by the claimed round, once', async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'finished', ...round }
    const res = await post()
    expect(res.status).toBe(400)
    expect(snapshotInserts).toHaveLength(1)
    expect((snapshotInserts[0] as { session_number: number }).session_number).toBe(2)
    // idempotent: a row already present for THIS round is not duplicated
    gameSelects = 0
    existingRounds = [2]
    existingStartedAt = round.session_started_at
    await post()
    expect(snapshotInserts).toHaveLength(1)
  })

  it("a later round that reuses the same sessions_played (new session_started_at) is not suppressed by the earlier round's row", async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'finished', ...round }
    existingRounds = [2]
    existingStartedAt = '2026-05-31T09:00:00.000Z' // round B's marked row, same counter, other start
    await post()
    expect(snapshotInserts).toHaveLength(1)
    expect((snapshotInserts[0] as { snapshot_data: { unoStartedAt: string } }).snapshot_data.unoStartedAt).toBe(
      round.session_started_at
    )
  })

  it('a legacy ordinal row with the same number is not proof this round was saved: the round snapshot is still written', async () => {
    // before this change a snapshot was keyed `lastSession + 1`, so round 2's number can belong to an earlier round's row
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'finished', ...round }
    legacyRounds = [2]
    await post()
    expect(snapshotInserts).toHaveLength(1)
    const saved = snapshotInserts[0] as { session_number: number; snapshot_data: { unoRound: number } }
    expect(saved.session_number).toBe(2)
    // generation-keyed rows carry the marker that makes them recognisable
    expect(saved.snapshot_data.unoRound).toBe(2)
  })

  it("does not save another round's winner under this round's key (the generation moved during the winner read)", async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'waiting', ...round, sessions_played: 3 }
    afterWinnerRead = { ...round, sessions_played: 3 }
    votes = []
    winnerReads = [['p1']]
    expect((await post()).status).toBe(409)
    expect(snapshotInserts).toEqual([])
    // the recovery read is bound the same way
    gameSelects = 0
    reread = { status: 'finished', ...round }
    winnerReads = [null, ['p1']]
    winnerCalls = 0
    expect((await post()).status).toBe(400)
    expect(snapshotInserts).toEqual([])
  })

  it("an earlier round's snapshot does not stop this round's snapshot from saving", async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'finished', ...round }
    existingRounds = [1]
    await post()
    expect(snapshotInserts).toHaveLength(1)
    expect((snapshotInserts[0] as { session_number: number }).session_number).toBe(2)
  })

  it('recovery saves the winner published after the first read (no votes, so the winner is the only content)', async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'finished', ...round }
    votes = []
    winnerReads = [null, ['p1']]
    const res = await post()
    expect(res.status).toBe(400)
    expect(snapshotInserts).toHaveLength(1)
    expect((snapshotInserts[0] as { snapshot_data: { winnerNames: string[] } }).snapshot_data.winnerNames).toEqual([
      'Ada',
    ])
  })

  it("keeps round A's resolved winner when Play Again wins the reread, and still answers 409", async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'waiting', ...round, sessions_played: 3 }
    votes = []
    winnerReads = [['p1']]
    const res = await post()
    expect(res.status).toBe(409)
    expect(snapshotInserts).toHaveLength(1)
    const saved = snapshotInserts[0] as { session_number: number; snapshot_data: { winnerNames: string[] } }
    expect(saved.session_number).toBe(2)
    expect(saved.snapshot_data.winnerNames).toEqual(['Ada'])
    expect(resultReasonUpdates).toEqual([])
  })

  it('writes no history snapshot for a conflict (room moved on)', async () => {
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    reread = { status: 'waiting', ...round }
    await post()
    expect(snapshotInserts).toEqual([])
  })

  it('writes the history snapshot once for the request that wins the claim, and for a non-UNO finish', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: true })
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    await post()
    expect(snapshotInserts).toHaveLength(1)
    expect((snapshotInserts[0] as { session_number: number }).session_number).toBe(2)
    game = gameRow({ status: 'active', game_type: 'trivia' })
    await post()
    expect(snapshotInserts).toHaveLength(2)
  })

  it('a won UNO finish still succeeds and notifies', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: true })
    game = gameRow({ status: 'active', game_type: 'uno', ...round })
    expect((await post()).status).toBe(200)
    await settle()
    expect(deferred).toHaveLength(1)
  })
})
