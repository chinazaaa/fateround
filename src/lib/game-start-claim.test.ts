import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  claimGameStart,
  fenceGameStart,
  releaseGameStart,
  StartClaimLostError,
  START_CLAIM_HEARTBEAT_MS,
  START_CLAIM_TTL_MS,
} from './game-start-claim'

type Call = { method: string; args: unknown[] }

function stub(result: { data: unknown; error: { message: string } | null }) {
  const calls: Call[] = []
  const chain: Record<string, unknown> = {}
  for (const method of ['from', 'update', 'eq', 'or', 'select']) {
    chain[method] = (...args: unknown[]) => {
      calls.push({ method, args })
      return method === 'select' || method === 'eq' ? Object.assign(Promise.resolve(result), chain) : chain
    }
  }
  return { client: chain as unknown as SupabaseClient, calls }
}

describe('claimGameStart', () => {
  it('claims only a waiting lobby with no live claim, in one conditional update', async () => {
    const { client, calls } = stub({ data: [{ id: 'ABCD' }], error: null })
    const claim = await claimGameStart(client, 'ABCD')
    expect(claim.ok).toBe(true)
    expect(claim).toEqual({ ok: true, token: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    const by = (m: string) => calls.filter((c) => c.method === m).map((c) => c.args)
    expect(by('eq')).toEqual([
      ['id', 'ABCD'],
      ['status', 'waiting'],
    ])
    const [filter] = by('or')[0] as [string]
    expect(filter).toMatch(/^start_claimed_at\.is\.null,start_claimed_at\.lt\./)
    const cutoff = Date.parse(filter.split('start_claimed_at.lt.')[1])
    expect(Date.now() - cutoff).toBeGreaterThanOrEqual(START_CLAIM_TTL_MS - 1000)
  })

  it('reports a lost claim when no row came back', async () => {
    const { client } = stub({ data: [], error: null })
    await expect(claimGameStart(client, 'ABCD')).resolves.toEqual({ ok: false })
  })

  it('fails open on a database error, so a host can still start', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = stub({ data: null, error: { message: 'column "start_claimed_at" does not exist' } })
    await expect(claimGameStart(client, 'ABCD')).resolves.toEqual({ ok: true, token: null })
    err.mockRestore()
  })
})

describe('releaseGameStart', () => {
  it('clears only the claim it took', async () => {
    const { client, calls } = stub({ data: null, error: null })
    await releaseGameStart(client, 'ABCD', '2026-01-01T00:00:00.000Z')
    expect(calls.find((c) => c.method === 'update')?.args).toEqual([{ start_claimed_at: null, start_claimed_by: null }])
    expect(calls.filter((c) => c.method === 'eq').map((c) => c.args)).toEqual([
      ['id', 'ABCD'],
      ['start_claimed_by', '2026-01-01T00:00:00.000Z'],
    ])
  })

  it('does nothing for a claim that was never taken', async () => {
    const { client, calls } = stub({ data: null, error: null })
    await releaseGameStart(client, 'ABCD', null)
    expect(calls).toHaveLength(0)
  })
})

/**
 * A tiny in-memory PostgREST: just the verbs the claim and the fenced start use, with real
 * conditional-update semantics, so "who owns the lobby" is decided by the data and not by the mock.
 */
function memoryDb() {
  const tables: Record<string, Record<string, unknown>[]> = {
    games: [{ id: 'ABCD', status: 'waiting', start_claimed_at: null, start_claimed_by: null }],
    rounds: [],
  }
  const matchOr = (row: Record<string, unknown>, expr: string) =>
    expr.split(',').some((part) => {
      const [col, op, ...rest] = part.split('.')
      const v = rest.join('.')
      const cur = row[col] as string | null
      return op === 'is' ? cur === null : cur !== null && cur < v
    })
  const from = (table: string) => {
    type Pred = (row: Record<string, unknown>) => boolean
    const preds: Pred[] = []
    let op: 'select' | 'insert' | 'update' = 'select'
    let payload: Record<string, unknown> = {}
    const run = async () => {
      const rows = tables[table]
      if (op === 'insert') {
        rows.push({ ...payload })
        return { data: null, error: null }
      }
      const hit = rows.filter((r) => preds.every((p) => p(r)))
      if (op === 'update') for (const r of hit) Object.assign(r, payload)
      return { data: hit.map((r) => ({ id: r.id })), error: null }
    }
    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: (p: Record<string, unknown>) => ((op = 'insert'), (payload = p), chain),
      update: (p: Record<string, unknown>) => ((op = 'update'), (payload = p), chain),
      eq: (c: string, v: unknown) => (preds.push((r) => r[c] === v), chain),
      or: (expr: string) => (preds.push((r) => matchOr(r, expr)), chain),
      maybeSingle: async () => ({ data: (await run()).data?.[0] ?? null, error: null }),
      then: (f: (v: unknown) => unknown, r?: (e: unknown) => unknown) => run().then(f, r),
    }
    return chain
  }
  return { client: { from } as unknown as SupabaseClient, tables }
}

describe('a start that outlives its claim', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  async function claimed(db: ReturnType<typeof memoryDb>) {
    const claim = await claimGameStart(db.client, 'ABCD')
    if (!claim.ok || !claim.token) throw new Error('expected a claim')
    return fenceGameStart(db.client, 'ABCD', claim.token)
  }
  const seed = (client: SupabaseClient) => client.from('rounds').insert({ round_number: 1 })
  const activate = (client: SupabaseClient) => client.from('games').update({ status: 'active' }).eq('id', 'ABCD')

  it('cannot seed or activate once a second start has taken over its stale claim', async () => {
    const db = memoryDb()
    const first = await claimed(db)
    // The first start stalls past the window without refreshing (a frozen worker): no timers run.
    vi.setSystemTime(Date.now() + START_CLAIM_TTL_MS + 1000)
    const second = await claimed(db)

    await seed(second.client)
    // The first start resumes: it must not insert a second set of rounds ...
    await expect(seed(first.client)).rejects.toBeInstanceOf(StartClaimLostError)
    // ... nor flip the game, while the owner can.
    await expect(activate(first.client)).rejects.toBeInstanceOf(StartClaimLostError)
    await activate(second.client)

    expect(db.tables.rounds).toHaveLength(1)
    expect(db.tables.games[0].status).toBe('active')
    first.stop()
    second.stop()
  })

  it('refuses the takeover while the first start is alive and heartbeating', async () => {
    const db = memoryDb()
    const first = await claimed(db)
    // A slow (not dead) start: three minutes pass, the heartbeat keeps the claim fresh.
    for (let t = 0; t < 3 * 60_000; t += START_CLAIM_HEARTBEAT_MS)
      await vi.advanceTimersByTimeAsync(START_CLAIM_HEARTBEAT_MS)
    await expect(claimGameStart(db.client, 'ABCD')).resolves.toEqual({ ok: false })

    await seed(first.client)
    await activate(first.client)
    expect(db.tables.rounds).toHaveLength(1)
    expect(db.tables.games[0].status).toBe('active')
    first.stop()
  })

  it('stops the heartbeat when the start ends', async () => {
    const db = memoryDb()
    const first = await claimed(db)
    first.stop()
    vi.setSystemTime(Date.now() + START_CLAIM_TTL_MS + 1000)
    await vi.advanceTimersByTimeAsync(START_CLAIM_HEARTBEAT_MS * 2)
    await expect(claimGameStart(db.client, 'ABCD')).resolves.toMatchObject({ ok: true })
  })
})
