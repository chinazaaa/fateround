import { describe, it, expect } from 'vitest'
import { initializeUnoGame } from './uno'
import { INTERNAL_ERROR_MESSAGE } from './api-errors'

// Starting a round is ONE database call (`start_uno_game`): the function deals AND activates the game in a single
// transaction, so there is no half-started room to resume and no stale deal to clean up from the app. These tests pin
// the app contract: exactly one rpc carries the whole deal, no table is written by the app, and each outcome maps to the
// right result.

type Outcome = { status: string; reason?: string }
type Result = { data: unknown; error: unknown }

function makeMock(opts: { outcome?: Outcome | { rpcError: string }; gameError?: boolean; teamMode?: boolean }) {
  const ops: string[] = []
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = []
  function chain(result: Result): Promise<Result> & Record<string, unknown> {
    const p = Promise.resolve(result) as Promise<Result> & Record<string, unknown>
    p.eq = () => chain(result)
    p.select = () => chain(result)
    p.maybeSingle = () => Promise.resolve(result)
    return p
  }
  const outcome = opts.outcome ?? { status: 'started' }
  const supabase = {
    from(table: string) {
      return {
        select() {
          if (table === 'games') {
            return opts.gameError
              ? chain({ data: null, error: { message: 'boom' } })
              : chain({
                  data: { timer_seconds: 0, uno_team_mode: opts.teamMode === true, uno_mode: 'classic' },
                  error: null,
                })
          }
          if (table === 'players')
            return chain({
              data: [
                { id: 'A', name: 'A' },
                { id: 'B', name: 'B' },
              ],
              error: null,
            })
          return chain({ data: null, error: null })
        },
        insert() {
          ops.push(`${table}:insert`)
          return chain({ data: null, error: null })
        },
        update() {
          ops.push(`${table}:update`)
          return chain({ data: null, error: null })
        },
        delete() {
          ops.push(`${table}:delete`)
          return chain({ data: null, error: null })
        },
      }
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args })
      if ('rpcError' in outcome) return Promise.resolve({ data: null, error: { message: outcome.rpcError } })
      return Promise.resolve({ data: outcome, error: null })
    },
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { supabase: supabase as any, ops, rpcCalls }
}

describe('initializeUnoGame — one transactional start', () => {
  it('sends the whole deal (session row + every hand) in a single start_uno_game call and writes no table itself', async () => {
    const { supabase, ops, rpcCalls } = makeMock({})
    expect(await initializeUnoGame(supabase, 'G', ['A', 'B'])).toEqual({})
    expect(ops).toEqual([])
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0].name).toBe('start_uno_game')
    const session = rpcCalls[0].args.p_session_row as Record<string, unknown>
    const hands = rpcCalls[0].args.p_hand_rows as { player_id: string; cards: unknown[]; player_order: number }[]
    expect(session.phase).toBe('playing')
    expect(session).not.toHaveProperty('game_id')
    expect([...(session.turn_order as string[])].sort()).toEqual(['A', 'B'])
    expect(hands.map((h) => h.player_id).sort()).toEqual(['A', 'B'])
    expect(hands.every((h) => h.cards.length === 7)).toBe(true)
    // each hand's player_order is ITS seat index in turn_order (either shuffled order is valid)
    for (const h of hands) expect(h.player_order).toBe((session.turn_order as string[]).indexOf(h.player_id))
    // the hands are dealt in turn order: the seat at index i holds hand row i
    expect(hands.map((h) => h.player_id)).toEqual(session.turn_order)
  })

  it('a start on a game that is no longer waiting (another start won) is refused and deals nothing itself', async () => {
    const { supabase, ops } = makeMock({ outcome: { status: 'not_waiting' } })
    expect(await initializeUnoGame(supabase, 'G', ['A', 'B'])).toEqual({
      error: 'Game already in progress',
      conflict: true,
    })
    expect(ops).toEqual([])
  })

  it('a player who joined after the roster was read is reported (nothing was started), not an internal error', async () => {
    const { supabase } = makeMock({ outcome: { status: 'invalid', reason: 'roster_changed' } })
    expect(await initializeUnoGame(supabase, 'G', ['A', 'B'])).toEqual({
      error: 'The player list changed — please start again.',
      conflict: true,
    })
  })

  it('settings that changed after they were read are reported (nothing was started)', async () => {
    const { supabase } = makeMock({ outcome: { status: 'settings_changed' } })
    expect(await initializeUnoGame(supabase, 'G', ['A', 'B'])).toEqual({
      error: 'Game settings changed — please start again.',
      conflict: true,
    })
  })

  it('sends the mode and team mode the deck and seating were built from, and refuses to start while bookkeeping is owed', async () => {
    const { supabase, rpcCalls } = makeMock({ outcome: { status: 'bookkeeping_pending' } })
    expect((await initializeUnoGame(supabase, 'G', ['A', 'B'])).error).toMatch(/still being finalised/)
    expect(rpcCalls[0].args).toMatchObject({ p_uno_mode: 'classic', p_team_mode: false })
  })

  it('the deal is bound to the counter of the snapshot that authorized the start, not to a later settings read', async () => {
    const { supabase, rpcCalls } = makeMock({})
    await initializeUnoGame(supabase, 'G', ['A', 'B'], { sessionsPlayed: 7 })
    expect(rpcCalls[0].args.p_sessions_played).toBe(7)
    const mapped = makeMock({ outcome: { status: 'round_changed' } })
    expect(await initializeUnoGame(mapped.supabase, 'G', ['A', 'B'], { sessionsPlayed: 7 })).toEqual({
      error: 'The game changed — please start again.',
      conflict: true,
    })
  })

  it('a seat whose player left the lobby is the same retryable roster conflict as a join (nothing was started)', async () => {
    // start_uno_game answers invalid/roster_changed when a well-formed player id no longer belongs to a seated player
    const { supabase } = makeMock({ outcome: { status: 'invalid', reason: 'roster_changed' } })
    expect(await initializeUnoGame(supabase, 'G', ['A', 'B'])).toEqual({
      error: 'The player list changed — please start again.',
      conflict: true,
    })
  })

  it('a malformed hand row is an internal error, not a roster conflict', async () => {
    const { supabase } = makeMock({ outcome: { status: 'invalid', reason: 'hand_row' } })
    const result = await initializeUnoGame(supabase, 'G', ['A', 'B'])
    expect(result.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(result.conflict).toBeFalsy()
  })

  it('a bookkeeping recovery that fails with a database error is an internal error, not a retryable conflict', async () => {
    const calls: string[] = []
    const supabase = {
      from: () => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () =>
            Promise.resolve({ data: { timer_seconds: 0, uno_team_mode: false, uno_mode: 'classic' }, error: null }),
          then: (resolve: (v: unknown) => unknown) => resolve({ data: [{ id: 'A', name: 'A' }], error: null }),
        }
        return chain
      },
      rpc: async (name: string) => {
        calls.push(name)
        if (name === 'claim_finish_bookkeeping') return { data: null, error: { message: 'db down' } }
        return { data: { status: 'bookkeeping_pending' }, error: null }
      },
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await initializeUnoGame(supabase as any, 'G', ['A', 'B'])
    expect(result.error).toBe(INTERNAL_ERROR_MESSAGE)
    expect(result.conflict).toBeFalsy()
    // the start is NOT retried after the failed recovery
    expect(calls).toEqual(['start_uno_game', 'claim_finish_bookkeeping'])
  })

  it('a database failure is the generic error', async () => {
    const { supabase } = makeMock({ outcome: { rpcError: 'boom' } })
    expect((await initializeUnoGame(supabase, 'G', ['A', 'B'])).error).toBe(INTERNAL_ERROR_MESSAGE)
  })

  it('a failed settings read stops the deal (never dealt as a classic game)', async () => {
    const { supabase, rpcCalls } = makeMock({ gameError: true })
    expect(await initializeUnoGame(supabase, 'G', ['A', 'B'])).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(rpcCalls).toHaveLength(0)
  })

  it('Team-Up needs exactly four players before anything is sent', async () => {
    const { supabase, rpcCalls } = makeMock({ teamMode: true })
    expect((await initializeUnoGame(supabase, 'G', ['A', 'B'])).error).toMatch(/Team-Up needs exactly/)
    expect(rpcCalls).toHaveLength(0)
  })

  it('a start that begins with bookkeeping owed recovers it and then deals and activates in the SAME request', async () => {
    // a stateful stand-in for the database: start_uno_game refuses while the marker is owed; the bookkeeping claim clears it
    let owed = true
    const calls: string[] = []
    const supabase = {
      from: () => {
        const result = { data: { timer_seconds: 0, uno_team_mode: false, uno_mode: 'classic' }, error: null }
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => Promise.resolve(result),
          then: (resolve: (v: unknown) => unknown) => resolve({ data: [{ id: 'A', name: 'A' }], error: null }),
        }
        return chain
      },
      rpc: async (name: string) => {
        calls.push(name)
        // the lease is claimed and the job runs; the marker clears only when its COMPLETION is observed
        if (name === 'claim_finish_bookkeeping')
          return { data: { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }, error: null }
        if (name === 'renew_finish_bookkeeping') return { data: 'renewed', error: null }
        if (name === 'complete_finish_bookkeeping') {
          owed = false
          return { data: 'completed', error: null }
        }
        return { data: { status: owed ? 'bookkeeping_pending' : 'started' }, error: null }
      },
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await initializeUnoGame(supabase as any, 'G', ['A', 'B'])).toEqual({})
    // the second start happens AFTER the claimed job completed
    expect(calls.filter((c) => c !== 'renew_finish_bookkeeping')).toEqual([
      'start_uno_game',
      'claim_finish_bookkeeping',
      'complete_finish_bookkeeping',
      'start_uno_game',
    ])
  })
})
