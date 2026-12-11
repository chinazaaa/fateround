import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  extendScrabbleGameDuration,
  finishExpiredScrabbleGame,
  finishScrabbleGameEarly,
  processScrabbleExchange,
  processScrabbleExpireTurn,
  processScrabblePass,
  processScrabblePlay,
} from './scrabble'
import { DB_UPDATING_MESSAGE, INTERNAL_ERROR_MESSAGE } from './api-errors'
import { makeScrabbleDb, scrabbleSession, scrabbleState, totalTiles, type Row } from '@/test-support/scrabble-db'

vi.mock('server-only', () => ({}))
const bookkeeping = vi.hoisted(() => ({
  calls: 0,
  error: undefined as string | undefined,
}))
vi.mock('@/lib/game-finish', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/game-finish')>()),
  recoverFinishBookkeeping: async () => {
    bookkeeping.calls += 1
    return bookkeeping.error ? { state: 'error', error: bookkeeping.error } : { state: 'done' }
  },
}))

/**
 * Every way a Word Tiles round ends is ONE finish_scrabble_session call, and every other move is ONE apply_scrabble_move call. These
 * tests run the real engine against the in-memory database in src/test-support/scrabble-db.ts, whose two functions mirror the
 * contract of the real ones (tested against the migrated schema in supabase/tests/finish-scrabble-session.sql): the version
 * compare-and-swap, the active-game check, the round identity, the conservation of tiles. The engine never writes the session or the
 * state rows directly (`directWrites` stays empty).
 */

const NAMES = [
  { id: 'A', name: 'Alice' },
  { id: 'B', name: 'Bob' },
]

function setup(
  o: {
    session?: Row
    game?: Row
    racks?: [string[], string[]]
    scores?: [number, number]
    states?: Row[]
    players?: { id: string; name: string }[]
  } = {}
) {
  const [rackA, rackB] = o.racks ?? [
    ['A', 'T', 'E', 'S', 'R', 'N', 'O'],
    ['D', 'I', 'L', 'K', 'M', 'P', 'U'],
  ]
  const [scoreA, scoreB] = o.scores ?? [10, 20]
  return makeScrabbleDb({
    session: scrabbleSession({ bag: ['X', 'Y', 'Z', 'Q', 'J'], ...o.session }),
    states: o.states ?? [
      scrabbleState('sa', 'A', 0, { rack: rackA, score: scoreA }),
      scrabbleState('sb', 'B', 1, { rack: rackB, score: scoreB }),
    ],
    // a fresh roster per test: a test that removes a player must not shrink the next test's
    players: (o.players ?? NAMES).map((player) => ({ ...player })),
    game: o.game,
  })
}

const tile = (row: number, col: number, letter: string) => ({ row, col, letter, isBlank: false })

beforeEach(() => {
  bookkeeping.calls = 0
  bookkeeping.error = undefined
})

// every spy (console.error, Math.random) is restored even when an assertion threw before its explicit mockRestore()
afterEach(() => {
  vi.restoreAllMocks()
})

describe('a non-finishing move is ONE apply_scrabble_move call', () => {
  it('a play commits the board, the bag, the turn and the mover state together and conserves the tiles', async () => {
    const db = setup()
    const before = totalTiles(db.session, db.states)

    const result = await processScrabblePlay(db.supabase, 'G', 'A', [tile(7, 7, 'A'), tile(7, 8, 'T')])

    expect(result).toEqual({})
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['apply_scrabble_move'])
    expect(db.directWrites).toEqual([])
    const call = db.rpcCalls[0].args
    expect(call.p_expected_updated_at).toBe('u0')
    // the next turn's clock is stamped by the database: it is never in the patch, and the call asks for it
    expect(call.p_session_patch).not.toHaveProperty('turn_deadline_at')
    expect(call.p_session_patch).not.toHaveProperty('turn_started_at')
    expect(call.p_start_turn_clock).toBe(true)
    expect(db.session.current_turn_index).toBe(1)
    expect(db.session.phase).toBe('playing')
    expect(db.states[0].rack).toHaveLength(7) // two played, two drawn
    // the tile changes were stored, not only the score and the turn: A and T are on the board, X and Y left the bag and joined the rack
    const board = db.session.board as ({ letter: string } | null)[][]
    expect([board[7][7]?.letter, board[7][8]?.letter]).toEqual(['A', 'T'])
    expect(db.session.bag).toEqual(['Z', 'Q', 'J'])
    expect(db.states[0].rack).toEqual(['E', 'S', 'R', 'N', 'O', 'X', 'Y'])
    expect(db.states[0].score).toBeGreaterThan(10)
    expect(db.states[1].rack).toEqual(['D', 'I', 'L', 'K', 'M', 'P', 'U'])
    expect(totalTiles(db.session, db.states)).toBe(before)
    expect(bookkeeping.calls).toBe(0)
  })

  it('an exchange commits the new bag and the new rack together and conserves the tiles', async () => {
    const db = setup({ session: { bag: ['X', 'Y', 'Z', 'Q', 'J', 'V', 'W', 'B'] } })
    const before = totalTiles(db.session, db.states)
    // random = 0 makes the shuffle deterministic: [bag..., returned A T E] becomes Y Z Q J V W B A T E X, so the three drawn tiles are Y Z Q
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)

    const result = await processScrabbleExchange(db.supabase, 'G', 'A', [0, 1, 2])
    random.mockRestore()

    expect(result).toEqual({})
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['apply_scrabble_move'])
    expect(db.directWrites).toEqual([])
    expect(db.session.consecutive_passes).toBe(1)
    expect(db.session.current_turn_index).toBe(1)
    expect(totalTiles(db.session, db.states)).toBe(before)
    // both tile changes were stored: the kept tiles plus the three drawn, and the bag with the returned tiles shuffled in
    expect(db.states[0].rack).toEqual(['S', 'R', 'N', 'O', 'Y', 'Z', 'Q'])
    expect(db.session.bag).toEqual(['J', 'V', 'W', 'B', 'A', 'T', 'E', 'X'])
  })

  it('a pass advances the turn and counts the pass', async () => {
    const db = setup()
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['apply_scrabble_move'])
    expect(db.session.consecutive_passes).toBe(1)
    expect(db.session.current_turn_index).toBe(1)
    expect(db.directWrites).toEqual([])
  })

  it('a move that lost the compare-and-swap writes nothing and is reported as skipped (the engine result), never as success or an error', async () => {
    const db = setup()
    // another action claims the version between this request's read and its write
    db.hooks.beforeRpc = () => {
      db.session.updated_at = 'someone-else'
    }
    const stateBefore = JSON.stringify(db.states)

    const result = await processScrabblePass(db.supabase, 'G', 'A')

    expect(result).toEqual({ skipped: true })
    expect(JSON.stringify(db.states)).toBe(stateBefore)
    expect(db.session.consecutive_passes).toBe(0)
    // a lost claim issues no direct write either (a write that is logged but changes nothing would pass the checks above)
    expect(db.directWrites).toEqual([])
  })

  it('a database failure of the move is the generic internal error (500), not a lost claim', async () => {
    const db = setup()
    db.hooks.rpcError = 'connection reset'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await processScrabblePass(db.supabase, 'G', 'A')
    spy.mockRestore()
    expect(result).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })

  it.each(['PGRST202', '42883'])(
    'a move whose function is not installed yet (%s) is the retryable "updating" answer, not an internal error',
    async (code) => {
      const db = setup()
      db.hooks.rpcError = 'Could not find the function public.apply_scrabble_move'
      db.hooks.rpcErrorCode = code
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ error: DB_UPDATING_MESSAGE })
      spy.mockRestore()
    }
  )

  it('a finish whose function is not installed yet is the retryable "updating" answer too', async () => {
    const db = setup({ session: { turn_deadline_at: null } })
    db.hooks.rpcError = 'Could not find the function public.finish_scrabble_session'
    db.hooks.rpcErrorCode = 'PGRST202'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await finishScrabbleGameEarly(db.supabase, 'G')
    spy.mockRestore()
    expect(result).toEqual({ error: DB_UPDATING_MESSAGE })
  })

  it('a payload the database rejects is an internal error, not a lost claim', async () => {
    const db = setup()
    db.hooks.rpcResult = { status: 'invalid', reason: 'tiles' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await processScrabblePass(db.supabase, 'G', 'A')
    spy.mockRestore()
    expect(result).toEqual({ error: INTERNAL_ERROR_MESSAGE })
  })

  it('a game that is not active (Admin End) or was reopened to the lobby is a lost claim', async () => {
    const ended = setup({ game: { status: 'finished' } })
    expect(await processScrabblePass(ended.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(ended.session.consecutive_passes).toBe(0)

    const waiting = setup({ game: { status: 'waiting' } })
    expect(await processScrabblePass(waiting.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(waiting.session.consecutive_passes).toBe(0)
  })

  it('a failed state read is an error, never an empty game', async () => {
    const db = setup()
    const from = db.supabase.from
    db.supabase.from = (t: string) =>
      t === 'scrabble_player_state'
        ? {
            select: () => ({
              eq: () => ({ order: () => Promise.resolve({ data: null, error: { message: 'boom' } }) }),
            }),
          }
        : from(t)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await processScrabblePass(db.supabase, 'G', 'A')
    spy.mockRestore()
    expect(result).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(db.rpcCalls).toEqual([])
  })

  it('a stalemate pass overtaken by a competing finish (session AND game published together) is lost: nothing of its own is written', async () => {
    const db = setup({ session: { turn_order: ['A', 'B'], current_turn_index: 0, consecutive_passes: 3 } })
    db.session.bag = []
    const publishedAt = '2026-01-01T00:00:09.000Z'
    db.hooks.beforeRpc = () => {
      // the competing finish is ATOMIC (finish_scrabble_session commits the session, the scores and the games publication together)
      db.session.phase = 'finished'
      db.session.updated_at = 'other-finish'
      db.session.status_message = 'Host ended the game.'
      db.states[1].score = 99
      db.game.status = 'finished'
      db.game.finished_at = publishedAt
      db.game.finish_bookkeeping = { finished_at: publishedAt, attempts: 0 }
    }
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(db.session.status_message).toBe('Host ended the game.')
    expect(db.states.map((st) => st.score)).toEqual([10, 99])
    expect(db.game.finished_at).toBe(publishedAt)
    expect(db.game.finish_bookkeeping).toEqual({ finished_at: publishedAt, attempts: 0 })
    expect(bookkeeping.calls).toBe(0)
    expect(db.directWrites).toEqual([])
  })

  it('a finish completes an interrupted departure (a seat still in the state table, no longer in the rotation) and ranks only the seated players', async () => {
    const db = setup({
      session: { turn_order: ['A', 'B'], current_turn_index: 0, consecutive_passes: 3 },
      states: [
        scrabbleState('sa', 'A', 0, { rack: ['A'], score: 10 }),
        scrabbleState('sb', 'B', 1, { rack: ['B'], score: 20 }),
        // a leave committed the shrunken rotation and stopped before deleting this row; its stale score is the highest
        scrabbleState('sx', 'X', 2, { rack: ['Q'], score: 900 }),
      ],
    })
    db.session.bag = []
    // passes 3 + 1 >= 2 seats * 2: the stalemate ends the round; the retry is not blocked by the half-done departure
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
    const writes = db.rpcCalls.find((c) => c.name === 'finish_scrabble_session')!.args.p_state_writes as {
      player_id: string
    }[]
    expect(writes.map((w) => w.player_id).sort()).toEqual(['A', 'B'])
    expect(db.session.winner_player_id).toBe('B')
    expect(db.states.map((st) => st.player_id)).toEqual(['A', 'B'])
    expect(db.game.status).toBe('finished')
    expect(db.game.finish_bookkeeping).not.toBeNull()
  })
})

describe('every way a round ends is ONE finish_scrabble_session call', () => {
  it('going out finishes through the function: scores, mover rack, final phase and the games flip land together', async () => {
    const db = setup({
      session: { bag: [] },
      racks: [['A', 'T'], ['Z']],
      scores: [10, 20],
    })

    const result = await processScrabblePlay(db.supabase, 'G', 'A', [tile(7, 7, 'A'), tile(7, 8, 'T')])

    expect(result).toEqual({})
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['finish_scrabble_session'])
    expect(db.directWrites).toEqual([])
    const call = db.rpcCalls[0].args
    expect(call.p_expected_updated_at).toBe('u0')
    // the final phase and the turn timing are the function's own: never in the patch
    expect(call.p_session_patch).not.toHaveProperty('phase')
    expect(call.p_session_patch).not.toHaveProperty('turn_deadline_at')
    expect(db.session.phase).toBe('finished')
    expect(db.game.status).toBe('finished')
    expect(bookkeeping.calls).toBe(1) // the bookkeeping the marker owes runs once the finish flipped the game
    // the mover went out: they collect the opponent's rack value, the opponent loses it (Z = 10)
    const a = db.states[0]
    const b = db.states[1]
    expect(a.rack).toEqual([])
    expect(a.score).toBe(22)
    expect(b.score).toBe(10)
    expect(db.session.winner_player_id).toBe('A')
  })

  it('a stalemate (everyone passed twice around) finishes with the rack penalties applied', async () => {
    const db = setup({ session: { bag: [], consecutive_passes: 3 }, racks: [['A'], ['Q']], scores: [10, 10] })
    await processScrabblePass(db.supabase, 'G', 'A')
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['finish_scrabble_session'])
    expect(db.session.phase).toBe('finished')
    expect(db.states[0].score).toBe(9) // A = 1
    expect(db.states[1].score).toBe(0) // Q = 10
    expect(db.session.winner_player_id).toBe('A')
  })

  it('a tie has no winner', async () => {
    const db = setup({ session: { bag: [], consecutive_passes: 3 }, racks: [[], []], scores: [10, 10] })
    await processScrabblePass(db.supabase, 'G', 'A')
    expect(db.session.is_tie).toBe(true)
    expect(db.session.winner_player_id).toBeNull()
  })

  it('the chess-clock flag-out of the last clock finishes through the function with the flagged seat written in the same call', async () => {
    const db = setup({
      session: {
        bag: [],
        clock_mode: 'chess',
        current_turn_index: 1,
        turn_started_at: new Date(Date.now() - 60_000).toISOString(),
      },
      game: { scrabble_clock_mode: 'chess', scrabble_clock_seconds: 300 },
      states: [
        scrabbleState('sa', 'A', 0, { rack: [], score: 40, clock_ms_remaining: 0, timed_out: true }),
        scrabbleState('sb', 'B', 1, { rack: [], score: 12, clock_ms_remaining: 2_000 }),
      ],
    })
    await processScrabbleExpireTurn(db.supabase, 'G')
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['finish_scrabble_session'])
    expect(db.states[1]).toMatchObject({ timed_out: true, clock_ms_remaining: 0 })
    expect(db.session.winner_player_id).toBe('A')
    expect(db.game.status).toBe('finished')
  })

  it('a finish that lost the claim to another action publishes nothing and is skipped', async () => {
    const db = setup({ session: { bag: [], consecutive_passes: 3 }, racks: [['A'], ['Q']] })
    db.hooks.beforeRpc = () => {
      db.session.updated_at = 'someone-else'
    }
    const result = await processScrabblePass(db.supabase, 'G', 'A')
    expect(result).toEqual({ skipped: true })
    expect(db.session.phase).toBe('playing')
    expect(db.game.status).toBe('active')
    expect(bookkeeping.calls).toBe(0)
    expect(db.directWrites).toEqual([])
  })

  it('a bookkeeping failure after the flip is logged, not a failed finish', async () => {
    const db = setup({ session: { bag: [], consecutive_passes: 3 }, racks: [['A'], ['Q']] })
    bookkeeping.error = 'lease renewal failed'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await processScrabblePass(db.supabase, 'G', 'A')
    expect(result).toEqual({})
    expect(db.game.status).toBe('finished')
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('the tiles of the round are the same before and after a finish', async () => {
    const db = setup({ session: { bag: [], consecutive_passes: 3 }, racks: [['A', 'B'], ['Q']] })
    const before = totalTiles(db.session, db.states)
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
    // the round really finished (not a no-op that trivially keeps the total)
    expect(db.session.phase).toBe('finished')
    expect(db.game.status).toBe('finished')
    expect(totalTiles(db.session, db.states)).toBe(before)
  })

  it('with no seated player there is nothing to rank: an error, never a round published without a winner', async () => {
    const db = setup({ session: { bag: [], consecutive_passes: 3, turn_order: ['A', 'B'] }, states: [] })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await processScrabblePass(db.supabase, 'G', 'A')
    spy.mockRestore()
    expect(result).toEqual({ error: INTERNAL_ERROR_MESSAGE })
    expect(db.session.phase).toBe('playing')
  })
})

describe('a host time extension', () => {
  it('publishes its status message with a plain version-guarded write, independent of apply_scrabble_move, and never fails after the duration committed', async () => {
    const db = setup({ game: { status: 'active', game_duration_seconds: 1800 } })
    // the move function is not installed yet / failing: the extension must not depend on it
    db.hooks.rpcError = 'function public.apply_scrabble_move does not exist'
    db.hooks.rpcErrorCode = '42883'
    const result = await extendScrabbleGameDuration(db.supabase, 'G', 600)
    expect(result).toEqual({ newDurationSeconds: 2400 })
    expect(db.rpcCalls).toEqual([])
    expect(db.game.game_duration_seconds).toBe(2400)
    expect(db.session.status_message).toMatch(/^Host added .* game continues\.$/)
  })

  it('does not overwrite a finish that commits between its session read and its announcement write', async () => {
    const db = setup({ game: { status: 'active', game_duration_seconds: 1800 } })
    expect(db.session.phase).toBe('playing')
    // the finish lands after the extension read the (playing) session and before its version-guarded write
    const from = db.supabase.from.bind(db.supabase)
    let finished = false
    db.supabase.from = (table: string) => {
      const builder = from(table)
      if (table !== 'scrabble_sessions') return builder
      const read = builder.maybeSingle.bind(builder)
      builder.maybeSingle = async () => {
        const row = await read()
        if (!finished) {
          finished = true
          const outcome = await db.supabase.rpc('finish_scrabble_session', {
            p_game_id: 'G',
            p_expected_updated_at: db.session.updated_at,
            p_session_patch: { status_message: 'Alice wins!', winner_player_id: 'A' },
            p_state_writes: [],
            p_round: null,
          })
          expect(outcome.data).toMatchObject({ status: 'finished' })
        }
        return row
      }
      return builder
    }
    expect(await extendScrabbleGameDuration(db.supabase, 'G', 600)).toEqual({ newDurationSeconds: 2400 })
    expect(finished).toBe(true)
    expect(db.game.game_duration_seconds).toBe(2400)
    expect(db.session.phase).toBe('finished')
    expect(db.session.status_message).toBe('Alice wins!')
  })

  it('does not overwrite a session that finished meanwhile', async () => {
    const db = setup({ game: { status: 'active', game_duration_seconds: 1800 }, session: { phase: 'finished' } })
    const before = db.session.status_message
    expect(await extendScrabbleGameDuration(db.supabase, 'G', 600)).toEqual({ newDurationSeconds: 2400 })
    expect(db.session.status_message).toBe(before)
  })
})

describe('the timer expiry carries the identity it observed', () => {
  const started = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
  const expiredGame = { status: 'active', session_started_at: started, game_duration_seconds: 1800, sessions_played: 2 }

  it('an expired game is finished through the function bound to the round and the limit it was decided with', async () => {
    const db = setup({ game: expiredGame })
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    expect(result).toEqual({ finished: true })
    expect(db.rpcCalls).toHaveLength(1)
    expect(db.rpcCalls[0].args.p_round).toEqual({
      session_started_at: started,
      sessions_played: 2,
      game_duration_seconds: 1800,
    })
    expect(db.session.phase).toBe('finished')
    expect(db.session.status_message).toContain("Time's up!")
    expect(db.game.status).toBe('finished')
  })

  it('a rematch after the snapshot is another round: nothing is finished (skipped), the new round is untouched', async () => {
    const db = setup({ game: { ...expiredGame, sessions_played: 3 } })
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    expect(result).toEqual({ finished: false })
    expect(db.session.phase).toBe('playing')
    expect(db.game.status).toBe('active')
  })

  it('an extension after the snapshot changed the limit: the expiry loses', async () => {
    const db = setup({ game: { ...expiredGame, game_duration_seconds: 3600 } })
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    expect(result).toEqual({ finished: false })
    expect(db.session.phase).toBe('playing')
  })

  it('a play that moved the session first wins: the expiry is skipped and the round keeps running', async () => {
    const db = setup({ game: expiredGame })
    db.hooks.beforeRpc = () => {
      db.session.updated_at = 'a-play-moved-it'
    }
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    expect(result).toEqual({ finished: false })
    expect(db.session.phase).toBe('playing')
    expect(db.game.status).toBe('active')
  })

  it('a round someone else already finished AND published is not finished again: nothing is re-tallied or written', async () => {
    const db = setup({
      game: { ...expiredGame, status: 'finished', finished_at: '2026-01-01T00:00:09.000Z' },
      session: { phase: 'finished', status_message: 'result' },
    })
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    expect(result).toEqual({ finished: true })
    expect(db.rpcCalls).toEqual([])
    expect(db.session.status_message).toBe('result')
    expect(db.states.map((s) => s.score)).toEqual([10, 20])
    expect(db.directWrites).toEqual([])
  })

  it('a finished session whose game is not published yet is not reported as an expiry that happened', async () => {
    const db = setup({ game: expiredGame, session: { phase: 'finished', status_message: 'result' } })
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    expect(result).toEqual({ finished: false })
    expect(db.game.status).toBe('active')
    expect(db.directWrites).toEqual([])
  })

  describe('an expiry that lost its claim to a pass and finds the round finished', () => {
    // the pass overtook the version; the round was then ended by another writer before the expiry rereads
    const lostToPass = (db: ReturnType<typeof setup>, extendTo?: number) => {
      db.hooks.beforeRpc = () => {
        db.session.updated_at = 'a-pass-moved-it'
      }
      db.hooks.afterRpc = () => {
        db.session.phase = 'finished'
        db.game.status = 'finished'
        db.game.finished_at = '2026-01-01T00:00:09.000Z'
        if (extendTo !== undefined) db.game.game_duration_seconds = extendTo
      }
    }

    it('acknowledges the finish while the time limit it was decided with still holds', async () => {
      const db = setup({ game: expiredGame })
      lostToPass(db)
      expect(await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)).toEqual({
        finished: true,
      })
      expect(db.directWrites).toEqual([])
    })

    it('does not report an expiry under a superseded limit (the host extended it and ended the round)', async () => {
      const db = setup({ game: expiredGame })
      lostToPass(db, 3600)
      expect(await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)).toEqual({
        finished: false,
      })
    })
  })

  it('a database failure is an error, not a skipped expiry', async () => {
    const db = setup({ game: expiredGame })
    db.hooks.rpcError = 'down'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    spy.mockRestore()
    expect(result).toEqual({ finished: false, error: INTERNAL_ERROR_MESSAGE })
  })

  it('a game that is not expired is not touched', async () => {
    const db = setup({
      game: { status: 'active', session_started_at: new Date().toISOString(), game_duration_seconds: 3600 },
    })
    const result = await finishExpiredScrabbleGame(db.supabase, {
      id: 'G',
      status: 'active',
      session_started_at: new Date().toISOString(),
      game_duration_seconds: 3600,
    } as never)
    expect(result).toEqual({ finished: false })
    expect(db.rpcCalls).toEqual([])
  })
})

describe('the host ending the game', () => {
  it('tallies and finishes through the function, bound to the round the host was authorized against', async () => {
    const db = setup({ game: { sessions_played: 4 } })
    const result = await finishScrabbleGameEarly(db.supabase, 'G', {
      sessionStartedAt: '2026-01-01T00:00:00.000Z',
      sessionsPlayed: 4,
    })
    expect(result).toEqual({ error: null })
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['finish_scrabble_session'])
    expect(db.rpcCalls[0].args.p_round).toEqual({ session_started_at: '2026-01-01T00:00:00.000Z', sessions_played: 4 })
    expect(db.session.phase).toBe('finished')
    expect(db.session.status_message).toContain('Host ended the game.')
  })

  it('a play that won the session race leaves the round running: skipped, so the route answers 409', async () => {
    const db = setup()
    db.hooks.beforeRpc = () => {
      db.session.updated_at = 'a-play-moved-it'
    }
    const result = await finishScrabbleGameEarly(db.supabase, 'G')
    expect(result).toEqual({ error: null, skipped: true })
    expect(db.session.phase).toBe('playing')
    expect(db.directWrites).toEqual([])
  })

  it('a rematch started meanwhile is not read as "someone finished it"', async () => {
    const db = setup({ game: { sessions_played: 5 } })
    const result = await finishScrabbleGameEarly(db.supabase, 'G', {
      sessionStartedAt: '2026-01-01T00:00:00.000Z',
      sessionsPlayed: 4,
    })
    expect(result).toEqual({ error: null, skipped: true })
    expect(db.session.phase).toBe('playing')
  })

  it('a finished and published round is not re-tallied or written again: success', async () => {
    const db = setup({
      game: { status: 'finished', finished_at: '2026-01-01T00:00:09.000Z' },
      session: { phase: 'finished', status_message: 'result' },
    })
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null })
    expect(db.rpcCalls).toEqual([])
    expect(db.session.status_message).toBe('result')
    expect(db.directWrites).toEqual([])
  })

  it('a finished session whose game is not published yet (a leave wrote it first) is skipped: no publication from here', async () => {
    const db = setup({ session: { phase: 'finished', status_message: 'result' } })
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null, skipped: true })
    expect(db.rpcCalls).toEqual([])
    expect(db.game.status).toBe('active')
    expect(db.game.finish_bookkeeping).toBeNull()
    expect(bookkeeping.calls).toBe(0)
  })

  it('a session that is gone (the game was deleted) is "Session not found", never a finish', async () => {
    const db = setup()
    db.game.id = 'DELETED'
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: 'Session not found' })
    expect(db.rpcCalls).toEqual([])
  })
})

describe('the turn expiry', () => {
  it('an overdue standard turn is a pass through the move function', async () => {
    const db = setup({ session: { turn_deadline_at: new Date(Date.now() - 1000).toISOString() } })
    expect(await processScrabbleExpireTurn(db.supabase, 'G')).toEqual({})
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['apply_scrabble_move'])
    expect(db.session.current_turn_index).toBe(1)
  })

  it('a turn that is not overdue is left alone', async () => {
    const db = setup({ session: { turn_deadline_at: new Date(Date.now() + 60_000).toISOString() } })
    expect(await processScrabbleExpireTurn(db.supabase, 'G')).toEqual({})
    expect(db.rpcCalls).toEqual([])
  })

  it('an expiry that lost its claim to a move is skipped (the engine result), not reported as an expiry that happened', async () => {
    const db = setup({ session: { turn_deadline_at: new Date(Date.now() - 1000).toISOString() } })
    db.hooks.beforeRpc = () => {
      db.session.updated_at = 'a-play-moved-it'
    }
    expect(await processScrabbleExpireTurn(db.supabase, 'G')).toEqual({ skipped: true })
    expect(db.session.current_turn_index).toBe(0)
  })

  it('an already finished round is a no-op', async () => {
    const db = setup({ session: { phase: 'finished' } })
    expect(await processScrabbleExpireTurn(db.supabase, 'G')).toEqual({})
    expect(db.rpcCalls).toEqual([])
  })
})

describe('a lost or repeated finish is only a success once the game is published as finished', () => {
  it('a leave that finished the session but has not published the game yet: skipped, never success', async () => {
    const db = setup()
    db.hooks.rpcResult = { status: 'lost', games_flipped: false }
    db.hooks.beforeRpc = () => {
      // the leave wrote phase `finished`; its games update has not happened
      db.session.phase = 'finished'
    }
    const result = await finishScrabbleGameEarly(db.supabase, 'G')
    expect(result).toEqual({ error: null, skipped: true })
    expect(db.game.status).toBe('active')
    expect(db.game.finished_at).toBeNull()
    expect(bookkeeping.calls).toBe(0)
  })

  it('the same for the timer expiry (whole-game expiry never reports a finished game that is still active)', async () => {
    const expiredGame = {
      status: 'active',
      timer_seconds: 0,
      game_duration_seconds: 60,
      session_started_at: '2026-01-01T00:00:00.000Z',
    }
    const db = setup({ game: expiredGame })
    db.hooks.rpcResult = { status: 'lost', games_flipped: false }
    db.hooks.beforeRpc = () => {
      db.session.phase = 'finished'
    }
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    expect(db.rpcCalls.map((c) => c.name)).toContain('finish_scrabble_session')
    expect(result).toEqual({ finished: false })
    expect(db.game.status).toBe('active')
  })

  it('a leave that deletes a seat and publishes the finish after the host read: the fixture answers lost, the engine rereads the published result', async () => {
    const db = setup()
    db.hooks.beforeRpc = () => {
      db.states.splice(0, 1)
      db.session.phase = 'finished'
      db.session.updated_at = 'leave-version'
      db.game.status = 'finished'
      db.game.finished_at = '2026-01-01T00:00:05.000Z'
    }
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null })
    expect(db.rpcCalls.map((c) => c.name)).toContain('finish_scrabble_session')
  })

  it('a leave that removes the PROPOSED WINNER and publishes the finish after the host read: lost, not invalid/winner', async () => {
    // B leads (20 > 10), so the host proposes B; B then leaves (rotation shrinks, row deleted) and the leave publishes the finish
    const db = setup()
    db.hooks.beforeRpc = () => {
      db.session.turn_order = ['A']
      db.states.splice(1, 1)
      db.session.phase = 'finished'
      db.session.updated_at = 'leave-version'
      db.game.status = 'finished'
      db.game.finished_at = '2026-01-01T00:00:05.000Z'
    }
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null })
    const call = db.rpcCalls.find((c) => c.name === 'finish_scrabble_session')
    expect((call?.args.p_session_patch as Row).winner_player_id).toBe('B')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('a finished session is always a lost claim (never invalid), a current-version call with a missing target on a live one is invalid', async () => {
    const finished = setup({ session: { phase: 'finished' } })
    const call = (db: ReturnType<typeof setup>, version: unknown, writes: Row[]) =>
      db.supabase.rpc('finish_scrabble_session', {
        p_game_id: 'G',
        p_expected_updated_at: version,
        p_session_patch: {},
        p_state_writes: writes,
        p_round: null,
      })
    const dead = [{ player_id: '00000000-0000-4000-8000-00000000dead', score: 1 }]
    expect((await call(finished, 'older', dead)).data).toMatchObject({ status: 'lost', games_flipped: false })
    expect((await call(finished, finished.session.updated_at, [])).data).toMatchObject({
      status: 'lost',
      games_flipped: false,
    })
    expect(finished.game.status).toBe('active')
    const live = setup()
    expect((await call(live, 'older', dead)).data).toMatchObject({ status: 'lost' })
    expect((await call(live, live.session.updated_at, dead)).data).toMatchObject({
      status: 'invalid',
      reason: 'state_write',
    })
  })

  it('a lost finish whose game another writer published as finished is a success', async () => {
    const db = setup()
    db.hooks.rpcResult = { status: 'lost', games_flipped: false }
    db.hooks.beforeRpc = () => {
      db.session.phase = 'finished'
      db.game.status = 'finished'
      db.game.finished_at = '2026-01-01T00:00:05.000Z'
    }
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null })
  })
})

describe('the fixture mirrors the database on version and rotation', () => {
  it('a direct session write that supplies the stored timestamp still advances the version', async () => {
    const db = setup()
    const before = db.session.updated_at
    await db.supabase.from('scrabble_sessions').update({ updated_at: before, status_message: 'x' }).eq('game_id', 'G')
    expect(db.session.updated_at).not.toBe(before)
    const stale = await db.supabase.rpc('apply_scrabble_move', {
      p_game_id: 'G',
      p_expected_updated_at: before,
      p_session_patch: {},
      p_state_writes: [],
      p_start_turn_clock: false,
    })
    expect(stale.data).toMatchObject({ status: 'lost' })
  })

  it('a direct write that supplies a DIFFERENT timestamp advances from the stored token, above a seeded vN', async () => {
    const db = setup({ session: { updated_at: 'v1' } })
    await db.supabase.from('scrabble_sessions').update({ updated_at: 'other', status_message: 'x' }).eq('game_id', 'G')
    const after = db.session.updated_at
    expect(after).not.toBe('v1')
    expect(after).not.toBe('other')
    const move = (version: unknown) =>
      db.supabase.rpc('apply_scrabble_move', {
        p_game_id: 'G',
        p_expected_updated_at: version,
        p_session_patch: {},
        p_state_writes: [],
        p_start_turn_clock: false,
      })
    expect((await move('v1')).data).toEqual({ status: 'lost' })
    // a seeded v7 stays below every token the fixture generates afterwards
    const seeded = setup({ session: { updated_at: 'v7' } })
    await seeded.supabase.from('scrabble_sessions').update({ status_message: 'x' }).eq('game_id', 'G')
    expect(seeded.session.updated_at).toBe('v8')
    expect((await move(after)).data).toEqual({ status: 'applied' })
  })

  it('a finish rejects a changed rotation and a changed clock mode and accepts the stored rotation', async () => {
    const db = setup()
    const call = (patch: Row) =>
      db.supabase.rpc('finish_scrabble_session', {
        p_game_id: 'G',
        p_expected_updated_at: db.session.updated_at,
        p_session_patch: patch,
        p_state_writes: [],
        p_round: null,
      })
    expect((await call({ turn_order: ['B'] })).data).toMatchObject({ status: 'invalid', reason: 'turn_order' })
    expect((await call({ clock_mode: 'chess' })).data).toMatchObject({ status: 'invalid' })
    expect(db.game.status).toBe('active')
    expect((await call({ turn_order: db.session.turn_order })).data).toMatchObject({ status: 'finished' })
  })
})

describe('every setup gets its own player roster', () => {
  it('removing a player from one fixture does not shrink the next', () => {
    const a = setup()
    a.players.splice(0, a.players.length, ...a.players.filter((p) => p.id !== 'B'))
    expect(setup().players.map((p) => p.id)).toEqual(['A', 'B'])
  })
})

describe('a game deleted after the read is a lost claim, not an error', () => {
  // an admin delete cascades the session; the function answers `invalid/game_missing` for it (the fixture, like the real one, compares the id)
  const deleteAfterRead = (db: ReturnType<typeof setup>) => {
    db.hooks.beforeRpc = () => {
      db.game.id = 'DELETED'
    }
  }

  it.each([
    ['pass', (db: ReturnType<typeof setup>) => processScrabblePass(db.supabase, 'G', 'A')],
    ['exchange', (db: ReturnType<typeof setup>) => processScrabbleExchange(db.supabase, 'G', 'A', [0])],
  ])('a %s whose game was deleted meanwhile is skipped (no 500)', async (_name, run) => {
    const db = setup({ session: { bag: ['X', 'Y', 'Z', 'Q', 'J', 'V', 'W', 'B'] } })
    deleteAfterRead(db)
    expect(await run(db)).toEqual({ skipped: true })
  })

  it('a host finish whose game was deleted meanwhile is skipped (the 409 case), not an internal error', async () => {
    const db = setup()
    deleteAfterRead(db)
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null, skipped: true })
  })
})

describe('the in-memory database answers like the real functions', () => {
  const finishCall = (db: ReturnType<typeof setup>, writes: Row[], patch: Row = {}, gameId = 'G') =>
    db.supabase.rpc('finish_scrabble_session', {
      p_game_id: gameId,
      p_expected_updated_at: db.session.updated_at,
      p_session_patch: patch,
      p_state_writes: writes,
      p_round: null,
    })

  it('a request naming another game is invalid/game_missing and writes nothing (move and finish)', async () => {
    const db = setup()
    const before = JSON.stringify([db.session, db.states, db.game])
    const move = await db.supabase.rpc('apply_scrabble_move', {
      p_game_id: 'NOPE',
      p_expected_updated_at: db.session.updated_at,
      p_session_patch: {},
      p_state_writes: [],
      p_start_turn_clock: false,
    })
    expect(move.data).toEqual({ status: 'invalid', reason: 'game_missing' })
    expect((await finishCall(db, [], {}, 'NOPE')).data).toMatchObject({ status: 'invalid', reason: 'game_missing' })
    expect(JSON.stringify([db.session, db.states, db.game])).toBe(before)
    // the id is matched case-insensitively like the real functions
    expect((await finishCall(db, [], {}, 'g')).data).toMatchObject({ status: 'finished' })
  })

  it('matches a write target by uuid value: an uppercase spelling is the same seat, and the same seat twice is a duplicate', async () => {
    const [ua, ub] = ['0aaaaaaa-0000-4000-8000-00000000000a', '0bbbbbbb-0000-4000-8000-00000000000b']
    const seated = () =>
      makeScrabbleDb({
        session: scrabbleSession({ turn_order: [ua, ub], bag: ['X'] }),
        states: [
          scrabbleState('sa', ua, 0, { rack: ['A'], score: 1 }),
          scrabbleState('sb', ub, 1, { rack: ['B'], score: 2 }),
        ],
        players: [
          { id: ua, name: 'Alice' },
          { id: ub, name: 'Bob' },
        ],
      })
    const db = seated()
    expect((await finishCall(db, [{ player_id: ua.toUpperCase(), score: 9 }])).data).toMatchObject({
      status: 'finished',
    })
    expect(db.states[0].score).toBe(9)
    const dup = seated()
    expect(
      (
        await finishCall(dup, [
          { player_id: ua, score: 3 },
          { player_id: ua.toUpperCase(), score: 4 },
        ])
      ).data
    ).toMatchObject({ status: 'invalid', reason: 'state_write_duplicate' })
    // the move answers the same reason, after it has looked the targets up (a duplicate of a MISSING seat is a missing target)
    const dupMove = seated()
    const moveWith = (db: ReturnType<typeof seated>, writes: Row[]) =>
      db.supabase.rpc('apply_scrabble_move', {
        p_game_id: 'G',
        p_expected_updated_at: db.session.updated_at,
        p_session_patch: {},
        p_state_writes: writes,
        p_start_turn_clock: false,
      })
    expect(
      (
        await moveWith(dupMove, [
          { player_id: ua, score: 3 },
          { player_id: ua.toUpperCase(), score: 4 },
        ])
      ).data
    ).toEqual({ status: 'invalid', reason: 'state_write_duplicate' })
    const ghost = '0ccccccc-0000-4000-8000-00000000000c'
    expect(
      (
        await moveWith(seated(), [
          { player_id: ghost, score: 3 },
          { player_id: ghost, score: 4 },
        ])
      ).data
    ).toEqual({ status: 'invalid', reason: 'state_write' })
  })

  it('answers a player-state read for another game with no rows, and the matching read with the racks', async () => {
    const db = setup()
    const read = (gameId: string) => db.supabase.from('scrabble_player_state').select('*').eq('game_id', gameId)
    expect((await read('OTHER')).data).toEqual([])
    expect((await read('G')).data).toHaveLength(2)
    const players = (gameId: string) => db.supabase.from('players').select('id').eq('game_id', gameId)
    expect((await players('OTHER')).data).toEqual([])
    expect((await players('G')).data).toHaveLength(2)
  })

  it('a malformed scalar or tile in a state write is invalid and publishes nothing', async () => {
    for (const bad of [
      { player_id: 'A', score: '9' },
      { player_id: 'A', score: 1.5 },
      { player_id: 'A', clock_ms_remaining: '5' },
      { player_id: 'A', timed_out: 'no' },
      { player_id: 'A', stats: [] },
      { player_id: 'A', extra: 1 },
      { player_id: 'A', rack: [''] },
      { player_id: 'A', rack: ['AB'] },
      { player_id: 'A', rack: [' '] },
    ]) {
      const db = setup()
      expect((await finishCall(db, [bad])).data).toMatchObject({ status: 'invalid', reason: 'state_write' })
      expect(db.game.status).toBe('active')
    }
    const ok = setup()
    expect((await finishCall(ok, [{ player_id: 'A', score: 9 }])).data).toMatchObject({ status: 'finished' })
    expect(ok.states[0].score).toBe(9)
  })

  it('a patch that changes the tiles is invalid and publishes nothing', async () => {
    const db = setup({ session: { bag: ['X', 'Y'] } })
    expect((await finishCall(db, [], { bag: [] })).data).toMatchObject({ status: 'invalid', reason: 'tiles' })
    expect(db.game.status).toBe('active')
    expect(db.game.finish_bookkeeping).toBeNull()
    expect((await finishCall(db, [])).data).toMatchObject({ status: 'finished', games_flipped: true })
  })

  describe('a patch the database rejects as malformed is rejected by both functions before anything is written', () => {
    const move = (db: ReturnType<typeof setup>, patch: Row, writes: Row[] = []) =>
      db.supabase.rpc('apply_scrabble_move', {
        p_game_id: 'G',
        p_expected_updated_at: db.session.updated_at,
        p_session_patch: patch,
        p_state_writes: writes,
        p_start_turn_clock: false,
      })
    const fullBoard = (cell: unknown = null) => Array.from({ length: 15 }, () => Array.from({ length: 15 }, () => cell))

    it.each([
      ['an empty board', { board: [] }],
      ['a board with 14 rows', { board: fullBoard().slice(1) }],
      ['a ragged row', { board: [fullBoard()[0].slice(1), ...fullBoard().slice(1)] }],
      ['a cell that is not a tile object', { board: fullBoard('A') }],
      ['a tile without a boolean isBlank', { board: fullBoard({ letter: 'A', isBlank: 'false' }) }],
      // an occupied square needs one visible letter (the tile total of these boards is checked after the shape, so the reason is the shape)
      ['a tile with an empty letter', { board: fullBoard({ letter: '', isBlank: false }) }],
      ['a tile with a multi-character letter', { board: fullBoard({ letter: 'AB', isBlank: false }) }],
      // five entries like the fixture's bag: the count is unchanged, so only the shape guard (not tile conservation) can reject these
      ['an empty bag entry', { bag: ['X', 'Y', 'Z', 'Q', ''] }],
      ['a multi-character bag entry', { bag: ['X', 'Y', 'Z', 'Q', 'XY'] }],
      ['a last_move without tiles', { last_move: { player_id: 'A', kind: 'play', words: ['AB'], score: 3 } }],
      [
        'a last_move with a mistyped kind',
        { last_move: { player_id: 'A', kind: 'x', words: [], score: 3, tiles: [] } },
      ],
    ] as [string, Row][])('%s', async (_name, patch) => {
      const a = setup()
      expect((await finishCall(a, [], patch)).data).toMatchObject({ status: 'invalid', reason: 'json_shape' })
      expect(a.game.status).toBe('active')
      expect(a.session.phase).toBe('playing')
      const b = setup()
      const before = JSON.stringify([b.session, b.states])
      expect((await move(b, patch)).data).toMatchObject({ status: 'invalid', reason: 'json_shape' })
      expect(JSON.stringify([b.session, b.states])).toBe(before)
    })

    it.each([['consecutive_passes'], ['current_turn_index'], ['is_tie'], ['bag'], ['board']])(
      'a null %s is invalid/null_required_column and writes nothing (move and finish)',
      async (column) => {
        const a = setup()
        expect((await finishCall(a, [], { [column]: null })).data).toMatchObject({
          status: 'invalid',
          reason: 'null_required_column',
        })
        expect(a.game.status).toBe('active')
        const b = setup()
        const before = JSON.stringify([b.session, b.states])
        expect((await move(b, { [column]: null })).data).toMatchObject({
          status: 'invalid',
          reason: 'null_required_column',
        })
        expect(JSON.stringify([b.session, b.states])).toBe(before)
      }
    )

    it('a zero counter and an omitted counter are accepted (only a null is rejected)', async () => {
      const db = setup()
      expect((await move(db, { consecutive_passes: 0 })).data).toMatchObject({ status: 'applied' })
      expect((await move(db, { status_message: 'x' })).data).toMatchObject({ status: 'applied' })
    })

    it('a negative consecutive_passes is invalid/patch_value and writes nothing (move and finish); zero stays valid', async () => {
      for (const bad of [-100, -1, '-3']) {
        const a = setup()
        expect((await finishCall(a, [], { consecutive_passes: bad })).data).toMatchObject({
          status: 'invalid',
          reason: 'patch_value',
        })
        expect(a.game.status).toBe('active')
        const b = setup()
        const before = JSON.stringify([b.session, b.states])
        expect((await move(b, { consecutive_passes: bad })).data).toMatchObject({
          status: 'invalid',
          reason: 'patch_value',
        })
        expect(JSON.stringify([b.session, b.states])).toBe(before)
      }
    })

    it('a malformed write list is payload_shape, a malformed entry is state_write (move and finish)', async () => {
      for (const writes of [{}, null, 'x']) {
        const a = setup()
        const stale = await a.supabase.rpc('finish_scrabble_session', {
          p_game_id: 'G',
          p_expected_updated_at: 'stale',
          p_session_patch: {},
          p_state_writes: writes,
          p_round: null,
        })
        expect(stale.data).toMatchObject({ status: 'invalid', reason: 'payload_shape' })
        expect((await finishCall(a, writes as unknown as Row[], {})).data).toMatchObject({
          status: 'invalid',
          reason: 'payload_shape',
        })
        expect((await move(setup(), {}, writes as unknown as Row[])).data).toMatchObject({
          status: 'invalid',
          reason: 'payload_shape',
        })
      }
      expect((await move(setup(), {}, [{ player_id: 'A', bogus: 1 }])).data).toMatchObject({
        status: 'invalid',
        reason: 'state_write',
      })
    })

    it('a supplied turn_order is shape-checked before it is compared and before the version guard (patch_value)', async () => {
      for (const bad of [[], 'A', [['A', 'B']], [5, 6]]) {
        const a = setup()
        expect((await finishCall(a, [], { turn_order: bad })).data).toMatchObject({
          status: 'invalid',
          reason: 'patch_value',
        })
        expect(a.game.status).toBe('active')
        // a stale version does not hide the malformed payload
        const stale = await a.supabase.rpc('finish_scrabble_session', {
          p_game_id: 'G',
          p_expected_updated_at: 'stale',
          p_session_patch: { turn_order: bad },
          p_state_writes: [],
          p_round: null,
        })
        expect(stale.data).toMatchObject({ status: 'invalid', reason: 'patch_value' })
        expect((await move(setup(), { turn_order: bad })).data).toMatchObject({
          status: 'invalid',
          reason: 'patch_value',
        })
      }
      // well-formed but different stays turn_order; unchanged stays valid
      expect((await move(setup(), { turn_order: ['B', 'A'] })).data).toMatchObject({
        status: 'invalid',
        reason: 'turn_order',
      })
      expect((await move(setup(), { turn_order: ['A', 'B'] })).data).toMatchObject({ status: 'applied' })
    })

    it('a rotation with a null seat is invalid/turn_index and the move writes nothing; a non-null handoff applies', async () => {
      const db = setup()
      db.session.turn_order = ['A', null]
      const before = JSON.stringify([db.session, db.states])
      expect((await move(db, { current_turn_index: 1 })).data).toMatchObject({
        status: 'invalid',
        reason: 'turn_index',
      })
      expect(JSON.stringify([db.session, db.states])).toBe(before)
      const ok = setup({ game: { timer_seconds: 30 } })
      expect((await move(ok, { current_turn_index: 1 })).data).toMatchObject({ status: 'applied' })
    })

    it.each([['consecutive_passes'], ['current_turn_index']])(
      'a %s PostgreSQL cannot store as an integer is invalid/patch_value and writes nothing (move and finish); numbers and numeric text stay valid',
      async (column) => {
        for (const bad of ['zero', 1.5, true, 2147483648]) {
          const a = setup()
          expect((await finishCall(a, [], { [column]: bad })).data).toMatchObject({
            status: 'invalid',
            reason: 'patch_value',
          })
          expect(a.game.status).toBe('active')
          const b = setup()
          const before = JSON.stringify([b.session, b.states])
          expect((await move(b, { [column]: bad })).data).toMatchObject({ status: 'invalid', reason: 'patch_value' })
          expect(JSON.stringify([b.session, b.states])).toBe(before)
        }
        expect((await move(setup(), { [column]: 0 })).data).toMatchObject({ status: 'applied' })
        const text = setup()
        expect((await move(text, { [column]: '1' })).data).toMatchObject({ status: 'applied' })
        // the database stores the converted integer, never the text
        expect(text.session[column]).toBe(1)
        const text0 = setup()
        expect((await finishCall(text0, [], { [column]: ' 0 ' })).data).toMatchObject({ status: 'finished' })
        expect(text0.session[column]).toBe(0)
      }
    )

    it('a same-seat text turn index keeps the turn deadline (the database compares the converted integer)', async () => {
      const db = setup({ game: { timer_seconds: 30 } })
      db.session.turn_deadline_at = '2020-01-01T00:00:00.000Z'
      expect((await move(db, { current_turn_index: '0' })).data).toMatchObject({ status: 'applied' })
      expect(db.session.current_turn_index).toBe(0)
      expect(db.session.turn_deadline_at).toBe('2020-01-01T00:00:00.000Z')
      // a real seat change through text still restarts it
      expect((await move(db, { current_turn_index: '1' })).data).toMatchObject({ status: 'applied' })
      expect(db.session.current_turn_index).toBe(1)
      expect(Date.parse(db.session.turn_deadline_at as string)).toBeGreaterThan(Date.now())
    })

    it('a turn change stamps the next seat clock even without p_start_turn_clock; a same-seat move keeps the deadline', async () => {
      const db = setup({ game: { timer_seconds: 30 } })
      db.session.turn_deadline_at = '2020-01-01T00:00:00.000Z'
      expect((await move(db, { status_message: 'same seat' })).data).toMatchObject({ status: 'applied' })
      expect(db.session.turn_deadline_at).toBe('2020-01-01T00:00:00.000Z')
      expect((await move(db, { current_turn_index: 1 })).data).toMatchObject({ status: 'applied' })
      expect(Date.parse(db.session.turn_deadline_at as string)).toBeGreaterThan(Date.now())
    })

    it('a winner outside the locked rotation is invalid; a seated winner and a tie (null) are accepted', async () => {
      const db = setup({ players: [...NAMES, { id: 'C', name: 'Cara' }] })
      // C left the rotation but still has a players row (the leave has not deleted it yet)
      db.session.turn_order = ['A', 'B']
      expect((await finishCall(db, [], { winner_player_id: 'C' })).data).toMatchObject({
        status: 'invalid',
        reason: 'winner',
      })
      expect(db.game.status).toBe('active')
      expect((await move(db, { winner_player_id: 'C' })).data).toMatchObject({ status: 'invalid', reason: 'winner' })
      expect((await finishCall(db, [], { winner_player_id: null, is_tie: true })).data).toMatchObject({
        status: 'finished',
      })
    })

    it('a winner must also be a player of the game: a rotation seat without a players row is invalid/winner', async () => {
      const db = setup()
      db.players.splice(0, db.players.length, ...db.players.filter((p) => p.id !== 'B'))
      expect((await finishCall(db, [], { winner_player_id: 'B' })).data).toMatchObject({
        status: 'invalid',
        reason: 'winner',
      })
      expect((await move(db, { winner_player_id: 'B' })).data).toMatchObject({ status: 'invalid', reason: 'winner' })
      expect(db.game.status).toBe('active')
      expect((await finishCall(db, [], { winner_player_id: 'A' })).data).toMatchObject({ status: 'finished' })
    })

    it("an occupied board square names its letter: '?' (the unassigned blank) is a malformed board, assigned letters are valid", async () => {
      const db = setup()
      const boardWith = (letter: string) => {
        const board = (db.session.board as unknown[][]).map((r) => [...r])
        board[7][7] = { letter, isBlank: true }
        return board
      }
      expect((await finishCall(db, [], { board: boardWith('?') })).data).toMatchObject({
        status: 'invalid',
        reason: 'json_shape',
      })
      expect((await move(db, { board: boardWith('?') })).data).toMatchObject({
        status: 'invalid',
        reason: 'json_shape',
      })
    })

    it('a departed seat is outside the round: no state write to it, and its rack is not counted (finish and move)', async () => {
      const db = setup({ session: { bag: ['X'] }, racks: [['A'], ['B']] })
      db.session.turn_order = ['A'] // B left the rotation; its row survives until the finish deletes it
      const intoB = [{ player_id: 'B', rack: ['B', 'X'] }]
      expect((await finishCall(db, intoB, { bag: [] })).data).toMatchObject({
        status: 'invalid',
        reason: 'state_write',
      })
      const moved = await db.supabase.rpc('apply_scrabble_move', {
        p_game_id: 'G',
        p_expected_updated_at: db.session.updated_at,
        p_session_patch: { bag: [] },
        p_state_writes: intoB,
        p_start_turn_clock: false,
      })
      expect(moved.data).toMatchObject({ status: 'invalid', reason: 'state_write' })
      // a dropped bag tile is not hidden by the departed rack, a tile into a seated rack is fine
      expect((await finishCall(db, [], { bag: [] })).data).toMatchObject({ status: 'invalid', reason: 'tiles' })
      expect(db.game.status).toBe('active')
      expect((await finishCall(db, [{ player_id: 'A', rack: ['A', 'X'] }], { bag: [] })).data).toMatchObject({
        status: 'finished',
      })
      expect(db.states.map((s) => s.player_id)).toEqual(['A'])
    })

    it('p_round: unknown keys, a non-object and bad value types are invalid/round; null and matching snake_case keys pass', async () => {
      const call = (round: unknown) => {
        const db = setup()
        return db.supabase
          .rpc('finish_scrabble_session', {
            p_game_id: 'G',
            p_expected_updated_at: db.session.updated_at,
            p_session_patch: {},
            p_state_writes: [],
            p_round: round,
          })
          .then((r: { data: unknown }) => ({ r: r.data, status: db.game.status }))
      }
      for (const bad of [
        { sessionStartedAt: null },
        { session_started_at: null, extra: 1 },
        [],
        'x',
        { sessions_played: '1' },
        { sessions_played: 1.5 },
        { session_started_at: 5 },
        { session_started_at: 'not a date' },
      ]) {
        const out = await call(bad)
        expect(out.r).toMatchObject({ status: 'invalid', reason: 'round', games_flipped: false })
        expect(out.status).toBe('active')
      }
      expect((await call(null)).r).toMatchObject({ status: 'finished' })
      expect(
        (
          await call({
            sessions_played: 1,
            session_started_at: '2026-01-01T00:00:00.000Z',
            game_duration_seconds: null,
          })
        ).r
      ).toMatchObject({ status: 'finished' })
      expect((await call({ sessions_played: 2 })).r).toMatchObject({ status: 'lost', reason: 'round' })
      // the round start is compared as an instant (the function casts to timestamptz), not as text
      expect((await call({ session_started_at: '2026-01-01T00:00:00+00:00' })).r).toMatchObject({ status: 'finished' })
      expect((await call({ session_started_at: '2026-01-01T01:00:00+01:00' })).r).toMatchObject({ status: 'finished' })
      expect((await call({ session_started_at: '2026-01-01T00:00:01Z' })).r).toMatchObject({
        status: 'lost',
        reason: 'round',
      })
      expect((await call({ session_started_at: null })).r).toMatchObject({ status: 'lost', reason: 'round' })
    })

    it('a clock mode change is a protected column, not a shape problem', async () => {
      const db = setup()
      expect((await finishCall(db, [], { clock_mode: 'chess' })).data).toMatchObject({
        status: 'invalid',
        reason: 'patch_column: clock_mode',
      })
      expect((await move(db, { clock_mode: 'chess' })).data).toMatchObject({ status: 'invalid' })
    })

    it('an omitted board, a valid 15 x 15 board and a blank (?) bag entry are accepted', async () => {
      const db = setup()
      expect((await move(db, { bag: ['?', 'Y', 'Z', 'Q', 'J'], status_message: 'ok' })).data).toMatchObject({
        status: 'applied',
      })
      expect((await move(db, { board: fullBoard() })).data).toMatchObject({ status: 'applied' })
      const withTile = fullBoard()
      withTile[7][7] = { letter: 'A', isBlank: false }
      // one tile on the board without a matching rack / bag change: the tile total changes, which is its own rejection
      expect((await move(db, { board: withTile })).data).toMatchObject({ status: 'invalid', reason: 'tiles' })
    })
  })

  it('a direct session update honors its version filter: a second update on the old version matches nothing', async () => {
    const db = setup()
    const update = (version: unknown) =>
      db.supabase.from('scrabble_sessions').update({ status_message: 'x' }).eq('game_id', 'G').eq('updated_at', version)
    expect((await update('u0')).data).toHaveLength(1)
    const advanced = db.session.updated_at
    expect(advanced).not.toBe('u0')
    expect((await update('u0')).data).toEqual([])
    expect(db.session.updated_at).toBe(advanced)
    // filtered only by the right game id it still succeeds; another game id matches nothing
    expect(
      (await db.supabase.from('scrabble_sessions').update({ status_message: 'y' }).eq('game_id', 'G')).data
    ).toHaveLength(1)
    expect(
      (await db.supabase.from('scrabble_sessions').update({ status_message: 'z' }).eq('game_id', 'OTHER')).data
    ).toEqual([])
  })

  it.each(['u0', 'v1'])(
    'the first direct write invalidates a seeded %s version (the trigger always advances it)',
    async (seed) => {
      const db = setup({ session: { updated_at: seed } })
      const update = (version: unknown) =>
        db.supabase
          .from('scrabble_sessions')
          .update({ status_message: 'x' })
          .eq('game_id', 'G')
          .eq('updated_at', version)
      expect((await update(seed)).data).toHaveLength(1)
      expect(db.session.updated_at).not.toBe(seed)
      // a move holding the pre-write token is stale
      const stale = await db.supabase.rpc('apply_scrabble_move', {
        p_game_id: 'G',
        p_expected_updated_at: seed,
        p_session_patch: {},
        p_state_writes: [],
        p_start_turn_clock: false,
      })
      expect(stale.data).toEqual({ status: 'lost' })
    }
  )

  it('the round start is compared at microsecond precision, an offset notwithstanding', async () => {
    const call = (started: string) => {
      const db = setup({ game: { session_started_at: '2026-01-01T00:00:00.000001Z' } })
      return db.supabase
        .rpc('finish_scrabble_session', {
          p_game_id: 'G',
          p_expected_updated_at: db.session.updated_at,
          p_session_patch: {},
          p_state_writes: [],
          p_round: { session_started_at: started },
        })
        .then((r: { data: unknown }) => ({ r: r.data, status: db.game.status }))
    }
    expect((await call('2026-01-01T00:00:00.000002Z')).r).toMatchObject({ status: 'lost', reason: 'round' })
    expect((await call('2026-01-01T00:00:00.000002Z')).status).toBe('active')
    expect((await call('2026-01-01T00:00:00.000001Z')).r).toMatchObject({ status: 'finished' })
    expect((await call('2026-01-01T01:00:00.000001+01:00')).r).toMatchObject({ status: 'finished' })
  })

  it('a session that no longer belongs to the game is invalid/session_missing for both functions and nothing is published', async () => {
    const db = setup()
    db.session.game_id = 'OTHER'
    const move = await db.supabase.rpc('apply_scrabble_move', {
      p_game_id: 'G',
      p_expected_updated_at: db.session.updated_at,
      p_session_patch: {},
      p_state_writes: [],
      p_start_turn_clock: false,
    })
    expect(move.data).toEqual({ status: 'invalid', reason: 'session_missing' })
    const finish = await db.supabase.rpc('finish_scrabble_session', {
      p_game_id: 'G',
      p_expected_updated_at: db.session.updated_at,
      p_session_patch: {},
      p_state_writes: [],
      p_round: null,
    })
    expect(finish.data).toEqual({ status: 'invalid', reason: 'session_missing', games_flipped: false })
    expect(db.game.status).toBe('active')
    expect(db.session.phase).toBe('playing')
  })

  it('a write to a missing target is invalid/state_write even when Admin End already published the game', async () => {
    const db = setup({ game: { status: 'finished', finished_at: '2026-01-01T00:00:00.000Z' } })
    const out = await db.supabase.rpc('finish_scrabble_session', {
      p_game_id: 'G',
      p_expected_updated_at: db.session.updated_at,
      p_session_patch: { status_message: 'x' },
      p_state_writes: [{ player_id: '00000000-0000-4000-8000-000000000000', score: 1 }],
      p_round: null,
    })
    expect(out.data).toEqual({ status: 'invalid', reason: 'state_write', games_flipped: false })
    expect(db.session.phase).toBe('playing')
  })
})
