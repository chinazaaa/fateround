import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * set_player_spectator is the only writer of the seat flag. Only `updated` is a success: a player removed (or a game deleted)
 * after the route's checks answers `not_found` / `invalid` without an error and must not be reported as ready.
 */

vi.mock('server-only', () => ({}))
vi.mock('@/lib/game-admin', () => ({ assertPlayer: async () => ({ player: { id: 'p1' } }) }))
vi.mock('@/lib/game-limits', () => ({ assertLobbyPlayerSeatAvailable: async () => ({ ok: true }) }))

let rpcResult: { data: unknown; error: { code?: string; message: string } | null } = { data: null, error: null }
const client = {
  from: () => {
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => ({
        data: { id: 'ABCD', status: 'waiting', tournament_id: null, game_type: 'uno', max_players: 8 },
      }),
    }
    return chain
  },
  rpc: async () => rpcResult,
}
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => client }))

type Post = typeof import('./route').POST
let POST: Post
const call = () =>
  POST(
    new NextRequest('https://x.test/api/players/ready', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameId: 'abcd', resumeToken: 'tok-123' }),
    })
  )

beforeEach(async () => {
  POST ??= (await import('./route')).POST
  rpcResult = { data: { status: 'updated' }, error: null }
}, 60_000)

describe('POST /api/players/ready — set_player_spectator result', () => {
  it('reports success only for updated', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
  })

  it.each([
    ['not_found', 404],
    ['invalid', 404],
    ['conflict', 409],
    ['something_else', 500],
  ])('%s is not a success (%i)', async (status, http) => {
    rpcResult = { data: { status }, error: null }
    const res = await call()
    expect(res.status).toBe(http)
    expect((await res.json()).success).toBeUndefined()
  })

  it('maps the seat trigger refusal to a retryable conflict and other errors to 500', async () => {
    rpcResult = { data: null, error: { code: 'UF409', message: 'x' } }
    expect((await call()).status).toBe(409)
    rpcResult = { data: null, error: { code: 'XX000', message: 'boom' } }
    expect((await call()).status).toBe(500)
  })
})
