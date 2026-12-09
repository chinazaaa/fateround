import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * `adminEndGame` is the single funnel every force-finish path uses, and since the
 * active→finished flip became a compare-and-set the *outcome* of that CAS matters as
 * much as its error: a request that lost the race gets `error: null` and an empty row
 * set, which is indistinguishable from a real finish unless the `won` flag is carried
 * back out. Callers act on it (the idle reaper counts and stamps a closed game), so
 * these tests pin the propagation — including through the delegating finishers, where
 * it would otherwise be easy to drop the signal on one branch only.
 */

const markGameFinished = vi.hoisted(() => vi.fn())
vi.mock('@/lib/game-finish', () => ({ markGameFinished }))
const revealFinishedTtlRounds = vi.hoisted(() => vi.fn())
vi.mock('@/lib/two-truths-advance', () => ({ revealFinishedTtlRounds }))

import { adminEndGame, cleanupFinishedSession, completeHostLeftCleanup } from './admin-end-game'

type Recorded = {
  gameUpdates: Array<Record<string, unknown>>
  /** Tables a session wipe deleted from. */
  deletes: string[]
  /** The `[column, value]` `<=` bound of each wipe that has one (created_at). */
  deleteBounds: Array<[string, string]>
  roundUpdates: number
  /** `[column, value]` of each `<=` bound of the round updates (started_at). */
  roundBounds: Array<[string, string]>
}

const FINISHED_AT = '2026-01-01T00:00:00.000Z'

function mockSupabase(
  opts: { deleteError?: { message: string }; roundError?: { message: string }; gameRow?: Record<string, unknown> } = {}
): {
  supabase: SupabaseClient
  recorded: Recorded
} {
  const recorded: Recorded = { gameUpdates: [], deletes: [], deleteBounds: [], roundUpdates: 0, roundBounds: [] }
  const supabase = {
    from: (table: string) => ({
      update: (patch: Record<string, unknown>) => {
        if (table === 'games') recorded.gameUpdates.push(patch)
        if (table === 'rounds') recorded.roundUpdates += 1
        const chain: Record<string, unknown> = {}
        chain.eq = () => chain
        chain.is = () => chain
        chain.lte = (col: string, v: string) => (recorded.roundBounds.push([col, v]), chain)
        // Awaitable at any point in the chain — the rounds update ends on `.eq`, the
        // result_reason update ends on `.is`.
        chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve({ error: table === 'rounds' ? (opts.roundError ?? null) : null }).then(resolve, reject)
        return chain
      },
      delete: () => {
        const chain: Record<string, unknown> = {}
        chain.eq = () => chain
        // Codewords chat has no session column: its wipe is bound in time to the finish (`created_at <=`).
        chain.lte = (col: string, v: string) => (recorded.deleteBounds.push([col, v]), chain)
        chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
          recorded.deletes.push(table)
          return Promise.resolve({ error: opts.deleteError ?? null }).then(resolve, reject)
        }
        return chain
      },
      // The row a lost finish / a cleanup recovery reads back.
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: opts.gameRow ?? { status: 'finished', session_started_at: null, finished_at: FINISHED_AT },
            error: null,
          }),
        }),
      }),
    }),
  } as unknown as SupabaseClient
  return { supabase, recorded }
}

beforeEach(() => {
  markGameFinished.mockReset()
  revealFinishedTtlRounds.mockReset()
  revealFinishedTtlRounds.mockResolvedValue(true)
})

describe('adminEndGame — finish outcome propagation', () => {
  it('reports won and stamps result_reason when this request flipped the row', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: true })
    const { supabase, recorded } = mockSupabase()

    const result = await adminEndGame(
      supabase,
      { id: 'AAAA', status: 'active', game_type: 'trivia' },
      { onlyIfActive: true }
    )

    expect(result).toEqual({ error: null, won: true })
    expect(recorded.gameUpdates).toEqual([{ result_reason: 'admin_ended' }])
  })

  it('reports a lost CAS as won:false without an error, and writes no result_reason', async () => {
    // Another request finished this game first. Nothing went wrong — but labelling it
    // `admin_ended` would overwrite the real reason of a finish we did not perform.
    markGameFinished.mockResolvedValue({ error: null, won: false })
    const { supabase, recorded } = mockSupabase()

    const result = await adminEndGame(
      supabase,
      { id: 'AAAA', status: 'active', game_type: 'trivia' },
      { onlyIfActive: true }
    )

    expect(result).toEqual({ error: null, won: false })
    expect(recorded.gameUpdates).toEqual([])
  })

  it('keeps the unguarded default reporting won:true, so existing callers are unchanged', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: true })
    const { supabase, recorded } = mockSupabase()

    const result = await adminEndGame(supabase, { id: 'AAAA', status: 'active', game_type: 'trivia' })

    expect(markGameFinished.mock.calls[0][3]).toEqual({ onlyIfActive: false, trackBookkeeping: false })
    expect(result).toEqual({ error: null, won: true })
    expect(recorded.gameUpdates).toEqual([{ result_reason: 'admin_ended' }])
  })

  it("makes Word Rush's post-finish bookkeeping durable (Play Again deletes the rows it reads), and only Word Rush's", async () => {
    markGameFinished.mockResolvedValue({ error: null, won: true })
    const { supabase } = mockSupabase()

    await adminEndGame(supabase, { id: 'AAAA', status: 'active', game_type: 'word_rush' }, { onlyIfActive: true })
    expect(markGameFinished.mock.calls[0][3]).toEqual({ onlyIfActive: true, trackBookkeeping: true })
    markGameFinished.mockClear()
    await adminEndGame(supabase, { id: 'BBBB', status: 'active', game_type: 'trivia' }, { onlyIfActive: true })
    expect(markGameFinished.mock.calls[0][3]).toEqual({ onlyIfActive: true, trackBookkeeping: false })
  })

  it('rejects an already-finished game as an error, never as a win', async () => {
    const { supabase } = mockSupabase()
    const result = await adminEndGame(supabase, { id: 'AAAA', status: 'finished', game_type: 'trivia' })
    expect(result).toEqual({ error: 'Only waiting or active games can be ended', won: false })
    expect(markGameFinished).not.toHaveBeenCalled()
  })
})

describe('adminEndGame — delegating finishers carry the outcome too', () => {
  // Codewords does not go through the generic tail: it delegates to
  // finishCodewordsGame, which has its own return. The signal has to survive that hop.
  it('propagates a lost CAS out through finishCodewordsGame', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: false })
    const { supabase, recorded } = mockSupabase()

    const result = await adminEndGame(
      supabase,
      { id: 'CODE', status: 'active', game_type: 'codewords' },
      { onlyIfActive: true }
    )

    expect(result).toEqual({ error: null, won: false, cleanupError: null })
    // Delegated, not handled by the generic path.
    expect(recorded.deletes).toContain('codewords_messages')
    expect(recorded.gameUpdates).toEqual([])
  })

  it('propagates a won CAS out through finishCodewordsGame', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: true })
    const { supabase } = mockSupabase()

    const result = await adminEndGame(
      supabase,
      { id: 'CODE', status: 'active', game_type: 'codewords' },
      { onlyIfActive: true }
    )

    expect(result).toEqual({ error: null, won: true, cleanupError: null })
  })

  it('reports a finish failure from a delegating finisher as won:false', async () => {
    markGameFinished.mockResolvedValue({ error: { message: 'db down' }, won: false })
    const { supabase } = mockSupabase()

    const result = await adminEndGame(
      supabase,
      { id: 'CODE', status: 'active', game_type: 'codewords' },
      { onlyIfActive: true }
    )

    expect(result.won).toBe(false)
    expect(result.error).toBeTruthy()
  })

  /**
   * The finish and the post-finish data wipe are two different things. The wipe runs
   * after the row is already `finished`, so a wipe failure cannot un-finish the game —
   * but it used to come back in `error`, which made every caller (the idle reaper
   * above all) treat a completed close as a failure and skip the work that follows a
   * win. Cleanup status now travels in its own field.
   */
  it('reports a failed post-finish cleanup as cleanupError, keeping won:true and error:null', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: true })
    const { supabase, recorded } = mockSupabase({ deleteError: { message: 'chat wipe failed' } })

    const result = await adminEndGame(
      supabase,
      { id: 'CODE', status: 'active', game_type: 'codewords' },
      { onlyIfActive: true }
    )

    expect(result.won).toBe(true)
    expect(result.error).toBeNull()
    expect(result.cleanupError).toBeTruthy()
    // The wipe was still attempted, and its failure did not abort the finish.
    expect(recorded.deletes).toContain('codewords_messages')
  })

  it('keeps a lost CAS a lost CAS even when the cleanup also fails', async () => {
    markGameFinished.mockResolvedValue({ error: null, won: false })
    const { supabase } = mockSupabase({ deleteError: { message: 'chat wipe failed' } })

    const result = await adminEndGame(
      supabase,
      { id: 'CODE', status: 'active', game_type: 'codewords' },
      { onlyIfActive: true }
    )

    expect(result.won).toBe(false)
    expect(result.error).toBeNull()
    expect(result.cleanupError).toBeTruthy()
  })
})

describe('adminEndGame — an unguarded end that cannot reveal says the game is still endable', () => {
  it('names the retry because nothing was finished', async () => {
    revealFinishedTtlRounds.mockResolvedValue(false)
    const { supabase } = mockSupabase()
    const result = await adminEndGame(supabase, { id: 'G', status: 'active', game_type: 'two_truths' })
    expect(result.error).toMatch(/left endable; retry/)
    expect(markGameFinished).not.toHaveBeenCalled()
  })
})

describe('cleanupFinishedSession — the one session-bound cleanup', () => {
  it('finishes the active rounds and reveals Two Truths, with no started_at bound (application vs database clock)', async () => {
    const { supabase, recorded } = mockSupabase()
    expect(await cleanupFinishedSession(supabase, 'G', 'two_truths', FINISHED_AT)).toBeNull()
    expect(recorded.roundUpdates).toBe(1)
    // A round stamped by an application clock that runs ahead of the database finish must still be closed and revealed.
    expect(recorded.roundBounds).toEqual([])
    expect(revealFinishedTtlRounds).toHaveBeenCalledWith(supabase, 'G')
  })

  it('wipes the whole Codewords chat (no time bound: the chat carries no session column)', async () => {
    const { supabase, recorded } = mockSupabase()
    expect(await cleanupFinishedSession(supabase, 'G', 'codewords', FINISHED_AT)).toBeNull()
    expect(recorded.deletes).toEqual(['codewords_messages'])
    expect(recorded.deleteBounds).toEqual([])
  })

  it.each(['anonymous_messages', 'secret_message'])('%s: wipes the room messages and bans', async (gameType) => {
    const { supabase, recorded } = mockSupabase()
    expect(await cleanupFinishedSession(supabase, 'G', gameType as never, FINISHED_AT)).toBeNull()
    expect(recorded.deletes).toEqual(['anonymous_messages', 'anonymous_room_bans'])
    // No time bound: the ban endpoint stamps the application clock and the finish the database clock, so a cutoff would
    // keep a ban written just before the finish. A wipe that straddles a Play Again is the accepted F1 limit.
    expect(recorded.deleteBounds).toEqual([])
  })

  it('a failing round update still runs the Codewords chat wipe, and returns the round error', async () => {
    const { supabase, recorded } = mockSupabase({ roundError: { message: 'round update failed' } })
    const error = await cleanupFinishedSession(supabase, 'G', 'codewords', FINISHED_AT)
    expect(error).toBeTruthy()
    expect(recorded.deletes).toEqual(['codewords_messages'])
    expect(recorded.deleteBounds).toEqual([])
  })

  it('wipes nothing for a game type that keeps no deletable session data', async () => {
    const { supabase, recorded } = mockSupabase()
    await cleanupFinishedSession(supabase, 'G', 'trivia', FINISHED_AT)
    expect(recorded.deletes).toEqual([])
  })

  it('still runs the wipe when the rounds step fails, and reports a failure in neutral words', async () => {
    revealFinishedTtlRounds.mockResolvedValue(false)
    const { supabase, recorded } = mockSupabase()
    const error = await cleanupFinishedSession(supabase, 'G', 'two_truths', FINISHED_AT)
    expect(error).toBe('Could not reveal every Two Truths round')
    expect(error).not.toMatch(/endable/)
    expect(recorded.roundUpdates).toBe(1)
  })

  it('reports a failed wipe', async () => {
    const { supabase } = mockSupabase({ deleteError: { message: 'boom' } })
    expect(await cleanupFinishedSession(supabase, 'G', 'codewords', FINISHED_AT)).toBeTruthy()
  })
})

describe('completeHostLeftCleanup — recovery bound to the finished session', () => {
  const FINISHED = {
    status: 'finished',
    game_type: 'two_truths',
    result_reason: 'host_ended',
    finished_at: FINISHED_AT,
  }

  it('runs the shared cleanup for the finish the locked row names (no round time bound)', async () => {
    const { supabase, recorded } = mockSupabase({ gameRow: FINISHED })
    expect(await completeHostLeftCleanup(supabase, 'G', FINISHED_AT)).toEqual({ finished: true, error: null })
    expect(recorded.roundUpdates).toBe(1)
    expect(recorded.roundBounds).toEqual([])
    expect(revealFinishedTtlRounds).toHaveBeenCalledTimes(1)
  })

  it('wipes the per-feature data of the finished session too (Codewords chat)', async () => {
    const { supabase, recorded } = mockSupabase({ gameRow: { ...FINISHED, game_type: 'codewords' } })
    await completeHostLeftCleanup(supabase, 'G', FINISHED_AT)
    expect(recorded.deletes).toEqual(['codewords_messages'])
    expect(recorded.deleteBounds).toEqual([])
  })

  it('reports a still-failing cleanup so the leave can be retried', async () => {
    revealFinishedTtlRounds.mockResolvedValue(false)
    const { supabase } = mockSupabase({ gameRow: FINISHED })
    const result = await completeHostLeftCleanup(supabase, 'G', FINISHED_AT)
    expect(result.finished).toBe(true)
    expect(result.error).toBeTruthy()
  })

  it.each([
    ['a later finish of the same game (Play Again, then another host-ended finish)', '2026-01-01T00:00:05.000Z'],
    ['a finish a hundred microseconds later', '2026-01-01T00:00:00.000100Z'],
    ['no observed finish at all', null],
  ])('touches nothing when the finish on the row is not the one observed: %s', async (_name, expected) => {
    const { supabase, recorded } = mockSupabase({
      gameRow: { ...FINISHED, game_type: 'codewords' },
    })
    expect(await completeHostLeftCleanup(supabase, 'G', expected)).toEqual({ finished: true, error: null })
    expect(recorded.roundUpdates).toBe(0)
    expect(recorded.deletes).toEqual([])
  })

  it('runs for the matching finish whatever the timestamp rendering (Z or +00:00, microseconds kept)', async () => {
    const { supabase, recorded } = mockSupabase({
      gameRow: { ...FINISHED, game_type: 'codewords', finished_at: '2026-01-01T00:00:00.123456+00:00' },
    })
    await completeHostLeftCleanup(supabase, 'G', '2026-01-01T00:00:00.123456Z')
    expect(recorded.deletes).toEqual(['codewords_messages'])
  })

  it.each([
    ['a live game (Play Again started a new session)', { ...FINISHED, status: 'active' }, false],
    ['a game finished for another reason', { ...FINISHED, result_reason: 'admin_ended' }, true],
    ['a finished game with no finished_at', { ...FINISHED, finished_at: null }, true],
  ])('touches nothing for %s', async (_name, gameRow, finished) => {
    const { supabase, recorded } = mockSupabase({ gameRow })
    expect(await completeHostLeftCleanup(supabase, 'G', FINISHED_AT)).toEqual({ finished, error: null })
    expect(recorded.roundUpdates).toBe(0)
    expect(recorded.deletes).toEqual([])
    expect(revealFinishedTtlRounds).not.toHaveBeenCalled()
  })
})
