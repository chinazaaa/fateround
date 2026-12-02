import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * A UNO / Scrabble round whose post-finish bookkeeping is still owed (`games.finish_bookkeeping`: room points, the trophy snapshot
 * and a finishing leaver's seat, which is deleted together with the marker) is neither reset nor reopened by Play Again: the
 * bookkeeping reads the round's rows. The owed bookkeeping is run first (a courtesy, so a request that merely came first is not
 * refused for good); the DECISION is the request's CLAIM of the round: one guarded update that matches no row while the marker is
 * owed, taken BEFORE the first destructive write for every game type. A finish that lands between the courtesy read and the claim
 * therefore answers a retryable 409 having deleted and reopened nothing.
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
/** a finish (marker owed) lands between the courtesy read and the claim */
let finishBeforeClaim = false
/** the claim loses to another request (the round moved on) */
let conflictClaim = false
const updateConditions: string[] = []
let markerReads = 0
/** every write, in order */
const log: string[] = []

const stub = makeSupabaseStub({
  games: (ctx) => {
    if (ctx.op === 'update') {
      log.push(`games:update ${JSON.stringify(Object.keys(ctx.payload as object).sort())}`)
      // the database applies the write's conditions at COMMIT time: a finish that landed after the courtesy read (the marker is now
      // owed) matches no row of a claim that names an absent marker, and an unguarded claim would destroy the round
      const conditions = ctx.filterCalls.map((c) => `${c.method}:${String(c.args[0])}`)
      updateConditions.push(...conditions)
      if (finishBeforeClaim && !marker) marker = { finished_at: 'x', attempts: 0 }
      if (conditions.includes('is:finish_bookkeeping') && marker) return { data: null, error: null }
      if (conflictClaim && 'sessions_played' in (ctx.payload as object) && !('status' in (ctx.payload as object)))
        return { data: null, error: null }
      return { data: { ...game, ...(ctx.payload as object) }, error: null }
    }
    if (ctx.selects.some((c) => c?.includes('finish_bookkeeping'))) {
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
/** every other database function the request called (the spectator reset) */
const rpcNames: string[] = []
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
    if (name === 'play_again_clear_round') {
      // the guarded wipe (one database transaction): its writes are logged as the deletes it performs
      log.push('votes:delete', 'confessions:delete', 'rounds:delete')
      return { data: { status: 'cleared' }, error: null }
    }
    rpcNames.push(name)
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
  finishBeforeClaim = false
  conflictClaim = false
  updateConditions.length = 0
  markerReads = 0
  log.length = 0
  clearUnoSessionData.mockReset().mockResolvedValue({ error: null })
  claim = 'held'
  claims.length = 0
  rpcNames.length = 0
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

  it('the CLAIM refuses a marker that became owed after the courtesy read: a retryable 409 with nothing destroyed or reopened', async () => {
    finishBeforeClaim = true
    const res = await post()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('still being finalised') })
    // the claim named an absent marker (decided at commit time), and it is the ONLY write the request attempted
    expect(updateConditions).toContain('is:finish_bookkeeping')
    expect(log).toEqual(['games:update ["play_again_claimed_at","sessions_played"]'])
    expect(clearUnoSessionData).not.toHaveBeenCalled()
    expect(rpcNames).toEqual([])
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

describe('POST /api/games/[code]/play-again — every game type is refused while a marker is owed', () => {
  it.each(['trivia', 'word_rush', 'monopoly'])(
    '%s: the claim names an absent marker and a finish that landed first is a 409',
    async (gameType) => {
      game = gameRow({ status: 'finished', game_type: gameType, sessions_played: 1 })
      finishBeforeClaim = true
      const res = await post()
      expect(res.status).toBe(409)
      expect(updateConditions).toContain('is:finish_bookkeeping')
      expect(log).toEqual(['games:update ["play_again_claimed_at","sessions_played"]'])
    }
  )
})

describe.each(['uno', 'scrabble', 'trivia', 'monopoly', 'bingo', 'word_rush'])(
  'POST /api/games/[code]/play-again — %s: the claim precedes every destructive write',
  (gameType) => {
    it('the claim of the round is the FIRST write; no delete, clear or reset comes before it', async () => {
      game = gameRow({ status: 'finished', game_type: gameType, sessions_played: 1 })
      await post()
      expect(log[0]).toBe('games:update ["play_again_claimed_at","sessions_played"]')
      const firstDestructive = log.findIndex((l) => !l.startsWith('games:update'))
      // everything that is not a games update (a delete, the spectator reset) comes after the claim at index 0
      expect(firstDestructive === -1 || firstDestructive > 0).toBe(true)
    })

    it('a lost claim leaves every table untouched and the lobby unreset', async () => {
      game = gameRow({ status: 'finished', game_type: gameType, sessions_played: 1 })
      finishBeforeClaim = gameType === 'uno' || gameType === 'scrabble' || gameType === 'word_rush'
      conflictClaim = !finishBeforeClaim
      const res = await post()
      expect(res.status).toBe(409)
      expect(log.filter((l) => !l.startsWith('games:update'))).toEqual([])
      expect(rpcNames).toEqual([])
      expect(clearUnoSessionData).not.toHaveBeenCalled()
    })
  }
)
