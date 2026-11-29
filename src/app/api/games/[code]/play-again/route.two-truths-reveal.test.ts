import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * A Two Truths game ended by its host leaving closes and reveals its rounds in a cleanup that runs AFTER the finish
 * commits. Play Again deletes those rounds, so it must complete a pending cleanup first (a failed reveal could never
 * run again afterwards, losing the hidden lies and guesses) and refuse to reset while it still fails.
 */
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))

// The finish's durable bookkeeping marker (a host-left finish writes one for every game type): its state is scripted.
const marker = vi.hoisted(() => ({ state: 'none' as string, calls: 0 }))
vi.mock('@/lib/game-finish', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/game-finish')>()),
  recoverFinishBookkeeping: async () => {
    marker.calls++
    return { state: marker.state }
  },
}))

const cleanup = vi.hoisted(() => ({
  calls: 0,
  error: null as string | null,
  superseded: false,
  args: [] as unknown[],
  roundsCalls: [] as string[],
  roundsError: null as string | null,
}))
vi.mock('@/lib/admin-end-game', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-end-game')>()),
  completeFinishedRoundsCleanup: async (_admin: unknown, _gameId: string, finishedAt: string) => {
    cleanup.roundsCalls.push(finishedAt)
    return { error: cleanup.roundsError }
  },
  completeHostLeftCleanup: async (_admin: unknown, _gameId: string, bind: unknown) => {
    cleanup.calls++
    cleanup.args.push(bind)
    return { finished: true, error: cleanup.error, ...(cleanup.superseded ? { superseded: true } : {}) }
  },
}))

let current: Record<string, unknown>
const writes: string[] = []
const resolvers = new Proxy({} as Record<string, never>, {
  get: (_t, table: string) => (call: { op: string; payload?: unknown }) => {
    if (call.op !== 'select') writes.push(`${table}:${call.op}`)
    if (table === 'games' && call.op === 'update') {
      Object.assign(current, call.payload as Record<string, unknown>, { status: 'waiting' })
      return { data: { ...current }, error: null }
    }
    if (table === 'games') return { data: current, error: null }
    return { data: null, error: null }
  },
}) as never
const base = makeSupabaseStub(resolvers)
const supabase = { ...base, rpc: async () => ({ data: null, error: null }) }
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  marker.state = 'none'
  marker.calls = 0
  cleanup.calls = 0
  cleanup.roundsCalls = []
  cleanup.roundsError = null
  cleanup.error = null
  cleanup.superseded = false
  cleanup.args = []
  writes.length = 0
})

const post = () => POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())
const hostEnded = (extra: Record<string, unknown> = {}) =>
  gameRow({ status: 'finished', game_type: 'two_truths', result_reason: 'host_ended', ...extra })

describe('POST /api/games/[code]/play-again — a host-left Two Truths finish', () => {
  it('a cleanup that still fails refuses the reset: nothing is deleted or reset, and it can be retried', async () => {
    current = hostEnded()
    cleanup.error = 'Could not reveal every Two Truths round'
    const res = await post()
    expect(res.status).toBe(409)
    expect(cleanup.calls).toBe(1)
    expect(writes).toEqual([])
  })

  it('binds the cleanup to the finish this request read, and a superseded finish refuses the reset', async () => {
    current = hostEnded({ finished_at: '2026-02-02T00:00:00.000Z' })
    cleanup.superseded = true
    const res = await post()
    expect(cleanup.args).toEqual([{ finishedAt: '2026-02-02T00:00:00.000Z' }])
    expect(res.status).toBe(409)
    expect(writes).toEqual([])
  })

  it('a completed cleanup lets the reset run', async () => {
    current = hostEnded()
    const res = await post()
    expect(res.status).toBe(200)
    expect(cleanup.calls).toBe(1)
    expect(writes).toContain('rounds:delete')
  })

  it('a Two Truths finish of ANOTHER reason (admin end) completes its round close before the reset, and a failure refuses it', async () => {
    current = hostEnded({ result_reason: 'admin_ended', finished_at: '2026-02-02T00:00:00.000Z' })
    cleanup.roundsError = 'close failed'
    const refused = await post()
    expect(refused.status).toBe(409)
    expect(writes).toEqual([])
    expect(cleanup.roundsCalls).toEqual([current.finished_at])
    cleanup.roundsError = null
    current = hostEnded({ result_reason: 'admin_ended', finished_at: '2026-02-02T00:00:00.000Z' })
    const ok = await post()
    expect(ok.status).toBe(200)
    expect(writes).toContain('rounds:delete')
  })

  it.each(['held', 'error', 'pending'])(
    'a finish whose bookkeeping marker is still %s refuses the reset before anything is deleted',
    async (state) => {
      current = hostEnded()
      marker.state = state
      const res = await post()
      expect(res.status).toBe(409)
      expect(marker.calls).toBe(1)
      expect(writes).toEqual([])
    }
  )

  it.each([
    ['another finish reason', hostEnded({ result_reason: 'admin_ended' })],
    ['another game type', hostEnded({ game_type: 'trivia' })],
  ])('%s: the cleanup is not consulted, and the replay is NOT blocked', async (_name, row) => {
    current = row
    const res = await post()
    // A route that rejected the control before consulting the cleanup would also record zero calls.
    expect(res.status).toBe(200)
    expect(writes).toContain('rounds:delete')
    expect(cleanup.calls).toBe(0)
  })
})
