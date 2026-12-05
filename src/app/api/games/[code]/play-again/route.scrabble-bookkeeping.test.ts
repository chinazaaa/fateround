import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * Word Tiles' finish records `games.finish_bookkeeping` with the flip. Play Again keeps the session, but the next round's re-deal
 * replaces the player states / scores that bookkeeping reads, so Play Again must run the owed bookkeeping first and refuse
 * (retryable 409) if it cannot. It deletes and retires nothing either way.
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
  scrabble_sessions: ({ op }) => {
    if (op === 'delete' || op === 'update') deletes.push('scrabble_sessions')
    return { data: null, error: null }
  },
  scrabble_player_state: ({ op }) => {
    if (op === 'delete' || op === 'update') deletes.push('scrabble_player_state')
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
    game_type: 'scrabble',
    status: 'finished',
    finish_bookkeeping: { finished_at: '2026-12-05T00:00:00Z', attempts: 1 },
  })
})

const post = () => POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())

describe('POST /api/games/[code]/play-again — Word Tiles owed finish bookkeeping', () => {
  it.each(['retry', 'held', 'error'])('refuses with 409 and deletes nothing while bookkeeping is %s', async (state) => {
    recover.mockResolvedValue({ state })
    const res = await post()
    expect(res.status).toBe(409)
    expect(deletes).toEqual([])
  })

  it('uses the default attempt cap (no never-give-up) and still refuses loudly while it fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    recover.mockResolvedValue({ state: 'retry' })
    const res = await post()
    expect(recover.mock.calls[0][2]).toBeUndefined()
    expect(res.status).toBe(409)
    expect(err.mock.calls.some((c) => String(c[0]).includes(String(game.id)))).toBe(true)
    err.mockRestore()
  })

  it('runs the owed bookkeeping first, then proceeds without deleting or retiring anything', async () => {
    recover.mockResolvedValue({ state: 'done' })
    const res = await post()
    expect(recover).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(200)
    expect(deletes).toEqual([])
  })

  it('does not touch the lease when nothing is owed', async () => {
    game = gameRow({ game_type: 'scrabble', status: 'finished', finish_bookkeeping: null })
    const res = await post()
    expect(recover).not.toHaveBeenCalled()
    expect(res.status).toBe(200)
  })
})
