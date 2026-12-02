import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * A UNO / Scrabble round whose post-finish bookkeeping is still owed (`games.finish_bookkeeping`: room points, the trophy snapshot
 * and a finishing leaver's seat, which is deleted together with the marker) is neither reset nor reopened by Play Again: the
 * bookkeeping reads the round's rows. The owed bookkeeping is run first; while it is still owed the request answers a retryable
 * 409 having deleted and reopened nothing.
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

let game: Record<string, unknown>
let marker: unknown
let failMarkerRead: number | null = null
/** a finish (marker owed, status moved) lands between the guard and the reopen write */
let finishAfterGuard = false
const updateConditions: string[] = []
let markerReads = 0
/** every write, in order */
const log: string[] = []

const stub = makeSupabaseStub({
  games: (ctx) => {
    if (ctx.op === 'update') {
      log.push(`games:update ${JSON.stringify(Object.keys(ctx.payload as object).sort())}`)
      // the database applies the write's conditions at COMMIT time: a finish that landed after the guard (the marker is owed and the
      // status moved) matches no row of a conditional write, and an unconditional write would overwrite it
      const conditions = ctx.filterCalls.map((c) => `${c.method}:${String(c.args[0])}`)
      updateConditions.push(...conditions)
      if (finishAfterGuard && conditions.includes('is:finish_bookkeeping')) return { data: null, error: null }
      return { data: { ...game, ...(ctx.payload as object) }, error: null }
    }
    if (ctx.selects.includes('finish_bookkeeping')) {
      markerReads += 1
      if (failMarkerRead === markerReads) return { data: null, error: { message: 'boom' } }
      return { data: { finish_bookkeeping: marker }, error: null }
    }
    return { data: game, error: null }
  },
  votes: (ctx) => (log.push(`votes:${ctx.op}`), { data: null, error: null }),
  confessions: (ctx) => (log.push(`confessions:${ctx.op}`), { data: null, error: null }),
  rounds: (ctx) => {
    if (ctx.op === 'delete') log.push('rounds:delete')
    return { data: ctx.op === 'delete' ? null : [], error: null }
  },
})
/** the recovery's claim, scripted: `held` = a live runner owns the lease, `settled` = the claim finds nothing owed (and clears the marker), `error` = a database failure */
let claim: 'held' | 'settled' | 'error' = 'held'
const claims: string[] = []
const supabase = {
  ...stub,
  rpc: async (name: string) => {
    if (name === 'claim_finish_bookkeeping') {
      claims.push(name)
      if (claim === 'error') return { data: null, error: { message: 'boom' } }
      if (claim === 'settled') {
        marker = null
        return { data: { status: 'none' }, error: null }
      }
      return { data: { status: 'held' }, error: null }
    }
    return { data: { status: 'reset' }, error: null }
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
  marker = null
  failMarkerRead = null
  finishAfterGuard = false
  updateConditions.length = 0
  markerReads = 0
  log.length = 0
  clearUnoSessionData.mockReset().mockResolvedValue({ error: null })
  claim = 'held'
  claims.length = 0
})

const post = () => POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())

describe.each(['uno', 'scrabble'])('POST /api/games/[code]/play-again — %s round with owed bookkeeping', (gameType) => {
  beforeEach(() => {
    game = gameRow({ status: 'finished', game_type: gameType, sessions_played: 1 })
  })

  it('is refused retryably (409) and reaches no destructive write while the bookkeeping is still owed', async () => {
    marker = { finished_at: 'x', attempts: 0, leaver: 'p1' }
    const res = await post()
    expect(res.status).toBe(409)
    expect(claims).toHaveLength(1)
    expect(log).toEqual([])
    expect(clearUnoSessionData).not.toHaveBeenCalled()
  })

  it('proceeds (200) once the recovery settled the bookkeeping, and only then resets the lobby', async () => {
    marker = { finished_at: 'x', attempts: 0, leaver: 'p1' }
    claim = 'settled'
    const res = await post()
    expect(res.status).toBe(200)
    expect(claims).toHaveLength(1)
    expect(log).toContain('votes:delete')
    expect(log.some((l) => l.startsWith('games:update') && l.includes('"status"'))).toBe(true)
  })

  it('the reopen write is conditional at commit time: a finish that landed after the guard is a retryable 409, not overwritten', async () => {
    finishAfterGuard = true
    const res = await post()
    expect(res.status).toBe(409)
    // the write named the status the guard checked and an absent marker, and the lobby was not reported as reopened
    expect(updateConditions).toContain('eq:status')
    expect(updateConditions).toContain('is:finish_bookkeeping')
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('still being finalised') })
  })

  it('a round that owes nothing never runs the recovery', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(claims).toHaveLength(0)
  })

  it('a database failure of the recovery is a 500 (not a retry prompt) and nothing is touched', async () => {
    marker = { finished_at: 'x', attempts: 0 }
    claim = 'error'
    const res = await post()
    expect(res.status).toBe(500)
    expect(log).toEqual([])
  })

  it('a failed marker read is a 500, and a re-read that still shows the marker stays a 409', async () => {
    marker = { finished_at: 'x', attempts: 0 }
    failMarkerRead = 2
    expect((await post()).status).toBe(500)
    expect(log).toEqual([])
    markerReads = 0
    failMarkerRead = null
    expect((await post()).status).toBe(409)
  })
})

describe('POST /api/games/[code]/play-again — games without a finish marker of their own', () => {
  it('a game type outside UNO / Scrabble is not asked about the marker, and its reopen write stays unconditional', async () => {
    game = gameRow({ status: 'finished', game_type: 'trivia', sessions_played: 1 })
    marker = { finished_at: 'x', attempts: 0 }
    await post()
    expect(markerReads).toBe(0)
    expect(updateConditions).not.toContain('is:finish_bookkeeping')
  })
})
