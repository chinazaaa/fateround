import { describe, it, expect, vi } from 'vitest'
import {
  clampScrabbleTimer,
  clampScrabbleGameDuration,
  clampScrabbleTimeExtension,
  clampScrabbleClockSeconds,
  parseScrabbleClockMode,
  formatScrabbleClock,
  formatScrabbleGameDuration,
  scrabbleGameSessionExpired,
  processScrabbleExpireTurn,
  processScrabblePass,
  SCRABBLE_TIMER_OPTIONS,
  SCRABBLE_GAME_DURATION_OPTIONS,
  SCRABBLE_GAME_TIME_EXTENSION_OPTIONS,
  SCRABBLE_CLOCK_OPTIONS,
  SCRABBLE_DEFAULT_CLOCK_SECONDS,
} from './scrabble'

describe('clampScrabbleTimer', () => {
  it('keeps an allowed option', () => {
    for (const opt of SCRABBLE_TIMER_OPTIONS) expect(clampScrabbleTimer(opt)).toBe(opt)
  })
  it('falls back to 0 for anything else', () => {
    expect(clampScrabbleTimer(45)).toBe(0)
    expect(clampScrabbleTimer('nonsense')).toBe(0)
    expect(clampScrabbleTimer(undefined)).toBe(0)
    expect(clampScrabbleTimer(null)).toBe(0)
  })
  it('coerces numeric strings', () => {
    expect(clampScrabbleTimer('60')).toBe(60)
  })
})

describe('clampScrabbleGameDuration', () => {
  it('keeps an allowed option', () => {
    for (const opt of SCRABBLE_GAME_DURATION_OPTIONS) expect(clampScrabbleGameDuration(opt)).toBe(opt)
  })
  it('falls back to 0 for disallowed / missing', () => {
    expect(clampScrabbleGameDuration(999)).toBe(0)
    expect(clampScrabbleGameDuration(undefined)).toBe(0)
    expect(clampScrabbleGameDuration('abc')).toBe(0)
  })
})

describe('clampScrabbleTimeExtension', () => {
  it('keeps an allowed option', () => {
    for (const opt of SCRABBLE_GAME_TIME_EXTENSION_OPTIONS) expect(clampScrabbleTimeExtension(opt)).toBe(opt)
  })
  it('falls back to 0 for disallowed / missing', () => {
    expect(clampScrabbleTimeExtension(0)).toBe(0) // 0 isn't an extension option
    expect(clampScrabbleTimeExtension(120)).toBe(0)
    expect(clampScrabbleTimeExtension(undefined)).toBe(0)
  })
})

describe('formatScrabbleGameDuration', () => {
  it('describes "no limit" for zero / negative', () => {
    expect(formatScrabbleGameDuration(0)).toBe('No limit')
    expect(formatScrabbleGameDuration(-5)).toBe('No limit')
  })
  it('formats whole hours', () => {
    expect(formatScrabbleGameDuration(3600)).toBe('1 hour')
    expect(formatScrabbleGameDuration(7200)).toBe('2 hours')
  })
  it('formats sub-hour durations in minutes', () => {
    expect(formatScrabbleGameDuration(1800)).toBe('30 minutes')
    expect(formatScrabbleGameDuration(5400)).toBe('90 minutes')
  })
})

describe('scrabbleGameSessionExpired', () => {
  it('is never expired with no limit or no start time', () => {
    expect(scrabbleGameSessionExpired(new Date().toISOString(), 0)).toBe(false)
    expect(scrabbleGameSessionExpired(new Date().toISOString(), null)).toBe(false)
    expect(scrabbleGameSessionExpired(null, 3600)).toBe(false)
  })
  it('is expired once elapsed exceeds the duration', () => {
    // started two hours ago, 30-minute limit → expired
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
    expect(scrabbleGameSessionExpired(twoHoursAgo, 1800)).toBe(true)
  })
  it('is not expired while still within the duration', () => {
    const tenSecondsAgo = new Date(Date.now() - 10 * 1000).toISOString()
    expect(scrabbleGameSessionExpired(tenSecondsAgo, 3600)).toBe(false)
  })
})

// ── Chess-clock mode ──────────────────────────────────────────────────────────

describe('clampScrabbleClockSeconds', () => {
  it('keeps an allowed option', () => {
    for (const opt of SCRABBLE_CLOCK_OPTIONS) expect(clampScrabbleClockSeconds(opt)).toBe(opt)
  })
  it('falls back to the default for disallowed / missing', () => {
    expect(clampScrabbleClockSeconds(45)).toBe(SCRABBLE_DEFAULT_CLOCK_SECONDS)
    expect(clampScrabbleClockSeconds(0)).toBe(SCRABBLE_DEFAULT_CLOCK_SECONDS)
    expect(clampScrabbleClockSeconds(undefined)).toBe(SCRABBLE_DEFAULT_CLOCK_SECONDS)
  })
  it('coerces numeric strings', () => {
    expect(clampScrabbleClockSeconds('600')).toBe(600)
  })
})

describe('parseScrabbleClockMode', () => {
  it('recognizes chess', () => {
    expect(parseScrabbleClockMode('chess')).toBe('chess')
  })
  it('defaults everything else to standard', () => {
    expect(parseScrabbleClockMode('standard')).toBe('standard')
    expect(parseScrabbleClockMode(undefined)).toBe('standard')
    expect(parseScrabbleClockMode('nonsense')).toBe('standard')
  })
})

describe('formatScrabbleClock', () => {
  it('formats mm:ss and zero-pads seconds', () => {
    expect(formatScrabbleClock(600)).toBe('10:00')
    expect(formatScrabbleClock(65)).toBe('1:05')
    expect(formatScrabbleClock(9)).toBe('0:09')
  })
  it('never goes negative', () => {
    expect(formatScrabbleClock(-5)).toBe('0:00')
  })
})

// A small stateful fake of the Supabase calls the chess-clock engine makes. Mutations
// (session CAS updates, per-player state updates, the games finish flag) land on the
// shared `session` / `states` / `games` objects so tests can assert on them directly.
type Row = Record<string, unknown>
function makeChessSupabase(init: {
  clockSeconds: number
  session: Row
  states: Row[]
  players: { id: string; name: string }[]
}) {
  const games: Row = {
    id: 'G',
    timer_seconds: 0,
    scrabble_dictionary_id: 'enable',
    scrabble_clock_mode: 'chess',
    scrabble_clock_seconds: init.clockSeconds,
    status: 'active',
    tournament_id: null,
  }
  const { session, states, players } = init
  let bump = 0
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = []
  const direct = { stateUpdates: 0 }

  function builder(table: string) {
    let op: 'select' | 'update' | 'insert' | 'delete' = 'select'
    let payload: Row | Row[] | null = null
    const filters: Row = {}
    const b: Record<string, unknown> = {
      select: () => b,
      update: (p: Row) => ((op = 'update'), (payload = p), b),
      insert: (p: Row) => ((op = 'insert'), (payload = p), b),
      delete: () => ((op = 'delete'), b),
      eq: (col: string, val: unknown) => ((filters[col] = val), b),
      order: () => b,
      maybeSingle: () => Promise.resolve(single()),
      then: (res: (v: Row) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(many()).then(res, rej),
    }
    function single(): Row {
      if (table === 'scrabble_sessions') return { data: { ...session }, error: null }
      if (table === 'games') return { data: { ...games }, error: null }
      return { data: null, error: null }
    }
    function many(): Row {
      if (op === 'update' && table === 'scrabble_sessions') {
        // CAS on updated_at — mirror persistSession's optimistic-concurrency claim.
        if (filters.updated_at !== undefined && filters.updated_at !== session.updated_at)
          return { data: [], error: null }
        Object.assign(session, payload as Row)
        session.updated_at = `u${++bump}`
        return { data: [{ game_id: 'G' }], error: null }
      }
      if (op === 'update' && table === 'scrabble_player_state') {
        direct.stateUpdates += 1
        const st = states.find((s) => s.id === filters.id)
        if (st) Object.assign(st, payload as Row)
        return { data: [{}], error: null }
      }
      if (op === 'update' && table === 'games') {
        Object.assign(games, payload as Row)
        return { data: [{ id: 'G' }], error: null }
      }
      if (op === 'select' && table === 'scrabble_player_state')
        return { data: states.map((s) => ({ ...s })), error: null }
      if (op === 'select' && table === 'players') return { data: players.map((p) => ({ ...p })), error: null }
      return { data: [], error: null }
    }
    return b
  }

  // finish_scrabble_session: the whole finish (session, player states, games flip) in one step.
  const rpc = (name: string, args: Record<string, unknown>) => {
    rpcCalls.push({ name, args })
    if (name === 'apply_scrabble_move') {
      // a move applies only to an ACTIVE game (Admin End leaves the session row and its version untouched)
      if (
        games.status !== 'active' ||
        session.phase === 'finished' ||
        session.updated_at !== args.p_expected_updated_at
      )
        return Promise.resolve({ data: { status: 'lost' }, error: null })
      Object.assign(session, args.p_session_patch as Row)
      // the database starts the next turn's clock when the move commits
      if (args.p_start_turn_clock === true) {
        if (session.clock_mode === 'chess') {
          session.turn_started_at = new Date().toISOString()
          session.turn_deadline_at = null
        } else {
          const timer = Number(games.timer_seconds ?? 0)
          session.turn_deadline_at = timer > 0 ? new Date(Date.now() + timer * 1000).toISOString() : null
        }
      }
      session.updated_at = `u${++bump}`
      for (const w of args.p_state_writes as Row[]) {
        const st = states.find((x) => x.player_id === w.player_id)
        if (st) Object.assign(st, w)
      }
      return Promise.resolve({ data: { status: 'applied' }, error: null })
    }
    if (name !== 'finish_scrabble_session') return Promise.resolve({ data: { status: 'none' }, error: null })
    if (session.phase === 'finished') return Promise.resolve({ data: { status: 'already_finished' }, error: null })
    if (session.updated_at !== args.p_expected_updated_at)
      return Promise.resolve({ data: { status: 'lost' }, error: null })
    // a game that is no longer active has published its result: a GAMEPLAY finish (patch or state writes) writes nothing
    if (
      games.status !== 'active' &&
      (Object.keys(args.p_session_patch as Row).length > 0 || (args.p_state_writes as Row[]).length > 0)
    )
      return Promise.resolve({ data: { status: 'lost', reason: 'game_ended' }, error: null })
    // only the FINISH rejects an unknown state target (after its version checks), and the whole call: nothing is written
    if ((args.p_state_writes as Row[]).some((w) => !states.some((x) => x.player_id === w.player_id)))
      return Promise.resolve({ data: { status: 'invalid', reason: 'state_write' }, error: null })
    Object.assign(session, args.p_session_patch as Row, {
      phase: 'finished',
      turn_deadline_at: null,
      turn_started_at: null,
    })
    session.updated_at = `u${++bump}`
    for (const w of args.p_state_writes as Row[]) {
      const st = states.find((x) => x.player_id === w.player_id)
      if (st) Object.assign(st, w)
    }
    games.status = 'finished'
    return Promise.resolve({ data: { status: 'finished', games_flipped: true }, error: null })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { supabase: { from: (t: string) => builder(t), rpc } as any, session, states, games, rpcCalls, direct }
}

function chessSession(overrides: Row): Row {
  return {
    id: 'S',
    game_id: 'G',
    turn_order: ['A', 'B'],
    current_turn_index: 0,
    board: [],
    bag: [],
    phase: 'playing',
    consecutive_passes: 0,
    last_move: null,
    winner_player_id: null,
    is_tie: false,
    status_message: '',
    turn_deadline_at: null,
    clock_mode: 'chess',
    turn_started_at: new Date(Date.now() - 60_000).toISOString(), // this turn started 60s ago
    updated_at: 'u0',
    created_at: 'c',
    ...overrides,
  }
}

describe('processScrabbleExpireTurn — chess-clock flag-out', () => {
  it('flags the timed-out player and passes the turn to the next player still on the clock', async () => {
    const { supabase, session, states, rpcCalls, direct } = makeChessSupabase({
      clockSeconds: 300,
      players: [
        { id: 'A', name: 'Alice' },
        { id: 'B', name: 'Bob' },
      ],
      session: chessSession({ current_turn_index: 0 }),
      states: [
        {
          id: 'sa',
          game_id: 'G',
          player_id: 'A',
          rack: ['A'],
          score: 10,
          player_order: 0,
          clock_ms_remaining: 5_000,
          timed_out: false,
        },
        {
          id: 'sb',
          game_id: 'G',
          player_id: 'B',
          rack: ['B'],
          score: 3,
          player_order: 1,
          clock_ms_remaining: 200_000,
          timed_out: false,
        },
      ],
    })

    const startedBefore = session.turn_started_at as string
    await processScrabbleExpireTurn(supabase, 'G')

    // ONE locked move carries the next turn AND the flagged player's zero clock; no direct state update
    const moves = rpcCalls.filter((c) => c.name === 'apply_scrabble_move')
    expect(moves).toHaveLength(1)
    // the next player's clock is started by the database when the move commits: the flag is sent and the turn start moved on
    expect(moves[0].args.p_start_turn_clock).toBe(true)
    expect(new Date(session.turn_started_at as string).getTime()).toBeGreaterThan(new Date(startedBefore).getTime())
    expect(moves[0].args.p_session_patch).toMatchObject({ current_turn_index: 1 })
    expect((moves[0].args.p_state_writes as Row[]).find((w) => w.player_id === 'A')).toMatchObject({
      timed_out: true,
      clock_ms_remaining: 0,
    })
    expect(direct.stateUpdates).toBe(0)
    const a = states.find((s) => s.id === 'sa') as Row
    expect(a.timed_out).toBe(true)
    expect(a.clock_ms_remaining).toBe(0)
    expect(session.phase).toBe('playing') // Bob is still on the clock
    expect(session.current_turn_index).toBe(1)
  })

  it('ends the game when the last clock expires — highest score wins', async () => {
    const { supabase, session, games, states, rpcCalls, direct } = makeChessSupabase({
      clockSeconds: 300,
      players: [
        { id: 'A', name: 'Alice' },
        { id: 'B', name: 'Bob' },
      ],
      // Alice already flagged out; Bob is the last on the clock and now runs out too.
      session: chessSession({ current_turn_index: 1 }),
      states: [
        {
          id: 'sa',
          game_id: 'G',
          player_id: 'A',
          rack: [],
          score: 40,
          player_order: 0,
          clock_ms_remaining: 0,
          timed_out: true,
        },
        {
          id: 'sb',
          game_id: 'G',
          player_id: 'B',
          rack: [],
          score: 12,
          player_order: 1,
          clock_ms_remaining: 2_000,
          timed_out: false,
        },
      ],
    })

    await processScrabbleExpireTurn(supabase, 'G')

    // the LAST player's flag-out travels IN the finish call: no separate player-state update before or after it
    const finish = rpcCalls.find((c) => c.name === 'finish_scrabble_session')
    const bobWrite = (finish?.args.p_state_writes as Row[]).find((w) => w.player_id === 'B')
    expect(bobWrite).toMatchObject({ timed_out: true, clock_ms_remaining: 0 })
    expect(direct.stateUpdates).toBe(0)
    expect(session.phase).toBe('finished')
    expect(session.winner_player_id).toBe('A') // 40 > 12, empty racks so no penalty swing
    expect(games.status).toBe('finished')
    // the finish payload carries the LAST player's clock too
    const bob = states.find((s) => s.id === 'sb') as Row
    expect(bob.timed_out).toBe(true)
    expect(bob.clock_ms_remaining).toBe(0)
  })

  it('does nothing when the active player still has time (guards a premature client fire)', async () => {
    const { supabase, session, states } = makeChessSupabase({
      clockSeconds: 300,
      players: [
        { id: 'A', name: 'Alice' },
        { id: 'B', name: 'Bob' },
      ],
      // Turn started 60s ago but Alice has 200s banked — not actually expired.
      session: chessSession({ current_turn_index: 0 }),
      states: [
        {
          id: 'sa',
          game_id: 'G',
          player_id: 'A',
          rack: ['A'],
          score: 10,
          player_order: 0,
          clock_ms_remaining: 200_000,
          timed_out: false,
        },
        {
          id: 'sb',
          game_id: 'G',
          player_id: 'B',
          rack: ['B'],
          score: 3,
          player_order: 1,
          clock_ms_remaining: 200_000,
          timed_out: false,
        },
      ],
    })

    await processScrabbleExpireTurn(supabase, 'G')

    const a = states.find((s) => s.id === 'sa') as Row
    expect(a.timed_out).toBe(false)
    expect(session.phase).toBe('playing')
    expect(session.current_turn_index).toBe(0) // still Alice's turn
  })
})

describe('chess-clock deduction on a scoreless turn (pass)', () => {
  it('deducts the mover time spent, advances the seat, and resets turn_started_at', async () => {
    const { supabase, session, states } = makeChessSupabase({
      clockSeconds: 300,
      players: [
        { id: 'A', name: 'Alice' },
        { id: 'B', name: 'Bob' },
      ],
      // Alice's turn started 60s ago and she has 200s banked — a pass costs her ~60s.
      session: chessSession({ current_turn_index: 0 }),
      states: [
        {
          id: 'sa',
          game_id: 'G',
          player_id: 'A',
          rack: ['A'],
          score: 10,
          player_order: 0,
          clock_ms_remaining: 200_000,
          timed_out: false,
        },
        {
          id: 'sb',
          game_id: 'G',
          player_id: 'B',
          rack: ['B'],
          score: 3,
          player_order: 1,
          clock_ms_remaining: 200_000,
          timed_out: false,
        },
      ],
    })

    await processScrabblePass(supabase, 'G', 'A')

    const a = states.find((s) => s.id === 'sa') as Row
    // ~60s deducted from Alice's bank (allow slack for wall-clock in the test).
    expect(a.clock_ms_remaining as number).toBeGreaterThan(138_000)
    expect(a.clock_ms_remaining as number).toBeLessThanOrEqual(141_000)
    expect(a.timed_out).toBe(false)
    expect(session.current_turn_index).toBe(1) // handed to Bob
    expect(session.phase).toBe('playing')
    expect(session.turn_started_at).not.toBe(chessSession({}).turn_started_at) // Bob's clock (re)started
    expect(session.turn_deadline_at).toBeNull()
  })

  it('a standard-clock pass asks the database to start the next timer: the deadline is set from the commit time (control: untimed stays null)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T12:00:00.000Z') })
    try {
      for (const timer of [30, 0]) {
        const { supabase, session, games, rpcCalls } = makeChessSupabase({
          clockSeconds: 300,
          players: [
            { id: 'A', name: 'Alice' },
            { id: 'B', name: 'Bob' },
          ],
          session: chessSession({ current_turn_index: 0, clock_mode: 'standard', turn_started_at: null, bag: ['E'] }),
          states: ['A', 'B'].map((id, i) => ({
            id: `s${id}`,
            game_id: 'G',
            player_id: id,
            rack: ['A'],
            score: 0,
            player_order: i,
            clock_ms_remaining: null,
            timed_out: false,
          })),
        })
        games.scrabble_clock_mode = 'standard'
        games.timer_seconds = timer
        await processScrabblePass(supabase, 'G', 'A')
        const move = rpcCalls.find((c) => c.name === 'apply_scrabble_move')!
        expect(move.args.p_start_turn_clock).toBe(true)
        expect(move.args.p_session_patch).not.toHaveProperty('turn_deadline_at')
        expect(session.current_turn_index).toBe(1)
        expect(session.turn_deadline_at).toBe(timer > 0 ? '2026-06-01T12:00:30.000Z' : null)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('flags the mover out when the pass drains their last time, skipping to the next seat', async () => {
    const { supabase, session, states } = makeChessSupabase({
      clockSeconds: 300,
      players: [
        { id: 'A', name: 'Alice' },
        { id: 'B', name: 'Bob' },
      ],
      // Alice has only 5s banked but 60s elapsed — the pass flags her out.
      session: chessSession({ current_turn_index: 0 }),
      states: [
        {
          id: 'sa',
          game_id: 'G',
          player_id: 'A',
          rack: ['A'],
          score: 10,
          player_order: 0,
          clock_ms_remaining: 5_000,
          timed_out: false,
        },
        {
          id: 'sb',
          game_id: 'G',
          player_id: 'B',
          rack: ['B'],
          score: 3,
          player_order: 1,
          clock_ms_remaining: 200_000,
          timed_out: false,
        },
      ],
    })

    await processScrabblePass(supabase, 'G', 'A')

    const a = states.find((s) => s.id === 'sa') as Row
    expect(a.timed_out).toBe(true)
    expect(a.clock_ms_remaining).toBe(0)
    expect(session.current_turn_index).toBe(1) // Bob still on the clock
    expect(session.phase).toBe('playing')
  })
})

describe('the fake finish rejects an unknown state row atomically', () => {
  it('changes neither the session, the game nor any player state', async () => {
    const mkState = (id: string, pid: string) => ({
      id,
      game_id: 'G',
      player_id: pid,
      rack: [],
      score: 1,
      player_order: 0,
      clock_ms_remaining: 100,
      timed_out: false,
    })
    const { supabase, session, states, games } = makeChessSupabase({
      clockSeconds: 300,
      players: [
        { id: 'A', name: 'Alice' },
        { id: 'B', name: 'Bob' },
      ],
      session: chessSession({ current_turn_index: 1 }),
      states: [mkState('sa', 'A'), mkState('sb', 'B')],
    })
    const before = JSON.stringify({ session, states, games })
    const res = await supabase.rpc('finish_scrabble_session', {
      p_game_id: 'G',
      p_expected_updated_at: session.updated_at,
      p_session_patch: { winner_player_id: 'A' },
      p_state_writes: [
        { player_id: 'A', score: 50 },
        { player_id: '00000000-0000-4000-8000-00000000dead', clock_ms_remaining: 0 },
      ],
    })
    expect(res.data.status).toBe('invalid')
    expect(JSON.stringify({ session, states, games })).toBe(before)
  })
})

describe('clearScrabbleSessionData — Play Again retires a session left `playing` by an Admin End', () => {
  const rpcStub = (answer: { data?: unknown; error?: { message: string } | null }) => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const supabase = {
      rpc: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args })
        return { data: answer.data ?? null, error: answer.error ?? null }
      },
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { supabase: supabase as any, calls }
  }
  const claimed = { sessionsPlayed: 3, status: 'finished' }

  it('retires through the locked function bound to the claimed round (counter and status)', async () => {
    const { supabase, calls } = rpcStub({ data: { status: 'retired' } })
    const { clearScrabbleSessionData } = await import('./scrabble')
    expect(await clearScrabbleSessionData(supabase, 'G', claimed)).toEqual({})
    expect(calls).toEqual([
      { name: 'retire_scrabble_session', args: { p_game_id: 'G', p_sessions_played: 3, p_status: 'finished' } },
    ])
  })

  it('a round that moved on (another Play Again / a start) is a conflict and nothing is retired', async () => {
    const { supabase } = rpcStub({ data: { status: 'changed' } })
    const { clearScrabbleSessionData } = await import('./scrabble')
    expect(await clearScrabbleSessionData(supabase, 'G', claimed)).toEqual({ conflict: true })
  })

  it('without a claimed round it writes nothing, and a database failure is an error', async () => {
    const { supabase, calls } = rpcStub({})
    const { clearScrabbleSessionData } = await import('./scrabble')
    expect(await clearScrabbleSessionData(supabase, 'G')).toEqual({})
    expect(calls).toHaveLength(0)
    const failing = rpcStub({ error: { message: 'boom' } })
    expect((await clearScrabbleSessionData(failing.supabase, 'G', claimed)).error).toBeTruthy()
  })
})

describe('processScrabbleExpireTurn — a game ended by Admin End', () => {
  it('rejects the move although the session version still matches (active control applies)', async () => {
    const mk = () =>
      makeChessSupabase({
        clockSeconds: 300,
        players: [
          { id: 'A', name: 'Alice' },
          { id: 'B', name: 'Bob' },
        ],
        session: chessSession({ current_turn_index: 0, turn_started_at: new Date(Date.now() - 400_000).toISOString() }),
        states: [
          {
            id: 'sa',
            game_id: 'G',
            player_id: 'A',
            rack: [],
            score: 1,
            player_order: 0,
            clock_ms_remaining: 1_000,
            timed_out: false,
          },
          {
            id: 'sb',
            game_id: 'G',
            player_id: 'B',
            rack: [],
            score: 2,
            player_order: 1,
            clock_ms_remaining: 200_000,
            timed_out: false,
          },
        ],
      })
    const ended = mk()
    ended.games.status = 'finished'
    expect(await processScrabbleExpireTurn(ended.supabase, 'G')).toMatchObject({ skipped: true })
    expect(ended.session.current_turn_index).toBe(0)
    expect((ended.states.find((x) => x.id === 'sa') as Row).clock_ms_remaining).toBe(1_000)
    const active = mk()
    expect(await processScrabbleExpireTurn(active.supabase, 'G')).toEqual({})
    expect(active.session.current_turn_index).toBe(1)
  })
})

describe('processScrabbleExpireTurn — the player on turn leaves while the expiry runs', () => {
  const mk = () =>
    makeChessSupabase({
      clockSeconds: 300,
      players: [
        { id: 'A', name: 'Alice' },
        { id: 'B', name: 'Bob' },
      ],
      session: chessSession({ current_turn_index: 0, turn_started_at: new Date(Date.now() - 400_000).toISOString() }),
      // A's state row is already gone (the leave removed it) and Bob's is all that is left
      states: [
        {
          id: 'sb',
          game_id: 'G',
          player_id: 'B',
          rack: [],
          score: 2,
          player_order: 1,
          clock_ms_remaining: 200_000,
          timed_out: false,
        },
      ],
    })

  it('a leave that committed (the session version moved) before the state read is skipped, not a 200 no-op', async () => {
    const left = mk()
    const realFrom = left.supabase.from.bind(left.supabase)
    left.supabase.from = (table: string) => {
      // the leave advances the session version right before the expiry reads the player states
      if (table === 'scrabble_player_state') left.session.updated_at = 'u-left'
      return realFrom(table)
    }
    expect(await processScrabbleExpireTurn(left.supabase, 'G')).toMatchObject({ skipped: true })
  })

  it('a mover without a state row in an unchanged session stays a plain no-op', async () => {
    const same = mk()
    expect(await processScrabbleExpireTurn(same.supabase, 'G')).toEqual({})
  })
})

describe('processScrabbleExpireTurn — Admin End when the expired clock is the LAST one', () => {
  const mk = () =>
    makeChessSupabase({
      clockSeconds: 300,
      players: [
        { id: 'A', name: 'Alice' },
        { id: 'B', name: 'Bob' },
      ],
      session: chessSession({ current_turn_index: 1, turn_started_at: new Date(Date.now() - 400_000).toISOString() }),
      states: [
        {
          id: 'sa',
          game_id: 'G',
          player_id: 'A',
          rack: [],
          score: 40,
          player_order: 0,
          clock_ms_remaining: 0,
          timed_out: true,
        },
        {
          id: 'sb',
          game_id: 'G',
          player_id: 'B',
          rack: [],
          score: 12,
          player_order: 1,
          clock_ms_remaining: 2_000,
          timed_out: false,
        },
      ],
    })

  it('the finish after an Admin End is lost: skipped, scores and clock unchanged; the active game finishes (control)', async () => {
    const ended = mk()
    ended.games.status = 'finished'
    expect(await processScrabbleExpireTurn(ended.supabase, 'G')).toMatchObject({ skipped: true })
    expect(ended.session.phase).toBe('playing')
    const bob = ended.states.find((x) => x.id === 'sb') as Row
    expect([bob.score, bob.clock_ms_remaining, bob.timed_out]).toEqual([12, 2_000, false])
    const active = mk()
    expect(await processScrabbleExpireTurn(active.supabase, 'G')).toEqual({})
    expect(active.session.phase).toBe('finished')
  })
})
