import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, PLAYER_ID, jsonRequest } from '@/test-support/host-auth'

vi.mock('server-only', () => ({}))

/**
 * Both claims (the named nominee's own, and an open claim after the nomination went stale) are decided by ONE database
 * function under the games row lock; the route only maps its answer. No direct games write is made from here.
 */
let answer: { data: unknown; error: { message: string } | null } = { data: 'named', error: null }
const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []
const directWrites: string[] = []
const supabase = {
  rpc: async (name: string, args: Record<string, unknown>) => {
    rpcCalls.push({ name, args })
    return answer
  },
  from: (table: string) => ({
    update: () => (directWrites.push(`${table}:update`), {}),
  }),
}
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/game-admin', () => ({
  assertPlayer: async () => ({
    id: 'ABCD',
    status: 200,
    player: { id: PLAYER_ID, user_id: 'user-1', is_bot: false, spectator: false },
  }),
}))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)
beforeEach(() => {
  answer = { data: 'named', error: null }
  rpcCalls.length = 0
  directWrites.length = 0
})

const call = () =>
  POST(jsonRequest(`/api/games/${GAME_CODE}/claim-host`, { resumeToken: 'rt' }), {
    params: Promise.resolve({ code: GAME_CODE }),
  })

describe('POST /api/games/[code]/claim-host', () => {
  it.each(['named', 'open'])('a %s claim returns the new host token, decided by one database call', async (kind) => {
    answer = { data: kind, error: null }
    const res = await call()
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; hostToken: string }
    expect(body.ok).toBe(true)
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0].name).toBe('claim_host_transfer')
    expect(rpcCalls[0].args).toMatchObject({
      p_game_id: 'ABCD',
      p_player_id: PLAYER_ID,
      p_host_user_id: 'user-1',
      p_host_token: body.hostToken,
      p_open_cutoff: expect.any(String),
    })
    expect(directWrites).toEqual([])
  })

  it.each(['left', 'none'])('a %s answer is a 409 and no token is returned', async (kind) => {
    answer = { data: kind, error: null }
    const res = await call()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'No pending host transfer for you' })
    expect(directWrites).toEqual([])
  })

  it('a database error is a 500 and no token is returned', async () => {
    answer = { data: null, error: { message: 'down' } }
    const res = await call()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to claim host transfer' })
  })
})
