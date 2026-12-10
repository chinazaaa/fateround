import { beforeAll, beforeEach, describe, expect, it, vi, afterEach } from 'vitest'
import { HOST_TOKEN, codeParams, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

vi.mock('server-only', () => ({}))

const matches = [
  { id: 'TG1', game_id: 'G1', round_number: 1, is_bye: false, player_a_id: 'a', player_b_id: 'b', member_ids: [] },
  { id: 'TG2', game_id: 'G2', round_number: 1, is_bye: false, player_a_id: 'c', player_b_id: 'd', member_ids: [] },
]
const supabase = makeSupabaseStub({
  tournaments: () => ({
    data: { host_token: HOST_TOKEN, format: 'head-to-head', status: 'active', game_type: 'chess', game_config: null },
    error: null,
  }),
  tournament_games: ({ op }) => ({ data: op === 'select' ? matches : null, error: null }),
  tournament_players: () => ({ data: [], error: null }),
  games: () => ({ data: { status: 'finished' }, error: null }),
})
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))

const resolveH2H = vi.hoisted(() => vi.fn())
const resolveKnockout = vi.hoisted(() => vi.fn())
vi.mock('@/lib/tournament-h2h', () => ({ resolveHeadToHeadMatch: resolveH2H }))
vi.mock('@/lib/tournament-scoring', () => ({
  resolveKnockoutGroupRoom: resolveKnockout,
  applyKnockoutGroupCut: vi.fn(),
}))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
})
beforeEach(() => {
  resolveH2H.mockReset()
  resolveKnockout.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('POST /api/tournaments/[code]/rounds/start: reconciling finished rooms', () => {
  it('a scoring-data failure while reconciling one room neither aborts the request nor skips the other rooms', async () => {
    resolveKnockout.mockRejectedValue(new Error('resolveKnockoutGroupRoom: failed to load scoring data'))
    resolveH2H.mockRejectedValueOnce(new Error('h2h down'))
    const res = await POST(jsonRequest('/api/tournaments/T/rounds/start', { hostToken: HOST_TOKEN }), codeParams('t'))
    expect(res.status).toBe(200)
    expect(resolveH2H).toHaveBeenCalledTimes(2) // both rooms were visited
    expect(resolveKnockout).toHaveBeenCalledTimes(2)
  })

  it('reports how many rooms failed to reconcile, so the host sees something to retry (a 200 with zero counts reads as done)', async () => {
    resolveKnockout.mockRejectedValue(new Error('resolveKnockoutGroupRoom: failed to load scoring data'))
    resolveH2H.mockRejectedValue(new Error('h2h down'))
    const res = await POST(jsonRequest('/api/tournaments/T/rounds/start', { hostToken: HOST_TOKEN }), codeParams('t'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ started: 0, waiting: 0, failed: 2 })
  })

  it('a clean reconcile reports no failed rooms', async () => {
    resolveKnockout.mockResolvedValue(undefined)
    resolveH2H.mockResolvedValue(undefined)
    const res = await POST(jsonRequest('/api/tournaments/T/rounds/start', { hostToken: HOST_TOKEN }), codeParams('t'))
    expect(await res.json()).toEqual({ started: 0, waiting: 0, failed: 0 })
  })
})
