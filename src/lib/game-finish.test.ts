import { describe, it, expect, vi, beforeEach } from 'vitest'

const award = vi.hoisted(() => vi.fn())
vi.mock('@/lib/room-points', () => ({ awardRoomGamePoints: award }))

// The head-to-head resolver has its own concerns and DB access; stub it so these
// tests isolate markGameFinished's own transition/award behavior.
const resolveH2H = vi.hoisted(() => vi.fn())
vi.mock('@/lib/tournament-h2h', () => ({ resolveHeadToHeadMatch: resolveH2H }))

// Likewise the school (class-ladder) resolver — stubbed so these tests isolate
// markGameFinished's own transition/award behavior.
const resolveSchool = vi.hoisted(() => vi.fn())
vi.mock('@/lib/tournament-school', () => ({ resolveSchoolMatch: resolveSchool }))

// And the Scrabble-knockout room resolver, same reason.
const resolveKnockout = vi.hoisted(() => vi.fn())
vi.mock('@/lib/tournament-scoring', () => ({ resolveKnockoutGroupRoom: resolveKnockout }))

// The trophy snapshot reads several tables of its own. Stubbed for the same reason as the
// resolvers above: these tests are about the finish TRANSITION, and its reads would otherwise
// show up in this file's shared call recorder as if the transition had made them.
const recordFacts = vi.hoisted(() => vi.fn())
vi.mock('@/lib/trophies/round-facts', () => ({ recordRoundFacts: recordFacts }))

import { markGameFinished, recoverAllFinishBookkeeping, recoverFinishBookkeeping } from './game-finish'

// Minimal Supabase stand-in: the games update builder is chainable and awaitable,
// resolving to the rows the (optional) CAS `.select()` would return.
function makeSupabase(rows: unknown[] | null, error: unknown = null) {
  const calls = { eqs: [] as Array<[string, unknown]>, selected: false }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b: any = {}
  b.update = () => b
  b.eq = (col: string, val: unknown) => {
    calls.eqs.push([col, val])
    return b
  }
  b.is = (col: string, val: unknown) => {
    calls.eqs.push([col, val])
    return b
  }
  b.select = () => {
    calls.selected = true
    return b
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  b.then = (resolve: any, reject: any) => Promise.resolve({ data: rows, error }).then(resolve, reject)
  return { supabase: { from: () => b } as never, calls }
}

beforeEach(() => {
  award.mockReset()
  resolveH2H.mockReset()
  resolveSchool.mockReset()
  resolveKnockout.mockReset()
  recordFacts.mockReset()
})

describe('markGameFinished', () => {
  it('binds the finish to the inspected session when onlySessionStartedAt is given', async () => {
    const { supabase, calls } = makeSupabase([{ id: 'GAME' }])
    await markGameFinished(supabase, 'GAME', undefined, { onlyIfActive: true, onlySessionStartedAt: 'T1' })
    expect(calls.eqs).toContainEqual(['session_started_at', 'T1'])
    expect(calls.eqs).toContainEqual(['status', 'active'])
  })

  it('with a roundGuard, flips via the RPC and only awards when the round still matched', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: false, error: null })
    const supabase = { rpc, from: vi.fn() } as never
    const guard = { rpc: 'rummy_finish_game_for_session', params: { p_session_id: 's1' } }

    const first = await markGameFinished(supabase, 'GAME', '2026-01-01T00:00:00.000Z', {
      onlyIfActive: true,
      roundGuard: guard,
    })
    expect(first.won).toBe(true)
    expect(rpc).toHaveBeenCalledWith('rummy_finish_game_for_session', {
      p_game_id: 'GAME',
      p_finished_at: '2026-01-01T00:00:00.000Z',
      p_session_id: 's1',
    })
    expect(award).toHaveBeenCalledTimes(1)

    const stale = await markGameFinished(supabase, 'GAME', undefined, { onlyIfActive: true, roundGuard: guard })
    expect(stale.won).toBe(false)
    expect(stale.error).toBeNull()
    expect(award).toHaveBeenCalledTimes(1)
  })

  it('guards the active→finished transition and awards points for the winner', async () => {
    const { supabase, calls } = makeSupabase([{ id: 'GAME' }])
    const res = await markGameFinished(supabase, 'GAME', undefined, { onlyIfActive: true })
    expect(res.error).toBeNull()
    expect(res.won).toBe(true)
    expect(calls.eqs).toContainEqual(['status', 'active'])
    expect(calls.selected).toBe(true)
    expect(award).toHaveBeenCalledTimes(1)
  })

  it('does not award when a concurrent finisher already won the CAS (no rows affected)', async () => {
    const { supabase } = makeSupabase([])
    const res = await markGameFinished(supabase, 'GAME', undefined, { onlyIfActive: true })
    expect(award).not.toHaveBeenCalled()
    // The loser must be able to TELL it lost: error is null either way, so callers that
    // only inspect `error` would treat this as their own successful finish.
    expect(res.error).toBeNull()
    expect(res.won).toBe(false)
  })

  it('awards unconditionally when onlyIfActive is not set (unchanged default)', async () => {
    const { supabase, calls } = makeSupabase(null)
    const res = await markGameFinished(supabase, 'GAME')
    expect(calls.eqs).not.toContainEqual(['status', 'active'])
    expect(calls.selected).toBe(false)
    expect(award).toHaveBeenCalledTimes(1)
    // No CAS was attempted, so every unguarded caller keeps reading a win.
    expect(res.won).toBe(true)
  })
})

describe('trackBookkeeping — durable, recoverable post-finish bookkeeping', () => {
  // Captures the games update payload and answers the three lease RPCs.
  function makeTracked(rpcs: Record<string, unknown>, rows: unknown[] = [{ id: 'GAME' }]) {
    const payloads: Array<Record<string, unknown>> = []
    const inFilters: Array<[string, unknown[]]> = []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b: any = {}
    b.update = (v: Record<string, unknown>) => {
      payloads.push(v)
      return b
    }
    b.eq = () => b
    b.in = (col: string, vals: unknown[]) => {
      inFilters.push([col, vals])
      return b
    }
    b.select = () => b
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    b.then = (resolve: any, reject: any) => Promise.resolve({ data: rows, error: null }).then(resolve, reject)
    const rpcCalls: Array<[string, Record<string, unknown>]> = []
    const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push([fn, args])
      return { data: fn === 'renew_finish_bookkeeping' ? (rpcs[fn] ?? 'renewed') : rpcs[fn], error: null }
    })
    return { supabase: { from: () => b, rpc } as never, payloads, rpcCalls, inFilters }
  }

  it('records the marker in the SAME update that flips the game, then runs the bookkeeping under the lease', async () => {
    const { supabase, payloads, rpcCalls } = makeTracked({
      claim_finish_bookkeeping: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 },
      complete_finish_bookkeeping: 'completed',
    })
    const res = await markGameFinished(supabase, 'GAME', '2026-01-01T00:00:00.000Z', {
      onlyIfActive: true,
      trackBookkeeping: true,
    })
    expect(payloads[0]).toEqual({
      status: 'finished',
      finished_at: '2026-01-01T00:00:00.000Z',
      finish_bookkeeping: { finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 },
    })
    expect(rpcCalls.map(([fn]) => fn).filter((fn) => fn !== 'renew_finish_bookkeeping')).toEqual([
      'claim_finish_bookkeeping',
      'complete_finish_bookkeeping',
    ])
    expect(rpcCalls.filter(([fn]) => fn === 'renew_finish_bookkeeping')).toHaveLength(5) // before every step
    expect(res).toMatchObject({ won: true, bookkeeping: 'done' })
    expect(award).toHaveBeenCalledTimes(1)
  })

  it('a tracked flip without onlyIfActive is still a compare-and-set (waiting or active), so it cannot overwrite a live marker', async () => {
    const claimed = {
      claim_finish_bookkeeping: { status: 'claimed', finished_at: 'x', attempts: 0 },
      complete_finish_bookkeeping: 'completed',
    }
    const won = makeTracked(claimed)
    const first = await markGameFinished(won.supabase, 'GAME', '2026-01-01T00:00:00.000Z', { trackBookkeeping: true })
    expect(won.inFilters).toEqual([['status', ['waiting', 'active']]])
    expect(first.won).toBe(true)

    // The game was already finished (and its marker is owned by a finalizer): the flip matches no row.
    const lost = makeTracked(claimed, [])
    const second = await markGameFinished(lost.supabase, 'GAME', '2026-01-01T00:00:00.000Z', { trackBookkeeping: true })
    expect(second.won).toBe(false)
    expect(lost.rpcCalls).toEqual([]) // and it neither claims nor re-runs the bookkeeping
  })

  it('leaves untracked finishes exactly as they were: no marker, no lease RPCs', async () => {
    const { supabase, payloads, rpcCalls } = makeTracked({})
    const res = await markGameFinished(supabase, 'GAME', '2026-01-01T00:00:00.000Z', { onlyIfActive: true })
    expect(payloads[0]).toEqual({ status: 'finished', finished_at: '2026-01-01T00:00:00.000Z' })
    expect(rpcCalls).toEqual([])
    expect(res.bookkeeping).toBeUndefined()
  })

  it('a lost flip runs no bookkeeping (the winner owns it)', async () => {
    const { supabase, rpcCalls } = makeTracked({}, [])
    const res = await markGameFinished(supabase, 'GAME', '2026-01-01T00:00:00.000Z', {
      onlyIfActive: true,
      trackBookkeeping: true,
    })
    expect(res.won).toBe(false)
    expect(rpcCalls).toEqual([])
    expect(award).not.toHaveBeenCalled()
  })

  it('does not run the bookkeeping when another runner holds the lease, and reports held', async () => {
    const { supabase } = makeTracked({ claim_finish_bookkeeping: { status: 'held' } })
    expect(await recoverFinishBookkeeping(supabase, 'GAME')).toEqual({ state: 'held' })
    expect(award).not.toHaveBeenCalled()
  })

  it('reports none when nothing is owed', async () => {
    const { supabase } = makeTracked({ claim_finish_bookkeeping: { status: 'none' } })
    expect(await recoverFinishBookkeeping(supabase, 'GAME')).toEqual({ state: 'none' })
  })

  it('a step that throws keeps the bookkeeping owed (fail, not complete) and a retry is reported', async () => {
    recordFacts.mockRejectedValueOnce(new Error('snapshot down'))
    const { supabase, rpcCalls } = makeTracked({
      claim_finish_bookkeeping: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 },
      fail_finish_bookkeeping: 'retry',
    })
    const res = await recoverFinishBookkeeping(supabase, 'GAME')
    expect(res.state).toBe('retry')
    expect(rpcCalls.map(([fn]) => fn).filter((fn) => fn !== 'renew_finish_bookkeeping')).toEqual([
      'claim_finish_bookkeeping',
      'fail_finish_bookkeeping',
    ])
  })

  it('reports done when the attempt cap drops the marker, so a replay is not blocked forever', async () => {
    recordFacts.mockRejectedValueOnce(new Error('snapshot down'))
    const { supabase } = makeTracked({
      claim_finish_bookkeeping: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 4 },
      fail_finish_bookkeeping: 'gave_up',
    })
    expect((await recoverFinishBookkeeping(supabase, 'GAME')).state).toBe('done')
  })

  it('a runner whose lease was taken over (not_owner) reports held, never done', async () => {
    const { supabase } = makeTracked({
      claim_finish_bookkeeping: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 },
      complete_finish_bookkeeping: 'not_owner',
    })
    expect((await recoverFinishBookkeeping(supabase, 'GAME')).state).toBe('held')
  })

  it('surfaces an RPC failure as error instead of pretending the bookkeeping is done', async () => {
    const supabase = { rpc: vi.fn(async () => ({ data: null, error: { message: 'rpc down' } })) } as never
    expect(await recoverFinishBookkeeping(supabase, 'GAME')).toEqual({ state: 'error', error: 'rpc down' })
  })

  it('keepOwed sends an unreachable attempt cap, so a permanently failing step stays owed', async () => {
    recordFacts.mockRejectedValueOnce(new Error('snapshot down'))
    const { supabase, rpcCalls } = makeTracked({
      claim_finish_bookkeeping: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 4 },
      fail_finish_bookkeeping: 'retry',
    })
    expect((await recoverFinishBookkeeping(supabase, 'GAME', { keepOwed: true })).state).toBe('retry')
    const fail = rpcCalls.find(([fn]) => fn === 'fail_finish_bookkeeping')
    expect((fail?.[1] as { p_max_attempts: number }).p_max_attempts).toBeGreaterThan(1_000_000)
  })

  it('the sweep reports recovered / pending / failed per game', async () => {
    const claims = [{ status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z' }, { status: 'held' }]
    const supabase = {
      from: () => ({
        select: () => ({
          not: () => {
            const ordered = {
              order: () => ordered,
              limit: async () => ({ data: [{ id: 'A' }, { id: 'B' }], error: null }),
            }
            return ordered
          },
        }),
      }),
      rpc: vi.fn(async (fn: string) => {
        if (fn === 'claim_finish_bookkeeping') return { data: claims.shift(), error: null }
        if (fn === 'renew_finish_bookkeeping') return { data: 'renewed', error: null }
        return { data: 'completed', error: null }
      }),
    } as never
    expect(await recoverAllFinishBookkeeping(supabase)).toEqual({ recovered: 1, pending: 1, failed: 0 })
  })

  it('the sweep rotates fairly: more failing UNO rounds than the batch never starve a newer round', async () => {
    // In-memory games table: the sweep's ordering is applied for real, markers are charged like fail_finish_bookkeeping.
    type Row = { id: string; game_type: string; finished_at: string; attempts: number }
    const rows: Row[] = Array.from({ length: 25 }, (_, i) => ({
      id: `FAIL${i}`,
      game_type: 'uno',
      finished_at: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
      attempts: 0,
    }))
    rows.push({ id: 'NEWER', game_type: 'uno', finished_at: '2026-01-02T00:00:00.000Z', attempts: 0 })
    const orders: Array<[string, unknown]> = []
    let current = ''
    const attempted: string[] = []
    const supabase = {
      from: () => {
        const sorts: Array<[string, boolean]> = []
        const b: Record<string, unknown> = {}
        b.select = () => b
        b.not = () => b
        b.order = (col: string, opts?: { ascending?: boolean }) => {
          orders.push([col, opts])
          sorts.push([col, opts?.ascending !== false])
          return b
        }
        b.limit = async (n: number) => {
          const key = (r: Row, col: string) => (col === 'finished_at' ? r.finished_at : r.attempts)
          const sorted = [...rows].sort((a, c) => {
            for (const [col] of sorts) {
              const x = key(a, col.startsWith('finish_bookkeeping') ? 'attempts' : col)
              const y = key(c, col.startsWith('finish_bookkeeping') ? 'attempts' : col)
              if (x < y) return -1
              if (x > y) return 1
            }
            return 0
          })
          return { data: sorted.slice(0, n).map(({ id, game_type }) => ({ id, game_type })), error: null }
        }
        return b
      },
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn === 'claim_finish_bookkeeping') {
          current = args.p_game_id as string
          attempted.push(current)
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z' }, error: null }
        }
        if (fn === 'renew_finish_bookkeeping') return { data: 'renewed', error: null }
        if (fn === 'fail_finish_bookkeeping') {
          rows.find((r) => r.id === args.p_game_id)!.attempts += 1
          return { data: 'retry', error: null }
        }
        if (fn === 'complete_finish_bookkeeping') {
          rows.splice(
            rows.findIndex((r) => r.id === args.p_game_id),
            1
          )
          return { data: 'completed', error: null }
        }
        return { data: null, error: null }
      }),
    } as never
    // every FAIL* round fails its points step; NEWER succeeds
    award.mockImplementation(async (_s: unknown, gameId: string) => {
      if (gameId.startsWith('FAIL')) throw new Error('scoring down')
    })
    await recoverAllFinishBookkeeping(supabase, 20)
    expect(attempted).not.toContain('NEWER') // first batch: the oldest 20, all failing
    await recoverAllFinishBookkeeping(supabase, 20)
    expect(attempted).toContain('NEWER') // second batch reaches it: failed rounds sank behind the fresh ones
    expect(rows.find((r) => r.id === 'NEWER')).toBeUndefined()
    expect(orders[0][0]).toBe('finish_bookkeeping->attempts')
    // failing UNO rounds stay owed (never given up) and every one has been tried by now
    expect(rows).toHaveLength(25)
    expect(rows.every((r) => r.attempts >= 1)).toBe(true)
  })

  it('renews the lease before every step and STOPS the moment it is no longer the owner', async () => {
    let renewals = 0
    const calls: string[] = []
    const supabase = {
      rpc: vi.fn(async (fn: string) => {
        calls.push(fn)
        if (fn === 'claim_finish_bookkeeping') {
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
        }
        if (fn === 'renew_finish_bookkeeping') {
          renewals += 1
          // Step 1 (room points) ran under our lease; before step 2 another runner has taken over.
          return { data: renewals >= 2 ? 'not_owner' : 'renewed', error: null }
        }
        return { data: 'completed', error: null }
      }),
    } as never
    const res = await recoverFinishBookkeeping(supabase, 'GAME')
    expect(res.state).toBe('held')
    expect(award).toHaveBeenCalledTimes(1) // step 1 only
    expect(recordFacts).not.toHaveBeenCalled() // the rows the new owner / a replay uses are not touched
    expect(calls).not.toContain('complete_finish_bookkeeping')
    expect(calls).not.toContain('fail_finish_bookkeeping')
  })

  it('fails closed on a renewal error: no further step starts, the lease is handed back and the error is reported', async () => {
    const calls: string[] = []
    const supabase = {
      rpc: vi.fn(async (fn: string) => {
        calls.push(fn)
        if (fn === 'claim_finish_bookkeeping') {
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
        }
        if (fn === 'renew_finish_bookkeeping') return { data: null, error: { message: 'blip' } }
        if (fn === 'release_finish_bookkeeping') return { data: 'released', error: null }
        return { data: 'completed', error: null }
      }),
    } as never
    const res = await recoverFinishBookkeeping(supabase, 'GAME')
    // a renewal DATABASE error is reported (the start route answers 500), not hidden behind a retryable state
    expect(res).toEqual({ state: 'error', error: 'blip' })
    expect(award).not.toHaveBeenCalled() // we could not prove ownership, so not even the first step ran
    expect(recordFacts).not.toHaveBeenCalled()
    expect(calls).toContain('release_finish_bookkeeping') // handed back...
    expect(calls).not.toContain('fail_finish_bookkeeping') // ...WITHOUT counting an attempt
    expect(calls).not.toContain('complete_finish_bookkeeping')
  })

  it('counts a step that FAILED before a renewal error cut the run short (so the attempt cap is still reachable)', async () => {
    award.mockRejectedValueOnce(new Error('room points down')) // step 1 fails
    let renewals = 0
    const calls: string[] = []
    const supabase = {
      rpc: vi.fn(async (fn: string) => {
        calls.push(fn)
        if (fn === 'claim_finish_bookkeeping') {
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 4 }, error: null }
        }
        if (fn === 'renew_finish_bookkeeping') {
          renewals += 1
          // Before step 1 the lease renews; before step 2 the renewal errors.
          return renewals >= 2 ? { data: null, error: { message: 'blip' } } : { data: 'renewed', error: null }
        }
        if (fn === 'fail_finish_bookkeeping') return { data: 'gave_up', error: null }
        return { data: 'released', error: null }
      }),
    } as never
    const res = await recoverFinishBookkeeping(supabase, 'GAME')
    expect(calls).toContain('fail_finish_bookkeeping') // the failed step counts...
    expect(calls).not.toContain('release_finish_bookkeeping') // ...it is not released as a renewal-only blip
    // the cap (attempt 5) is reached: the failure is recorded and the marker dropped (Play Again is not blocked forever), and the
    // renewal DATABASE error is still reported, so a start does not simply retry onto the next round
    expect(res).toEqual({ state: 'error', error: 'blip' })
    expect(recordFacts).not.toHaveBeenCalled() // the run still stopped at the unprovable renewal
  })

  it('a failed step followed by a renewal error charges the attempt and then SURFACES the renewal error (not a retry)', async () => {
    award.mockRejectedValueOnce(new Error('room points down'))
    let renewals = 0
    const calls: string[] = []
    const supabase = {
      rpc: vi.fn(async (fn: string) => {
        calls.push(fn)
        if (fn === 'claim_finish_bookkeeping') {
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
        }
        if (fn === 'renew_finish_bookkeeping') {
          renewals += 1
          return renewals >= 2 ? { data: null, error: { message: 'blip' } } : { data: 'renewed', error: null }
        }
        if (fn === 'fail_finish_bookkeeping') return { data: 'retry', error: null }
        return { data: 'released', error: null }
      }),
    } as never
    const res = await recoverFinishBookkeeping(supabase, 'GAME')
    expect(calls).toContain('fail_finish_bookkeeping') // the attempt is still charged
    expect(res).toEqual({ state: 'error', error: 'blip' })
    // a takeover (not_owner) after a renewal DATABASE error still reports that error; without one it is `held`
    award.mockRejectedValueOnce(new Error('room points down'))
    renewals = 0
    const taken = {
      rpc: vi.fn(async (fn: string) => {
        if (fn === 'claim_finish_bookkeeping')
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
        if (fn === 'renew_finish_bookkeeping') {
          renewals += 1
          return renewals >= 2 ? { data: null, error: { message: 'blip' } } : { data: 'renewed', error: null }
        }
        if (fn === 'fail_finish_bookkeeping') return { data: 'not_owner', error: null }
        return { data: 'released', error: null }
      }),
    } as never
    expect(await recoverFinishBookkeeping(taken, 'GAME')).toEqual({ state: 'error', error: 'blip' })
    award.mockRejectedValueOnce(new Error('room points down'))
    const takenPlain = {
      rpc: vi.fn(async (fn: string) => {
        if (fn === 'claim_finish_bookkeeping')
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
        if (fn === 'renew_finish_bookkeeping') return { data: 'renewed', error: null }
        if (fn === 'fail_finish_bookkeeping') return { data: 'not_owner', error: null }
        return { data: 'released', error: null }
      }),
    } as never
    expect(await recoverFinishBookkeeping(takenPlain, 'GAME')).toEqual({ state: 'held' })
    // a plain step failure with NO renewal error stays a retry
    award.mockRejectedValueOnce(new Error('room points down'))
    const plain = {
      rpc: vi.fn(async (fn: string) => {
        if (fn === 'claim_finish_bookkeeping')
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
        if (fn === 'renew_finish_bookkeeping') return { data: 'renewed', error: null }
        if (fn === 'fail_finish_bookkeeping') return { data: 'retry', error: null }
        return { data: 'released', error: null }
      }),
    } as never
    expect((await recoverFinishBookkeeping(plain, 'GAME')).state).toBe('retry')
  })

  it('stops when the marker is already gone (none): the new owner finished and a replay may reuse the game id', async () => {
    let renewals = 0
    const calls: string[] = []
    const supabase = {
      rpc: vi.fn(async (fn: string) => {
        calls.push(fn)
        if (fn === 'claim_finish_bookkeeping') {
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
        }
        if (fn === 'renew_finish_bookkeeping') {
          renewals += 1
          return { data: renewals >= 2 ? 'none' : 'renewed', error: null }
        }
        return { data: 'completed', error: null }
      }),
    } as never
    expect((await recoverFinishBookkeeping(supabase, 'GAME')).state).toBe('held')
    expect(award).toHaveBeenCalledTimes(1)
    expect(recordFacts).not.toHaveBeenCalled()
    expect(calls).not.toContain('complete_finish_bookkeeping')
    expect(calls).not.toContain('fail_finish_bookkeeping')
  })

  function makeLeased(claimed = true) {
    const calls: string[] = []
    const owners: unknown[] = []
    const supabase = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        calls.push(fn)
        if (fn === 'claim_finish_bookkeeping') {
          owners.push(args.p_owner)
          return claimed
            ? { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
            : { data: { status: 'none' }, error: null }
        }
        if (fn === 'renew_finish_bookkeeping') return { data: 'renewed', error: null }
        return { data: 'completed', error: null }
      }),
    } as never
    return { supabase, calls, owners }
  }

  it('hands the claimed lease owner to the shared writers so their writes can be fenced', async () => {
    const { supabase, owners } = makeLeased()
    const res = await recoverFinishBookkeeping(supabase, 'GAME')
    expect(res.state).toBe('done')
    expect(owners).toHaveLength(1)
    expect(award).toHaveBeenCalledWith(supabase, 'GAME', owners[0])
    expect(recordFacts).toHaveBeenCalledWith(supabase, 'GAME', '2026-01-01T00:00:00.000Z', owners[0])
  })

  it('a fenced room-points write rejected as lost_lease stops the run and reports held (no complete, no fail)', async () => {
    award.mockResolvedValue('lost_lease')
    const { supabase, calls } = makeLeased()
    const res = await recoverFinishBookkeeping(supabase, 'GAME')
    expect(res.state).toBe('held')
    expect(recordFacts).not.toHaveBeenCalled()
    expect(resolveH2H).not.toHaveBeenCalled()
    expect(calls).not.toContain('complete_finish_bookkeeping')
    expect(calls).not.toContain('fail_finish_bookkeeping')
  })

  it('a fenced round-facts write rejected as lost_lease stops before the tournament steps', async () => {
    award.mockResolvedValue('done')
    recordFacts.mockResolvedValue('lost_lease')
    const { supabase, calls } = makeLeased()
    const res = await recoverFinishBookkeeping(supabase, 'GAME')
    expect(res.state).toBe('held')
    expect(resolveH2H).not.toHaveBeenCalled()
    expect(resolveSchool).not.toHaveBeenCalled()
    expect(resolveKnockout).not.toHaveBeenCalled()
    expect(calls).not.toContain('complete_finish_bookkeeping')
    expect(calls).not.toContain('fail_finish_bookkeeping')
  })
})
