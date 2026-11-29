import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GAME_CODE,
  HOST_TOKEN,
  codeParams,
  gameRow,
  jsonRequest,
  makeSupabaseStub,
  type ResolverContext,
} from '@/test-support/host-auth'

/**
 * Play Again destroys round data game-wide (votes, rounds, UNO hands, ...). A DELAYED duplicate (a double tap, a retry) that
 * read round N must not do ANY of it once round N+1 exists: the request first CLAIMS the round it read (one guarded update of
 * `sessions_played`), before the first destructive write, and answers 409 having touched nothing when it loses. A request
 * that fails after the claim puts the round identity back. A UNO / Scrabble round whose bookkeeping is still owed is not reset.
 */

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<unknown>) => {
    void fn()
  },
}))
vi.mock('server-only', () => ({}))

const clearUnoSessionData = vi.fn()
vi.mock('@/lib/uno', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/uno')>()),
  clearUnoSessionData: (...args: unknown[]) => clearUnoSessionData(...args),
}))
const recoverOwedBookkeeping = vi.fn()
vi.mock('@/lib/finish-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/finish-session')>()),
  recoverOwedBookkeeping: (...args: unknown[]) => recoverOwedBookkeeping(...args),
}))

let game: Record<string, unknown>
let stored: { sessions_played: number; finish_bookkeeping: unknown; status: string; session_started_at: string | null }
/** every write, in order: `games:<json payload>@<sessions_played filter>` or `<table>:delete` */
const log: string[] = []
let failRoundsDelete = false
/** how many restoration updates (the update that puts sessions_played back) still fail */
let failRestore = 0
/** which read of the bookkeeping marker fails (1 = the first, 2 = the second) */
let failBookkeepingRead: number | null = null
let bookkeepingReads = 0

const stub = makeSupabaseStub({
  games: (ctx: ResolverContext) => {
    if (ctx.op === 'update') {
      const wants = ctx.filters['sessions_played']
      const payload = ctx.payload as Record<string, unknown>
      log.push(`games:update ${JSON.stringify(Object.keys(payload).sort())}@${String(wants)}`)
      // the claim / reset must name the WHOLE state read: the round counter AND the status / start time a start changes
      // the restoration (it writes the OLD counter back): fail on demand
      if (
        typeof payload.sessions_played === 'number' &&
        payload.sessions_played < (wants as number) &&
        failRestore > 0
      ) {
        failRestore -= 1
        return { data: null, error: { message: 'blip' } }
      }
      if (wants !== stored.sessions_played) return { data: null, error: null }
      if ('status' in ctx.filters && ctx.filters['status'] !== stored.status) return { data: null, error: null }
      if ('session_started_at' in ctx.filters && ctx.filters['session_started_at'] !== stored.session_started_at)
        return { data: null, error: null }
      if (typeof payload.sessions_played === 'number') stored.sessions_played = payload.sessions_played
      return { data: { ...game, ...payload }, error: null }
    }
    if (ctx.selects.includes('finish_bookkeeping')) {
      bookkeepingReads += 1
      if (failBookkeepingRead === bookkeepingReads) return { data: null, error: { message: 'boom' } }
      return { data: { finish_bookkeeping: stored.finish_bookkeeping }, error: null }
    }
    return { data: game, error: null }
  },
  votes: (ctx) => (log.push(`votes:${ctx.op}`), { data: null, error: null }),
  rounds: (ctx) => {
    if (ctx.op === 'delete') {
      log.push('rounds:delete')
      return { data: null, error: failRoundsDelete ? { message: 'boom' } : null }
    }
    return { data: [], error: null }
  },
})
let resetStatus = 'reset'
const resetArgs: Record<string, unknown>[] = []
const supabase = {
  ...stub,
  // the atomic spectator reset (reset_lobby_spectators) is a database function: its answer is scripted here
  rpc: async (_name: string, args: Record<string, unknown>) => {
    resetArgs.push(args)
    log.push('rpc:reset_lobby_spectators')
    return { data: { status: resetStatus }, error: null }
  },
}
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))

type Post = typeof import('./route').POST
let POST: Post
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  game = gameRow({ status: 'finished', game_type: 'uno', sessions_played: 1 })
  stored = { sessions_played: 1, finish_bookkeeping: null, status: 'finished', session_started_at: null }
  log.length = 0
  failRoundsDelete = false
  failRestore = 0
  resetStatus = 'reset'
  resetArgs.length = 0
  bookkeepingReads = 0
  clearUnoSessionData.mockReset().mockResolvedValue({ error: null })
  recoverOwedBookkeeping.mockReset().mockResolvedValue({ state: 'held' })
  failBookkeepingRead = null
})

const post = () => POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())

describe('POST /api/games/[code]/play-again — claiming the round before destroying anything', () => {
  it('claims sessions_played FIRST, then clears, then resets on the claimed value', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    const claimAt = log.findIndex((l) => l.startsWith('games:update ["sessions_played"]@1'))
    const deleteAt = log.findIndex((l) => l === 'votes:delete')
    const resetAt = log.findIndex((l) => l.includes('"status"') && l.endsWith('@2'))
    expect(claimAt).toBeGreaterThanOrEqual(0)
    expect(deleteAt).toBeGreaterThan(claimAt)
    expect(resetAt).toBeGreaterThan(deleteAt)
    expect(clearUnoSessionData).toHaveBeenCalledTimes(1)
  })

  it('a duplicate whose round has moved on is a 409 and runs NO destructive write, UNO clear included', async () => {
    stored.sessions_played = 2
    const res = await post()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'The game changed — please try again.' })
    expect(log.filter((l) => !l.startsWith('games:update'))).toEqual([])
    expect(clearUnoSessionData).not.toHaveBeenCalled()
  })

  it('a request that fails after the claim puts the round identity back', async () => {
    failRoundsDelete = true
    const res = await post()
    expect(res.status).toBe(500)
    expect(stored.sessions_played).toBe(1)
    expect(log).toContain('games:update ["sessions_played"]@2')
  })

  it('binds the spectator reset to the claimed round (counter and status) for UNO / Scrabble', async () => {
    expect((await post()).status).toBe(200)
    expect(resetArgs[0]).toMatchObject({ p_claimed_sessions_played: 2, p_claimed_status: 'finished' })
  })

  it('hands the clearer the exact round it claimed; a clearer that finds the round moved on is a 409 and the claim is put back', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(clearUnoSessionData).toHaveBeenCalledWith(expect.anything(), GAME_CODE.toUpperCase(), {
      sessionsPlayed: 2,
      status: 'finished',
    })
    clearUnoSessionData.mockResolvedValue({ error: null, conflict: true })
    stored.sessions_played = 1
    const overtaken = await post()
    expect(overtaken.status).toBe(409)
    expect(stored.sessions_played).toBe(1)
  })

  it('the claim is restored only while the status the claim read is unchanged (a start that activated the game keeps its counter)', async () => {
    clearUnoSessionData.mockImplementation(async () => {
      stored.status = 'active' // a start won the race after the claim
      return { error: 'boom' }
    })
    const res = await post()
    expect(res.status).toBe(500)
    expect(stored.sessions_played).toBe(2)
  })

  it('a failing counter restoration is retried with the same guards and never hides the original error', async () => {
    failRoundsDelete = true
    failRestore = 1 // the first restoration attempt fails, the retry lands
    const res = await post()
    expect(res.status).toBe(500)
    expect(stored.sessions_played).toBe(1)
    expect(log.filter((l) => l === 'games:update ["sessions_played"]@2')).toHaveLength(2)
    // a persistent failure is logged, the request still answers its own error
    failRestore = 99
    stored.sessions_played = 1
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await post()).status).toBe(500)
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('could not restore sessions_played'), expect.anything())
    logged.mockRestore()
    failRestore = 0
  })

  it('UNO bookkeeping that is still owed leaves the round intact and answers retryably', async () => {
    stored.finish_bookkeeping = { finished_at: 'x', attempts: 0 }
    const res = await post()
    expect(res.status).toBe(409)
    expect(recoverOwedBookkeeping).toHaveBeenCalledTimes(1)
    expect(log).toEqual([])
    expect(clearUnoSessionData).not.toHaveBeenCalled()
    expect(stored.sessions_played).toBe(1)
  })

  it('owed bookkeeping that the recovery completes lets the same request proceed', async () => {
    stored.finish_bookkeeping = { finished_at: 'x', attempts: 0 }
    recoverOwedBookkeeping.mockImplementation(async () => {
      stored.finish_bookkeeping = null
      return { state: 'done' }
    })
    const res = await post()
    expect(res.status).toBe(200)
    expect(clearUnoSessionData).toHaveBeenCalledTimes(1)
  })

  it('a database failure while recovering the owed bookkeeping is a 500, not a retry prompt; nothing is touched', async () => {
    stored.finish_bookkeeping = { finished_at: 'x', attempts: 0 }
    recoverOwedBookkeeping.mockResolvedValue({ state: 'error', error: 'boom' })
    const res = await post()
    expect(res.status).toBe(500)
    expect(log).toEqual([])
    expect(clearUnoSessionData).not.toHaveBeenCalled()
  })

  it('a failed re-read of the marker after the recovery is a 500; a successful read of a marker that is still owed stays a 409', async () => {
    stored.finish_bookkeeping = { finished_at: 'x', attempts: 0 }
    failBookkeepingRead = 2
    expect((await post()).status).toBe(500)
    expect(log).toEqual([])
    bookkeepingReads = 0
    failBookkeepingRead = null
    expect((await post()).status).toBe(409)
  })

  it('a start that activated the game after this request read it (the counter did not move) loses the claim: nothing is cleared', async () => {
    // the request read `waiting`; start_uno_game then activated the round WITHOUT touching sessions_played
    game = gameRow({ status: 'waiting', game_type: 'uno', sessions_played: 1, session_started_at: null })
    stored.status = 'active'
    stored.session_started_at = '2026-01-01T00:00:00.000Z'
    const res = await post()
    expect(res.status).toBe(409)
    expect(log.filter((l) => !l.startsWith('games:update'))).toEqual([])
    expect(clearUnoSessionData).not.toHaveBeenCalled()
  })

  it('a UNO lobby (waiting) has no round data to clear: the per-game clearer does not run, the reset still happens', async () => {
    game = gameRow({ status: 'waiting', game_type: 'uno', sessions_played: 1, session_started_at: null })
    stored.status = 'waiting'
    const res = await post()
    expect(res.status).toBe(200)
    expect(clearUnoSessionData).not.toHaveBeenCalled()
  })

  it('a start that wins the race against the spectator reset (conflict from the atomic reset) is a 409', async () => {
    resetStatus = 'conflict'
    const res = await post()
    expect(res.status).toBe(409)
    // the claim is put back; the round was not reset
    expect(stored.sessions_played).toBe(1)
  })
})
