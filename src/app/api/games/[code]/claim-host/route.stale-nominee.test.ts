// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// The nomination is a hint: a nominee who has since become a spectator or a bot cannot claim it.
const state = vi.hoisted(() => ({
  player: { id: 'P1', spectator: false, is_bot: false, user_id: null } as Record<string, unknown>,
  updates: [] as unknown[],
}))

vi.mock('@/lib/game-admin', () => ({
  assertPlayer: vi.fn(async () => ({ id: 'GAME1', player: state.player, status: 200 })),
}))
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      q.update = (u: unknown) => {
        state.updates.push(u)
        return q
      }
      q.eq = () => q
      q.not = () => q
      q.lt = () => q
      q.select = () => q
      q.maybeSingle = async () => ({ data: { id: 'GAME1' }, error: null })
      return q
    },
  }),
}))

import { POST } from './route'

const call = () =>
  POST(
    new NextRequest('http://localhost/api/games/ABCD/claim-host', {
      method: 'POST',
      body: JSON.stringify({ resumeToken: 'tok' }),
    }),
    { params: Promise.resolve({ code: 'ABCD' }) }
  )

describe('POST /api/games/[code]/claim-host with a stale nomination', () => {
  beforeEach(() => {
    state.updates = []
    state.player = { id: 'P1', spectator: false, is_bot: false, user_id: null }
  })

  it('an eligible nominee claims', async () => {
    expect((await call()).status).toBe(200)
    expect(state.updates).toHaveLength(1)
  })

  it.each([{ spectator: true }, { is_bot: true }])(
    'a nominee who is now %j cannot claim, and nothing is written',
    async (flag) => {
      state.player = { ...state.player, ...flag }
      expect((await call()).status).toBe(409)
      expect(state.updates).toHaveLength(0)
    }
  )
})
