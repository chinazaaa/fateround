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

/** A games row that shows `finishedAt` on every read, or whatever `reads` yields in turn; records the fenced writes. */
function makeDb(gameType: string, reads: Array<string | null | undefined>) {
  const writes: unknown[] = []
  let read = 0
  const db = {
    from(table: string) {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => {
          const finished_at = reads[Math.min(read++, reads.length - 1)]
          return {
            data: { game_type: gameType, timer_seconds: null, question_source: null, theme: null, finished_at },
            error: null,
          }
        },
        then: (resolve: (v: unknown) => void) => resolve({ data: [{ id: 'p1', spectator: false }], error: null }),
      }
      return table === 'games' || table === 'players' ? chain : chain
    },
    rpc: async (_fn: string, args: unknown) => {
      writes.push(args)
      return { data: 'ok', error: null }
    },
  }
  return { db: db as never, writes }
}

beforeEach(() => {
  vi.mocked(buildGameFacts).mockReset()
  vi.mocked(buildGameFacts).mockResolvedValue(new Map([['p1', { scrabble_century_games: 1 }]]))
})

describe('recordRoundFacts binds a Scrabble recovery to the round that finished', () => {
  it('writes the facts when the game still shows the finished round (no replay)', async () => {
    const { db, writes } = makeDb('scrabble', [FINISHED_A, FINISHED_A])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(writes).toHaveLength(1)
  })

  it('writes nothing when Play Again reopened the room and a new round is in progress (finished_at cleared)', async () => {
    const { db, writes } = makeDb('scrabble', [null])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(buildGameFacts).not.toHaveBeenCalled()
    expect(writes).toHaveLength(0)
  })

  it('writes nothing when a later round already finished (a different finished_at)', async () => {
    const { db, writes } = makeDb('scrabble', [FINISHED_B])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(writes).toHaveLength(0)
  })

  it('writes nothing when the replay lands between the state read and the write', async () => {
    const { db, writes } = makeDb('scrabble', [FINISHED_A, null])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(buildGameFacts).toHaveBeenCalled()
    expect(writes).toHaveLength(0)
  })

  it('leaves other games untouched', async () => {
    const { db, writes } = makeDb('chess', [null])
    expect(await recordRoundFacts(db, 'g', FINISHED_A, 'owner')).toBe('done')
    expect(writes).toHaveLength(1)
  })
})
