import { describe, it, expect, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { DB_UPDATING_MESSAGE } from '@/lib/api-errors'

vi.mock('server-only', () => ({}))
const state = vi.hoisted(() => ({
  result: { finished: true } as { finished: boolean; error?: string },
  calls: [] as unknown[][],
}))
vi.mock('@/lib/scrabble', () => ({
  finishExpiredScrabbleGame: async (...args: unknown[]) => {
    state.calls.push(args)
    return state.result
  },
  scrabbleGameSessionExpired: () => true,
}))
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      // the database projection: only the selected columns come back, so a route that stops selecting a round field fails here
      select: (cols: string) => ({
        eq: () => ({
          maybeSingle: async () => {
            const row: Record<string, unknown> = {
              id: 'ABCD',
              status: 'active',
              game_type: 'scrabble',
              session_started_at: 'x',
              sessions_played: 4,
              game_duration_seconds: 1,
            }
            const wanted = cols.split(',').map((c) => c.trim())
            return { data: Object.fromEntries(Object.entries(row).filter(([k]) => wanted.includes(k))) }
          },
        }),
      }),
    }),
  }),
}))

import { POST } from './route'

const call = () =>
  POST(new NextRequest('https://x.test/api/games/ABCD/expire-scrabble', { method: 'POST' }), {
    params: Promise.resolve({ code: 'abcd' }),
  })

describe('POST /api/games/[code]/expire-scrabble', () => {
  it('a finished round answers expired + finished', async () => {
    state.result = { finished: true }
    expect(await (await call()).json()).toEqual({ expired: true, finished: true })
  })

  it('the round identity the expiry was decided from reaches the finish call', async () => {
    state.result = { finished: true }
    state.calls.length = 0
    await call()
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0][1]).toMatchObject({ sessions_played: 4, session_started_at: 'x', game_duration_seconds: 1 })
  })

  it('a claim lost to a running round is the retryable 409 (not a 200, not a 500)', async () => {
    state.result = { finished: false }
    const res = await call()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'Game changed, please try again.' })
  })

  it('a real failure is a 500', async () => {
    state.result = { finished: false, error: 'x' }
    expect((await call()).status).toBe(500)
  })

  it('a missing finish function (database behind the app) is the retryable 503 with the updating line', async () => {
    state.result = { finished: false, error: DB_UPDATING_MESSAGE }
    const res = await call()
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: DB_UPDATING_MESSAGE })
  })
})
