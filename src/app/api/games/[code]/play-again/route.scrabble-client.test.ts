import { DB_UPDATING_MESSAGE, INTERNAL_ERROR_MESSAGE } from '@/lib/api-errors'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GAME_CODE,
  GAME_ID,
  HOST_TOKEN,
  codeParams,
  gameRow,
  jsonRequest,
  makeSupabaseStub,
} from '@/test-support/host-auth'

/**
 * Play Again's Scrabble repair publishes a leave-ended round through `finish_scrabble_session`, which is revoked from anon /
 * authenticated: the route must hand the SERVICE-ROLE client to `canScrabblePlayAgain` (after the host check), never the anon one.
 */

vi.mock('server-only', () => ({}))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}))

const gameWrites: Array<{ payload: unknown; filterCalls: readonly { method: string; args: readonly unknown[] }[] }> = []
const playerWrites: unknown[] = []
const admin = makeSupabaseStub({
  games: (ctx) => {
    if (ctx.op === 'update') {
      gameWrites.push({ payload: ctx.payload, filterCalls: ctx.filterCalls })
      return { data: gameRow({ status: 'waiting', game_type: 'scrabble' }), error: null }
    }
    return { data: gameRow({ status: 'active', game_type: 'scrabble' }), error: null }
  },
  players: (ctx) => {
    if (ctx.op !== 'select') playerWrites.push(ctx.payload)
    return { data: [], error: null }
  },
})
const anon = makeSupabaseStub({})
const canReplay = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => ({ allowed: false }) as { allowed: boolean; round?: unknown; error?: string })
)
const roundCurrent = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true))

vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => admin }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => anon }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))
vi.mock('@/lib/scrabble', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/scrabble')>()),
  decideScrabblePlayAgain: canReplay,
  isScrabbleResetRoundCurrent: roundCurrent,
}))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)
beforeEach(() => {
  canReplay.mockClear()
  roundCurrent.mockClear()
  roundCurrent.mockResolvedValue(true)
  gameWrites.length = 0
  playerWrites.length = 0
})

describe('POST /api/games/[code]/play-again — scrabble repair client', () => {
  it('passes the service-role client (not the anon one) to the replay repair', async () => {
    await POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())
    expect(canReplay).toHaveBeenCalledTimes(1)
    const [client] = canReplay.mock.calls[0]
    expect(client).toBe(admin)
    expect(client).not.toBe(anon)
  })

  const ROUND = { sessionsPlayed: 3, startedAt: '2026-01-01T00:00:00.000Z' }
  const play = () => POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())

  it('resets the round the repair published, binding the games write to that round', async () => {
    canReplay.mockResolvedValue({ allowed: true, round: ROUND })
    const res = await play()
    expect(res.status).toBe(200)
    expect(roundCurrent).toHaveBeenCalledWith(admin, GAME_ID, ROUND)
    expect(gameWrites).toHaveLength(1)
    const eqs = gameWrites[0].filterCalls.filter((c) => c.method === 'eq').map((c) => c.args)
    expect(eqs).toContainEqual(['status', 'finished'])
    expect(eqs).toContainEqual(['sessions_played', 3])
    expect(eqs).toContainEqual(['session_started_at', ROUND.startedAt])
  })

  it('a request whose repaired round was replayed and restarted meanwhile resets nothing (409)', async () => {
    canReplay.mockResolvedValue({ allowed: true, round: ROUND })
    roundCurrent.mockResolvedValue(false)
    const res = await play()
    expect(res.status).toBe(409)
    expect(playerWrites).toEqual([])
    expect(gameWrites).toEqual([])
  })

  it('without a repair (a finished game) the reset is not bound to a round', async () => {
    canReplay.mockResolvedValue({ allowed: true })
    await play()
    expect(roundCurrent).not.toHaveBeenCalled()
    const eqs = gameWrites[0].filterCalls.filter((c) => c.method === 'eq').map((c) => c.args[0])
    expect(eqs).not.toContain('sessions_played')
  })

  it('a failed repair is answered as such (503 updating, 500 internal), never as "Game must be finished"', async () => {
    canReplay.mockResolvedValue({ allowed: false, error: DB_UPDATING_MESSAGE })
    const updating = await play()
    expect(updating.status).toBe(503)
    expect(await updating.json()).toEqual({ error: DB_UPDATING_MESSAGE })
    canReplay.mockResolvedValue({ allowed: false, error: INTERNAL_ERROR_MESSAGE })
    expect((await play()).status).toBe(500)
    expect(gameWrites).toEqual([])
  })

  it('a genuinely ineligible replay stays the 400 validation answer', async () => {
    canReplay.mockResolvedValue({ allowed: false })
    const res = await play()
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/must be finished/)
  })
})
