import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('server-only', () => ({}))
const state = vi.hoisted(() => ({
  game: null as Record<string, unknown> | null,
  result: { error: null, won: true } as { error: string | null; won: boolean; cleanupError?: string | null },
  calls: [] as unknown[][],
  selected: [] as string[],
}))
vi.mock('@/lib/admin-api', () => ({ assertAdminRequest: async () => ({ ok: true }) }))
vi.mock('@/lib/admin-end-game', () => ({
  adminEndGame: async (...args: unknown[]) => {
    state.calls.push(args)
    return state.result
  },
}))
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: (cols: string) => {
        state.selected.push(cols)
        // only the selected columns come back, so a route that stops selecting one fails the test
        const picked = state.game
          ? Object.fromEntries(Object.entries(state.game).filter(([k]) => cols.split(',').some((c) => c.trim() === k)))
          : null
        return { eq: () => ({ maybeSingle: async () => ({ data: picked }) }) }
      },
    }),
  }),
}))

import { POST } from './route'

const call = () =>
  POST(new NextRequest('https://x.test/api/admin/games/ABCD/end', { method: 'POST' }), {
    params: Promise.resolve({ code: 'abcd' }),
  })

beforeEach(() => {
  state.calls.length = 0
  state.selected.length = 0
  state.result = { error: null, won: true }
})

describe('POST /api/admin/games/[code]/end', () => {
  it('ends an ACTIVE game only while it is still the active round that was read (so it cannot overwrite a published finish)', async () => {
    state.game = {
      id: 'ABCD',
      status: 'active',
      game_type: 'scrabble',
      session_started_at: '2026-01-01T00:00:00.000001Z',
    }
    expect((await call()).status).toBe(200)
    expect(state.calls[0][2]).toEqual({ onlyIfActive: true, onlySessionStartedAt: '2026-01-01T00:00:00.000001Z' })
  })

  it('an active game with no session start binds to the null start', async () => {
    state.game = { id: 'ABCD', status: 'active', game_type: 'scrabble', session_started_at: null }
    await call()
    expect(state.calls[0][2]).toEqual({ onlyIfActive: true, onlySessionStartedAt: null })
  })

  it('a lost guard (the game was finished or replayed after the read) is a retryable 409, not a success', async () => {
    state.game = { id: 'ABCD', status: 'active', game_type: 'scrabble', session_started_at: 'x' }
    state.result = { error: null, won: false }
    const res = await call()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'Game changed, please try again.' })
  })

  it('a WAITING game stays endable: no active-round guard', async () => {
    state.game = { id: 'ABCD', status: 'waiting', game_type: 'scrabble', session_started_at: null }
    state.result = { error: null, won: false }
    const res = await call()
    expect(state.calls[0][2]).toEqual({})
    expect(res.status).toBe(200)
  })
})
