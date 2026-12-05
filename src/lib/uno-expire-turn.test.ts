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
