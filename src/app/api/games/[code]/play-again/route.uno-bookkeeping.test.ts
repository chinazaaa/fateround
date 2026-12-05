import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * UNO's finish records `games.finish_bookkeeping` with the flip. Play Again deletes the uno_sessions / uno_player_hands
 * rows that bookkeeping reads, so it must run the owed bookkeeping first and refuse (retryable 409) if it cannot.
 */
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<unknown>) => void fn(),
}))
vi.mock('server-only', () => ({}))

let game: Record<string, unknown> = gameRow()
const deletes: string[] = []
const supabase = makeSupabaseStub({
  games: ({ op }) =>
    op === 'update' ? { data: { ...game, status: 'waiting' }, error: null } : { data: game, error: null },
  uno_sessions: ({ op }) => {
    if (op === 'delete') deletes.push('uno_sessions')
    return { data: null, error: null }
  },
  uno_player_hands: ({ op }) => {
    if (op === 'delete') deletes.push('uno_player_hands')
    return { data: null, error: null }
  },
})
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))

const recover = vi.fn()
vi.mock('@/lib/game-finish', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/game-finish')>()),
  recoverFinishBookkeeping: (...args: unknown[]) => recover(...args),
}))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  recover.mockReset()
  deletes.length = 0
  game = gameRow({
    game_type: 'uno',
    status: 'finished',
    finish_bookkeeping: { finished_at: '2026-12-05T00:00:00Z', attempts: 1 },
  })
})

const post = () => POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())

describe('POST /api/games/[code]/play-again — UNO owed finish bookkeeping', () => {
  it.each(['retry', 'held', 'error'])('refuses with 409 and deletes nothing while bookkeeping is %s', async (state) => {
    recover.mockResolvedValue({ state })
    const res = await post()
    expect(res.status).toBe(409)
    expect(deletes).toEqual([])
  })

  it('asks the bookkeeping never to give up at the attempt cap, and still refuses (loudly) while it keeps failing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    recover.mockResolvedValue({ state: 'retry' })
    const res = await post()
    expect(recover.mock.calls[0][2]).toEqual({ keepOwed: true })
    expect(res.status).toBe(409)
    expect(deletes).toEqual([])
    expect(err.mock.calls.some((c) => String(c[0]).includes(String(game.id)))).toBe(true)
    err.mockRestore()
  })

  it('runs the owed bookkeeping first, then resets', async () => {
    recover.mockResolvedValue({ state: 'done' })
    const res = await post()
    expect(recover).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(200)
    expect(deletes).toEqual(['uno_sessions', 'uno_player_hands'])
  })

  it('does not touch the lease when nothing is owed', async () => {
    game = gameRow({ game_type: 'uno', status: 'finished', finish_bookkeeping: null })
    const res = await post()
    expect(recover).not.toHaveBeenCalled()
    expect(res.status).toBe(200)
  })
})
