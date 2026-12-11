// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// The nomination is a hint: a nominee who has since become a spectator or a bot cannot claim it. The snapshot check only fast-rejects a bot; the swap itself is one locked database call (claim_host_transfer) that re-validates the claimant on the locked row.
const state = vi.hoisted(() => ({
  player: { id: 'P1', spectator: false, is_bot: false, user_id: null } as Record<string, unknown>,
  rpcAnswer: { data: { status: 'claimed' }, error: null } as { data: unknown; error: unknown },
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
}))

vi.mock('@/lib/game-admin', () => ({
  assertPlayer: vi.fn(async () => ({ id: 'GAME1', player: state.player, status: 200 })),
}))
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ fn, args })
      return state.rpcAnswer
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
    state.rpcCalls = []
    state.rpcAnswer = { data: { status: 'claimed' }, error: null }
    state.player = { id: 'P1', spectator: false, is_bot: false, user_id: null }
  })

  it('an eligible nominee claims through the locked database function and gets the minted token', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok?: boolean; hostToken?: string }
    expect(body.ok).toBe(true)
    expect(state.rpcCalls).toHaveLength(1)
    expect(state.rpcCalls[0].fn).toBe('claim_host_transfer')
    expect(state.rpcCalls[0].args).toMatchObject({ p_game_id: 'GAME1', p_player_id: 'P1', p_open_after_seconds: 60 })
    // the token handed back is the one the database wrote (and the RPC requires one: an omitted argument must not pass as undefined === undefined)
    const sent = state.rpcCalls[0].args.p_new_host_token
    expect(typeof sent).toBe('string')
    expect((sent as string).length).toBeGreaterThan(0)
    expect(body.hostToken).toBe(sent)
  })

  it('a nominee who is a bot (in the snapshot) is refused early, and nothing is called', async () => {
    state.player = { ...state.player, is_bot: true }
    expect((await call()).status).toBe(409)
    expect(state.rpcCalls).toHaveLength(0)
  })

  it('a named nominee who is ALREADY spectating when the request starts still reaches the locked function (it repairs the nomination) and gets 409', async () => {
    state.player = { ...state.player, spectator: true }
    state.rpcAnswer = { data: { status: 'not_eligible' }, error: null }
    const res = await call()
    expect(res.status).toBe(409)
    expect(JSON.stringify(await res.json())).not.toContain('hostToken')
    expect(state.rpcCalls).toHaveLength(1)
    expect(state.rpcCalls[0].fn).toBe('claim_host_transfer')
  })

  it.each(['not_eligible', 'no_transfer', 'game_missing'])(
    'a nominee who started spectating after the snapshot (the locked row says %s) gets 409 and no host token',
    async (status) => {
      state.rpcAnswer = { data: { status }, error: null }
      const res = await call()
      expect(res.status).toBe(409)
      expect(JSON.stringify(await res.json())).not.toContain('hostToken')
    }
  )

  it('a database error is a 500, never a token', async () => {
    state.rpcAnswer = { data: null, error: { message: 'boom' } }
    const res = await call()
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('hostToken')
  })
})
