import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('server-only', () => ({}))
const state = vi.hoisted(() => ({ result: {} as { error?: string; skipped?: boolean }, notified: 0 }))
vi.mock('@/lib/scrabble', () => ({ processScrabblePlay: async () => state.result }))
vi.mock('@/lib/push', () => ({
  scheduleTurnNotification: () => {
    state.notified += 1
  },
}))
vi.mock('@/lib/game-admin', () => ({ assertPlayer: async () => ({ player: { id: 'A' } }) }))
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', game_type: 'scrabble' } }) }),
      }),
    }),
  }),
}))

import { INTERNAL_ERROR_MESSAGE } from '@/lib/api-errors'
import { POST } from './route'

const call = () =>
  POST(
    new NextRequest('https://x.test/api/scrabble/play', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        gameId: 'abcd',
        resumeToken: 'ABCD1234',
        tiles: [{ row: 7, col: 7, letter: 'A', isBlank: false }],
      }),
    })
  )

describe('POST /api/scrabble/play', () => {
  beforeEach(() => {
    state.notified = 0
  })

  it('answers a lost CAS with a 200 skipped (installed clients reload on a 200) and sends no turn notification', async () => {
    state.result = { skipped: true }
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, skipped: true })
    expect(state.notified).toBe(0)
  })

  it('answers a database failure with 500', async () => {
    state.result = { error: INTERNAL_ERROR_MESSAGE }
    expect((await call()).status).toBe(500)
    expect(state.notified).toBe(0)
  })

  it('answers a validation error with 400', async () => {
    state.result = { error: 'Not your turn' }
    expect((await call()).status).toBe(400)
    expect(state.notified).toBe(0)
  })

  it('a successful play notifies', async () => {
    state.result = {}
    const res = await call()
    expect(res.status).toBe(200)
    expect(state.notified).toBe(1)
  })
})
