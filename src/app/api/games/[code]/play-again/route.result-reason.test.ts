import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * A host_ended no-winner finish stamps games.result_reason = 'host_ended'. Play Again
 * reopens the same row as 'waiting', so it must clear that stamp: otherwise a later natural
 * finish matches the host_ended join refusal and trophy credit treats the session as aborted.
 */

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<unknown>) => {
    void fn()
  },
}))
vi.mock('server-only', () => ({}))

let gameWrites: Record<string, unknown>[] = []

const supabase = makeSupabaseStub({
  games: ({ op, payload }) => {
    if (op === 'update') {
      gameWrites.push(payload as Record<string, unknown>)
      return { data: { ...gameRow({ status: 'waiting' }), ...(payload as object) }, error: null }
    }
    return { data: gameRow({ status: 'finished', result_reason: 'host_ended' }), error: null }
  },
})

vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  gameWrites = []
})

describe('POST /api/games/[code]/play-again — result_reason', () => {
  it('clears a host_ended result_reason when it reopens the lobby', async () => {
    const res = await POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())
    expect(res.status).toBe(200)
    const reset = gameWrites.find((w) => w.status === 'waiting')
    expect(reset).toBeDefined()
    expect(reset).toHaveProperty('finished_at', null)
    expect(reset).toHaveProperty('result_reason', null)
  })
})
