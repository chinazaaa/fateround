import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('server-only', () => ({}))
const state = vi.hoisted(() => ({
  rpc: { data: null as unknown, error: null as { code?: string; message: string } | null },
  rpcCalls: [] as Array<[string, Record<string, unknown>]>,
  legacyUpdates: 0,
}))
const PLAYER = { id: 'P1', name: 'Pat', gender: null, identity_gender: null, spectator: false, game_id: 'ABCD' }
vi.mock('@/lib/game-admin', () => ({ assertPlayer: async () => ({ player: { id: 'P1' } }) }))
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: PLAYER }) }),
          maybeSingle: async () => ({ data: table === 'games' ? { id: 'ABCD', status: 'active' } : PLAYER }),
        }),
      }),
      update: () => {
        state.legacyUpdates += 1
        return {
          eq: () => ({ eq: () => ({ select: () => ({ single: async () => ({ data: PLAYER, error: null }) }) }) }),
        }
      },
    }),
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push([name, args])
      return state.rpc
    },
  }),
}))

import { POST } from './route'

const call = () =>
  POST(
    new NextRequest('https://x.test/api/players/spectate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameCode: 'abcd', resumeToken: 'ABCD1234' }),
    })
  )

describe('POST /api/players/spectate', () => {
  beforeEach(() => {
    state.rpcCalls = []
    state.legacyUpdates = 0
    state.rpc = { data: null, error: null }
  })

  it('flips the seat through spectate_player (the games lock the UNO moves take), never with a bare update', async () => {
    state.rpc = { data: { status: 'applied', player: { ...PLAYER, spectator: true } }, error: null }
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ playerId: 'P1', isViewer: true })
    expect(state.rpcCalls).toEqual([['spectate_player', { p_game_id: 'ABCD', p_player_id: 'P1' }]])
    expect(state.legacyUpdates).toBe(0)
  })

  it('refuses the seat that holds the turn of a live round with a 409', async () => {
    state.rpc = { data: { status: 'turn_holder' }, error: null }
    const res = await call()
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/your turn/i)
  })

  it('falls back to the plain update only while the migration is not applied', async () => {
    state.rpc = { data: null, error: { code: 'PGRST202', message: 'not found' } }
    expect((await call()).status).toBe(200)
    expect(state.legacyUpdates).toBe(1)
  })

  it('a database failure is a 500, not a silent success', async () => {
    state.rpc = { data: null, error: { code: '57014', message: 'boom' } }
    expect((await call()).status).toBe(500)
    expect(state.legacyUpdates).toBe(0)
  })
})
