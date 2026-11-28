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
 * A DELAYED Play Again (a duplicate tap, a retry) read the finished round A. By the time it writes, an earlier one has
 * reopened the lobby and the rematch was started (round B, `sessions_played` advanced). Its reset must not put round B
 * back into `waiting`: the games update is claimed on the round identity it read.
 */

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<unknown>) => {
    void fn()
  },
}))
vi.mock('server-only', () => ({}))

let game: Record<string, unknown>
/** What the claimed UPDATE finds: the row when the identity still matches, nothing when a rematch moved it on. */
let storedSessionsPlayed = 1
const updates: { payload: unknown; filters: Record<string, unknown> }[] = []

const supabase = makeSupabaseStub({
  games: (ctx: ResolverContext) => {
    if (ctx.op === 'update') {
      updates.push({ payload: ctx.payload, filters: { ...ctx.filters } })
      const wants = ctx.filters['sessions_played']
      return { data: wants === storedSessionsPlayed ? { ...game, ...(ctx.payload as object) } : null, error: null }
    }
    return { data: game, error: null }
  },
})
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))

type Post = typeof import('./route').POST
let POST: Post
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  game = gameRow({ status: 'finished', game_type: 'scrabble', sessions_played: 1 })
  storedSessionsPlayed = 1
  updates.length = 0
})

const post = () => POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())

describe('POST /api/games/[code]/play-again — a delayed duplicate', () => {
  it('the reset is claimed on the round it read (sessions_played) and succeeds for the current round', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    const reset = updates.find((u) => (u.payload as { status?: string }).status === 'waiting')
    expect(reset?.filters['sessions_played']).toBe(1)
    expect((reset?.payload as { sessions_played?: number }).sessions_played).toBe(2)
  })

  it('a duplicate whose round has moved on (a rematch started) is a 409 and leaves the game alone', async () => {
    storedSessionsPlayed = 2
    const res = await post()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'The game changed — please try again.' })
  })
})
