import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_TOKEN, GAME_CODE, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * Overlapping starts (host double-tap, client retry). The status check in the route is not atomic
 * with the session writes, so every overlapping request used to seed the game (Trivia: 10 rounds
 * became 30) and the others answered the loser with a 500. The route now claims the lobby through
 * `claim_game_start` first; a request that loses the claim must stop before it reads or writes anything.
 */

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}))
vi.mock('server-only', () => ({}))

type RpcCall = { fn: string; args: Record<string, unknown> }
let rpcCalls: RpcCall[] = []
let claimAnswer: { data: unknown; error: { code?: string; message: string } | null } = { data: true, error: null }
let playersRead = 0
let roster: Array<Record<string, unknown>> = []
let rounds: Array<unknown> = []
let throwOnRounds = false

const stub = makeSupabaseStub({
  games: () => ({ data: gameRow({ status: 'waiting', game_type: 'trivia' }), error: null }),
  players: () => {
    playersRead += 1
    return { data: roster, error: null }
  },
  rounds: ({ op, payload }) => {
    if (throwOnRounds) throw new Error('boom')
    if (op === 'insert') rounds.push(payload)
    return { data: null, error: null }
  },
})
const supabase = {
  ...stub,
  rpc: async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args })
    return fn === 'claim_game_start' ? claimAnswer : { data: null, error: null }
  },
}

vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))
vi.mock('@/lib/seen-content', () => ({
  recordSeenContent: async () => {},
  fetchSeenContentForPlayers: async () => new Map(),
}))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  rpcCalls = []
  claimAnswer = { data: true, error: null }
  playersRead = 0
  roster = []
  rounds = []
  throwOnRounds = false
})

const start = () => POST(jsonRequest(`/api/games/${GAME_CODE}/start`, { hostToken: HOST_TOKEN }), codeParams())
const fns = () => rpcCalls.map((c) => c.fn)

describe('POST /api/games/[code]/start — overlapping starts', () => {
  it('turns away a start that lost the claim before it touches the session', async () => {
    claimAnswer = { data: false, error: null }
    const res = await start()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'Game already started' })
    expect(playersRead).toBe(0)
    expect(rounds).toHaveLength(0)
    // Nothing was claimed, so there is nothing to release.
    expect(fns()).toEqual(['claim_game_start'])
    expect(rpcCalls[0].args.p_game_id).toBe('ABCD')
  })

  it('runs the start for the request that won the claim, then releases that claim', async () => {
    const res = await start()
    // No players seated, so the start stops at its first check: only the winner got there.
    expect(res.status).toBe(400)
    expect(playersRead).toBe(1)
    expect(fns()).toEqual(['claim_game_start', 'release_game_start'])
    expect(rpcCalls[1].args).toEqual({ p_game_id: 'ABCD', p_token: rpcCalls[0].args.p_token })
  })

  it('releases the claim when the start throws', async () => {
    roster = [
      { id: 'a', name: 'a', spectator: false, gender: 'both' },
      { id: 'b', name: 'b', spectator: false, gender: 'both' },
    ]
    throwOnRounds = true
    await start().catch(() => {})
    expect(fns()).toEqual(['claim_game_start', 'release_game_start'])
  })

  it('does not start unserialised when the claim itself fails', async () => {
    claimAnswer = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    await expect(start()).rejects.toThrow(/claim_game_start failed/)
    expect(playersRead).toBe(0)
    expect(fns()).toEqual(['claim_game_start'])
  })

  it('still starts when the function is not deployed yet (deploy ahead of the migration)', async () => {
    claimAnswer = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
    const res = await start()
    expect(res.status).toBe(400)
    expect(playersRead).toBe(1)
  })
})
