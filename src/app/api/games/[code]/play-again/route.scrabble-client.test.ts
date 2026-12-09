import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * Play Again's Scrabble repair publishes a leave-ended round through `finish_scrabble_session`, which is revoked from anon /
 * authenticated: the route must hand the SERVICE-ROLE client to `canScrabblePlayAgain` (after the host check), never the anon one.
 */

vi.mock('server-only', () => ({}))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}))

const admin = makeSupabaseStub({
  games: () => ({ data: gameRow({ status: 'active', game_type: 'scrabble' }), error: null }),
})
const anon = makeSupabaseStub({})
const canReplay = vi.hoisted(() => vi.fn(async () => false))

vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => admin }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => anon }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))
vi.mock('@/lib/scrabble', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/scrabble')>()),
  canScrabblePlayAgain: canReplay,
}))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)
beforeEach(() => canReplay.mockClear())

describe('POST /api/games/[code]/play-again — scrabble repair client', () => {
  it('passes the service-role client (not the anon one) to the replay repair', async () => {
    await POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())
    expect(canReplay).toHaveBeenCalledTimes(1)
    const [client] = canReplay.mock.calls[0] as unknown as unknown[]
    expect(client).toBe(admin)
    expect(client).not.toBe(anon)
  })
})
