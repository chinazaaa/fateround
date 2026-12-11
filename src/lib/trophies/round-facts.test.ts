import { describe, it, expect, vi, beforeEach } from 'vitest'
import { recordRoundFacts } from './round-facts'

vi.mock('./game-facts', () => ({
  hasGameFacts: () => true,
  buildGameFacts: vi.fn(),
}))
vi.mock('./outcome', () => ({
  resolveFinishers: async () => [],
  resolveWinners: async () => ['p1'],
}))

import { buildGameFacts } from './game-facts'

const FINISHED_A = '2026-12-04T10:00:00.123456+00:00'
const FINISHED_B = '2026-12-04T11:00:00.654321+00:00'

type SessionRead = { phase: string; turn_order: string[] } | null

/**
 * A games row showing `finished_at`, the players table, and the Scrabble session as each successive read yields it (the last
 * one repeats); records the fenced writes.
 */
function makeDb(
  gameType: string,
  finishedAt: string | null | undefined,
  sessions: SessionRead[],
  players: Array<{ id: string; spectator: boolean }> = [{ id: 'p1', spectator: false }]
) {
  const writes: unknown[] = []
  let sessionReads = 0
  const db = {
    from(table: string) {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => {
          if (table === 'scrabble_sessions')
            return { data: sessions[Math.min(sessionReads++, sessions.length - 1)], error: null }
          return {
            data: {
              game_type: gameType,
              timer_seconds: null,
              question_source: null,
              theme: null,
              finished_at: finishedAt,
            },
            error: null,
          }
        },
        then: (resolve: (v: unknown) => void) => resolve({ data: players, error: null }),
      }
      return chain
    },
    rpc: async (_fn: string, args: unknown) => {
      writes.push(args)
      return { data: 'ok', error: null }
    },
  }
  return { db: db as never, writes }
}

const FINISHED: SessionRead = { phase: 'finished', turn_order: ['p1'] }
const REDEALT: SessionRead = { phase: 'playing', turn_order: ['p1'] }

beforeEach(() => {
  vi.mocked(buildGameFacts).mockReset()
  vi.mocked(buildGameFacts).mockResolvedValue(new Map([['p1', { scrabble_century_games: 1 }]]))
})

describe('recordRoundFacts binds a Scrabble recovery to the round that finished', () => {
  it('writes the facts when the game still shows the finished round (no replay)', async () => {
    const { db, writes } = makeDb('scrabble', FINISHED_A, [FINISHED])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(writes).toHaveLength(1)
  })

  it('still snapshots the finished round when Play Again cleared finished_at but the finished state is in place', async () => {
    const { db, writes } = makeDb('scrabble', null, [FINISHED])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(writes).toHaveLength(1)
  })

  it('writes nothing when a rematch was dealt (the session is playing again)', async () => {
    const { db, writes } = makeDb('scrabble', null, [REDEALT])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(buildGameFacts).not.toHaveBeenCalled()
    expect(writes).toHaveLength(0)
  })

  it('writes nothing when a later round already finished (a different finished_at)', async () => {
    const { db, writes } = makeDb('scrabble', FINISHED_B, [FINISHED])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(buildGameFacts).not.toHaveBeenCalled()
    expect(writes).toHaveLength(0)
  })

  it('writes nothing when the rematch is dealt between the state read and the write', async () => {
    const { db, writes } = makeDb('scrabble', FINISHED_A, [FINISHED, REDEALT])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(buildGameFacts).toHaveBeenCalled()
    expect(writes).toHaveLength(0)
  })

  it('identifies participants by the finished rotation, not the spectator flag Play Again sets first', async () => {
    const players = [
      { id: 'p1', spectator: false },
      { id: 'p2', spectator: true },
      { id: 'p3', spectator: true },
    ]
    const { db } = makeDb('scrabble', null, [{ phase: 'finished', turn_order: ['p1', 'p2', 'p3'] }], players)
    await recordRoundFacts(db, 'g', FINISHED_A, 'owner')
    expect(vi.mocked(buildGameFacts).mock.calls[0][3].seated).toEqual(['p1', 'p2', 'p3'])
  })

  it('leaves other games untouched', async () => {
    const { db, writes } = makeDb('chess', null, [REDEALT])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(writes).toHaveLength(1)
  })
})
