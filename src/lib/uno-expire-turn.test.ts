import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { processUnoExpireTurn } from './uno'

/**
 * Table-keyed read stub: each `from(table)` call takes the next scripted answer of that table (the last one repeats).
 * A scripted answer may run a side effect (advance the clock) while "the read is in flight".
 */
function makeSupabase(script: Record<string, Array<() => unknown>>) {
  const reads: Record<string, number> = {}
  return {
    from(table: string) {
      const i = reads[table] ?? 0
      reads[table] = i + 1
      const answers = script[table] ?? [() => ({ data: [], error: null })]
      const answer = answers[Math.min(i, answers.length - 1)]
      const chain: Record<string, unknown> = {}
      const resolve = async () => answer()
      for (const m of ['select', 'eq', 'order']) chain[m] = () => chain
      chain.maybeSingle = resolve
      chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => resolve().then(ok, bad)
      return chain
    },
    rpc: async () => ({ data: null, error: null }),
  } as never
}

const NOW = new Date('2026-06-01T12:00:00.000Z')
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString()

const session = (over: Record<string, unknown>) => ({
  game_id: 'G',
  phase: 'choose_color',
  turn_order: ['p1', 'p2'],
  current_turn_index: 0,
  direction: 1,
  updated_at: 'v1',
  turn_deadline_at: iso(-1000),
  ...over,
})

describe('processUnoExpireTurn: a replacement turn that becomes overdue while the answer is prepared', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())

  const run = (third?: unknown, afterStale: Array<() => unknown> = []) =>
    processUnoExpireTurn(
      makeSupabase({
        // read 1: the overdue turn; read 2: the delegated action's reload (another version = stale); read 3: the replacement
        uno_sessions: [
          () => ({ data: session({}), error: null }),
          () => ({ data: session({ updated_at: 'v2', turn_deadline_at: iso(5000) }), error: null }),
          () => third ?? { data: { phase: 'choose_color', turn_deadline_at: iso(5000) }, error: null },
          ...afterStale,
        ],
        uno_player_hands: [
          () => ({
            data: [{ player_id: 'p1', cards: [{ id: 'c1', kind: 'number', color: 'red', value: 1 }] }],
            error: null,
          }),
        ],
        players: [() => ({ data: [{ id: 'p1', name: 'A' }], error: null })],
        games: [
          // loadGameState reads (expire + the action's own): no whole-game timer
          () => ({ data: { timer_seconds: 30, game_duration_seconds: 0, session_started_at: null }, error: null }),
          () => ({ data: { timer_seconds: 30, game_duration_seconds: 0, session_started_at: null }, error: null }),
          // the stale branch's games read: the replacement deadline (+5s) passes while it is in flight
          () => {
            vi.setSystemTime(new Date(NOW.getTime() + 6000))
            return { data: { session_started_at: null, game_duration_seconds: 0 }, error: null }
          },
        ],
      }),
      'G'
    )

  it('is a conflict (the timer retries), not idle', async () => {
    expect(await run()).toEqual({ skipped: true, conflict: true })
  })

  // The pause of a Team-Up leave decision carries no deadline: the decider resuming play during the games read sets one, and
  // it can already be overdue when the answer is given. The answer re-reads the row; the earlier snapshot is not enough.
  const paused = { data: { phase: 'team_leave_decision', turn_deadline_at: null }, error: null }

  it('a Team-Up pause resumed with an already overdue deadline during the games read is a conflict, not idle', async () => {
    const resumed = { data: { phase: 'choose_color', turn_deadline_at: iso(-1) }, error: null }
    expect(await run(paused, [() => resumed])).toEqual({ skipped: true, conflict: true })
  })

  it('stays idle while the Team-Up pause is still running, and a session cleared meanwhile is a conflict', async () => {
    expect(await run(paused, [() => paused])).toEqual({ skipped: true })
    expect(await run(paused, [() => ({ data: null, error: null })])).toEqual({ skipped: true, conflict: true })
  })
})

/** Counting stub: sessions are answered by a function of the read index, rpc calls are recorded. */
function makeCounting(opts: {
  sessionAt: (i: number) => Record<string, unknown> | null
  games?: Array<() => unknown>
  rpcAnswer?: unknown
  /** hand rows (default: only p1 holds a card) */
  hands?: unknown[]
  /** per-call rpc answer (call index), when a test needs the first claim to lose */
  rpcAt?: (i: number) => unknown
  /** runs while the n-th (0-based) uno_sessions read is in flight */
  onSessionRead?: (n: number) => void
}) {
  const rpcs: string[] = []
  const rpcArgs: Record<string, unknown>[] = []
  let sessionReads = 0
  const games = opts.games ?? [
    () => ({ data: { timer_seconds: 30, game_duration_seconds: 0, session_started_at: null }, error: null }),
  ]
  let gameReads = 0
  const base = makeSupabase({
    uno_player_hands: [
      () => ({
        data: opts.hands ?? [{ player_id: 'p1', cards: [{ id: 'c1', kind: 'number', color: 'red', value: 1 }] }],
        error: null,
      }),
    ],
    players: [
      () => ({
        data: [
          { id: 'p1', name: 'A' },
          { id: 'p2', name: 'B' },
        ],
        error: null,
      }),
    ],
  }) as unknown as { from: (t: string) => unknown }
  const client = {
    from(table: string) {
      if (table === 'uno_sessions') {
        const i = sessionReads++
        opts.onSessionRead?.(i)
        const row = opts.sessionAt(i)
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'order']) chain[m] = () => chain
        chain.maybeSingle = async () => ({ data: row, error: null })
        return chain
      }
      if (table === 'games') {
        const answer = games[Math.min(gameReads++, games.length - 1)]!
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'order']) chain[m] = () => chain
        chain.maybeSingle = async () => answer()
        chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
          Promise.resolve(answer()).then(ok, bad)
        return chain
      }
      return base.from(table)
    },
    rpc: async (name: string, args?: Record<string, unknown>) => {
      const i = rpcs.length
      rpcs.push(name)
      rpcArgs.push(args ?? {})
      return { data: opts.rpcAt?.(i) ?? opts.rpcAnswer ?? { status: 'applied' }, error: null }
    },
  } as never
  return { client, rpcs, rpcArgs, sessionReads: () => sessionReads }
}

describe('processUnoExpireTurn: a deadline-preserving UNO call must not strand an overdue turn', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())

  const D = iso(-1000)
  // attempt k reads the session three times: the expiry's own load (version k), the action's reload (k+1, the UNO call landed
  // in between) and the stale branch's check (k+1): same seat, same deadline, still overdue.
  const bumped = (i: number) =>
    session({ updated_at: `v${i % 3 === 0 ? Math.floor(i / 3) : Math.floor(i / 3) + 1}`, turn_deadline_at: D })

  it('retries the expiry itself: the second internal attempt (re-observing the same turn and deadline) plays it', async () => {
    const { client, rpcs } = makeCounting({
      sessionAt: (i) => (i < 3 ? bumped(i) : session({ updated_at: 'v1', turn_deadline_at: D })),
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({})
    expect(rpcs).toEqual(['apply_uno_move'])
  })

  it('a session cleared by Play Again before the retry reads it is a conflict, not "Session not found"; an initial request with no session keeps the refusal', async () => {
    const { client, rpcs } = makeCounting({ sessionAt: (i) => (i < 3 ? bumped(i) : null) })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({ skipped: true, conflict: true })
    expect(rpcs).toEqual([])
    expect(await processUnoExpireTurn(makeCounting({ sessionAt: () => null }).client, 'G')).toEqual({
      error: 'Session not found',
    })
  })

  it('does not retry onto a turn that moved on: a replacement seat that is not due is idle', async () => {
    const { client, rpcs } = makeCounting({
      sessionAt: (i) =>
        i === 0 ? session({}) : session({ updated_at: 'v2', current_turn_index: 1, turn_deadline_at: iso(5000) }),
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({ skipped: true })
    expect(rpcs).toEqual([])
  })

  it('keeps the ORIGINAL turn identity across an idle retry: a replacement seat that is overdue by the third attempt is a conflict, never played', async () => {
    // B's deadline never changes: it is simply not due yet at the time attempt 2 reads it, and the fake clock passes it during the
    // answer-time read (read 4), so attempt 3 (read 6) reads the SAME seat and deadline as overdue.
    const B = () => session({ updated_at: 'v9', current_turn_index: 1, turn_deadline_at: iso(2000) })
    const { client, rpcs, sessionReads } = makeCounting({
      // attempt 1 (reads 0-2): A overdue, an UNO call bumps the version -> retry for A. Attempt 2 (read 3): A acted and B is not yet due
      // -> idle (reads 4-5 are its answer-time checks, the clock passes B's deadline at read 4) -> attempt 3 (read 6): B overdue, A's identity applies
      sessionAt: (i) => {
        if (i === 4) vi.setSystemTime(new Date(NOW.getTime() + 3000))
        return i < 3 ? bumped(i) : B()
      },
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({ skipped: true, conflict: true })
    // the third attempt did read B (overdue by then) ...
    expect(sessionReads()).toBeGreaterThanOrEqual(7)
    // ... and played nothing for it
    expect(rpcs).toEqual([])
  })

  it('keeps the ORIGINAL turn identity when the first attempt ends idle (no version-only retry in between): a replacement that is overdue by the reread is a conflict, never played', async () => {
    // attempt 1: A overdue (read 0); the delegated action reloads B (not due until 2s, read 1) and the answer-time checks (reads 2-5)
    // find B not due -> idle; the clock passes B's deadline at read 5 (the outer loop's last reread), so attempt 2 reads B overdue
    const B = () => session({ updated_at: 'v2', current_turn_index: 1, turn_deadline_at: iso(2000) })
    const both = [
      { player_id: 'p1', cards: [{ id: 'c1', kind: 'number', color: 'red', value: 1 }] },
      { player_id: 'p2', cards: [{ id: 'c2', kind: 'number', color: 'red', value: 2 }] },
    ]
    let advanced = false
    const { client, rpcs, sessionReads } = makeCounting({
      hands: both,
      sessionAt: (i) => {
        if (i === 5) {
          advanced = true
          vi.setSystemTime(new Date(NOW.getTime() + 3000))
        }
        return i === 0 ? session({}) : B()
      },
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({ skipped: true, conflict: true })
    // the conflict comes from the RETRY: the clock moved at read 5 and the next attempt read B (read 6) after its deadline
    expect(advanced).toBe(true)
    expect(sessionReads()).toBeGreaterThanOrEqual(7)
    expect(rpcs).toEqual([])
  })

  it('stays a conflict once the attempts are exhausted (bounded, never a loop)', async () => {
    const { client, rpcs, sessionReads } = makeCounting({ sessionAt: bumped })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({ skipped: true, conflict: true })
    expect(rpcs).toEqual([])
    expect(sessionReads()).toBe(9)
  })
})

describe('processUnoExpireTurn: no idle answer for a round past its game deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())

  // the game timer runs out +1s from now; the turn deadline is later, so the round looks "not due"/idle until the clock moves
  const gameEndsSoon = {
    timer_seconds: 30,
    game_duration_seconds: 60,
    session_started_at: new Date(NOW.getTime() - 59_000).toISOString(),
  }

  it('a not-yet-due turn whose game deadline passes before the answer is finished by a second attempt, not idle', async () => {
    const { client, rpcs, sessionReads } = makeCounting({
      sessionAt: () => session({ turn_deadline_at: iso(60_000) }),
      // the second attempt finishes the round through the finish RPC, which answers a committed finish
      rpcAnswer: { status: 'finished' },
      games: [
        () => ({ data: gameEndsSoon, error: null }),
        // the answer-time game read: the clock has moved past the game deadline
        () => {
          vi.setSystemTime(new Date(NOW.getTime() + 2000))
          return { data: gameEndsSoon, error: null }
        },
        () => ({ data: gameEndsSoon, error: null }),
      ],
    })
    const result = await processUnoExpireTurn(client, 'G')
    expect(sessionReads()).toBeGreaterThan(2)
    expect(rpcs).toEqual(['finish_uno_session'])
    expect(result).toEqual({})
  })

  it('a game deadline that runs out during the final session read is not idle (the turn deadline is later)', async () => {
    const { client, rpcs } = makeCounting({
      sessionAt: () => session({ turn_deadline_at: iso(60_000) }),
      rpcAnswer: { status: 'finished' },
      games: [
        () => ({ data: gameEndsSoon, error: null }),
        () => ({ data: gameEndsSoon, error: null }),
        () => ({ data: gameEndsSoon, error: null }),
      ],
      // the clock passes the game deadline while the last session read is in flight
      onSessionRead: (n: number) => {
        if (n === 2) vi.setSystemTime(new Date(NOW.getTime() + 2000))
      },
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({})
    expect(rpcs).toEqual(['finish_uno_session'])
  })

  it('a finished round stays idle even when its game deadline has passed', async () => {
    const { client, rpcs } = makeCounting({
      sessionAt: () => session({ phase: 'finished' }),
      games: [() => ({ data: { ...gameEndsSoon, session_started_at: iso(-120_000) }, error: null })],
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({ skipped: true })
    expect(rpcs).toEqual([])
  })
})

describe('processUnoExpireTurn: a lost claim and a late-overdue idle answer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())

  const D = iso(-1000)

  // the claim is lost to a deadline-preserving write that commits between the action's read and its write: the version moves
  // on (v2) but the SAME seat stays on turn with the SAME overdue deadline. No stale marker is involved: it is a plain lost claim.
  const lostThenWon = (i: number) => (i === 0 ? { status: 'lost' } : { status: 'applied' })

  it('a lost claim that leaves the same turn overdue is retried here, not handed to the next poke', async () => {
    const { client, rpcs, rpcArgs } = makeCounting({
      sessionAt: (i) =>
        i < 2 ? session({ updated_at: 'v1', turn_deadline_at: D }) : session({ updated_at: 'v2', turn_deadline_at: D }),
      rpcAt: lostThenWon,
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({})
    expect(rpcs).toEqual(['apply_uno_move', 'apply_uno_move'])
    // the retry claims the version it re-read: a stale 'v1' would be refused by the database
    expect(rpcArgs.map((a) => a.p_expected_updated_at)).toEqual(['v1', 'v2'])
  })

  // a standard leave leaves the turn on a handless seat: the expiry hands it to the next seat with a plain session write
  it('a lost handoff claim for a handless seat that stays overdue is retried here, not left for the next poke', async () => {
    const { client, rpcs, rpcArgs } = makeCounting({
      hands: [{ player_id: 'p2', cards: [{ id: 'c2', kind: 'number', color: 'red', value: 2 }] }],
      sessionAt: (i) => session({ phase: 'playing', updated_at: i === 0 ? 'v1' : 'v2', turn_deadline_at: D }),
      rpcAt: lostThenWon,
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({})
    expect(rpcs).toEqual(['apply_uno_move', 'apply_uno_move'])
    // the retry claims the version it re-read: a stale 'v1' would be refused by the database
    expect(rpcArgs.map((a) => a.p_expected_updated_at)).toEqual(['v1', 'v2'])
    // ... and the retry still hands the turn to p2 (the real RPC accepts an unchanged turn when no cards are written)
    expect((rpcArgs[1].p_session_patch as Record<string, unknown>).current_turn_index).toBe(1)
    // ... with a fresh timer: without it the database would hand p2 the turn on p1's already-expired deadline
    expect(rpcArgs[1].p_restart_turn_timer).toBe(true)
  })

  it('a lost claim onto a turn that moved on keeps its conflict answer (no retry)', async () => {
    const { client, rpcs } = makeCounting({
      sessionAt: (i) =>
        i < 2
          ? session({ updated_at: 'v1', turn_deadline_at: D })
          : session({ updated_at: 'v2', current_turn_index: 1, turn_deadline_at: iso(5000) }),
      rpcAt: lostThenWon,
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({ skipped: true, conflict: true })
    expect(rpcs).toEqual(['apply_uno_move'])
  })

  it('a lost claim stays a conflict once the attempts are exhausted', async () => {
    const { client, rpcs } = makeCounting({
      // Attempt k reads v for the expiry load and the delegate reload, then v+1 at the post-loss reread (same seat, same deadline).
      sessionAt: (i) => session({ updated_at: `v${Math.floor(i / 3) + (i % 3 === 2 ? 1 : 0)}`, turn_deadline_at: D }),
      rpcAt: () => ({ status: 'lost' }),
    })
    const result = await processUnoExpireTurn(client, 'G')
    expect(result).toEqual({ skipped: true, conflict: true })
    expect(rpcs).toEqual(['apply_uno_move', 'apply_uno_move', 'apply_uno_move'])
  })

  it('an idle answer is decided from the LAST read: a turn that became overdue during the answer reads is expired, not idle', async () => {
    const { client, rpcs } = makeCounting({
      // the turn is not due (+5s) at the attempt's own check; the clock passes it while the answer's reads are in flight
      sessionAt: () => session({ turn_deadline_at: iso(5000) }),
      games: [
        () => ({ data: { timer_seconds: 30, game_duration_seconds: 0, session_started_at: null }, error: null }),
        () => {
          vi.setSystemTime(new Date(NOW.getTime() + 6000))
          return { data: { timer_seconds: 30, game_duration_seconds: 0, session_started_at: null }, error: null }
        },
      ],
    })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({})
    expect(rpcs).toEqual(['apply_uno_move'])
  })

  it('a turn that is still not due at the last read stays idle', async () => {
    const { client, rpcs } = makeCounting({ sessionAt: () => session({ turn_deadline_at: iso(60_000) }) })
    expect(await processUnoExpireTurn(client, 'G')).toEqual({ skipped: true })
    expect(rpcs).toEqual([])
  })
})
