import { describe, it, expect, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('server-only', () => ({}))
const state = vi.hoisted(() => ({ result: {} as { error?: string; skipped?: boolean } }))
vi.mock('@/lib/uno', () => ({ processUnoCall: async () => state.result }))
vi.mock('@/lib/game-admin', () => ({ assertPlayer: async () => ({ player: { id: 'A' } }) }))
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', game_type: 'uno' } }) }),
      }),
    }),
  }),
}))

import { DB_UPDATING_MESSAGE, INTERNAL_ERROR_MESSAGE } from '@/lib/api-errors'
import { POST } from './route'

const call = () =>
  POST(
    new NextRequest('https://x.test/api/uno/call-uno', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameId: 'abcd', resumeToken: 'ABCD1234' }),
    })
  )

describe('POST /api/uno/call-uno', () => {
  it('answers a lost version claim with 409', async () => {
    state.result = { skipped: true }
    expect((await call()).status).toBe(409)
  })

  it('answers a database failure with 500', async () => {
    state.result = { error: INTERNAL_ERROR_MESSAGE }
    expect((await call()).status).toBe(500)
  })

  it('answers a database that is behind the app (migration not applied) with a retryable 503', async () => {
    state.result = { error: DB_UPDATING_MESSAGE }
    const res = await call()
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: DB_UPDATING_MESSAGE })
  })

  it('answers a validation error with 400', async () => {
    state.result = { error: 'Nothing to call' }
    expect((await call()).status).toBe(400)
  })

  it('a landed call answers 200', async () => {
    state.result = {}
    expect((await call()).status).toBe(200)
  })
})
