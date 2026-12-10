import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  canScrabblePlayAgain,
  decideScrabblePlayAgain,
  isScrabbleResetRoundCurrent,
  finishExpiredScrabbleGame,
  finishScrabbleGameEarly,
  processScrabbleExchange,
  processScrabbleExpireTurn,
  processScrabblePass,
  processScrabblePlay,
  removeScrabblePlayer,
} from './scrabble'
import { DB_UPDATING_MESSAGE, INTERNAL_ERROR_MESSAGE } from './api-errors'
import { makeScrabbleDb, scrabbleSession, scrabbleState, totalTiles, type Row } from '@/test-support/scrabble-db'

vi.mock('server-only', () => ({}))
const bookkeeping = vi.hoisted(() => ({
  calls: 0,
  error: undefined as string | undefined,
  /** Runs when the post-finish bookkeeping starts, i.e. after the finish function has returned. */
  onRun: undefined as (() => void) | undefined,
}))
vi.mock('@/lib/game-finish', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/game-finish')>()),
  recoverFinishBookkeeping: async () => {
    bookkeeping.calls += 1
    bookkeeping.onRun?.()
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
    players: NAMES,
    game: o.game,
  })
}

const tile = (row: number, col: number, letter: string) => ({ row, col, letter, isBlank: false })

beforeEach(() => {
  bookkeeping.calls = 0
  bookkeeping.error = undefined
  bookkeeping.onRun = undefined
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

  it('a stalemate pass whose version was overtaken by the writer that finished the round is lost: nothing is published for it', async () => {
    const db = setup({ session: { turn_order: ['A', 'B'], current_turn_index: 0, consecutive_passes: 3 } })
    db.session.bag = []
    db.hooks.beforeRpc = () => {
      // B's pass committed first and finished the session (its games flip is still pending); every seat of A's payload still exists
      db.session.phase = 'finished'
      db.session.updated_at = 'b-finished-it'
    }
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(db.game.status).toBe('active')
    expect(db.game.finish_bookkeeping ?? null).toBeNull()
    expect(bookkeeping.calls).toBe(0)
  })

  it('a finish waits for a departing seat (still in the state table, no longer in the rotation) and then ranks only the seated players', async () => {
    const db = setup({
      session: { turn_order: ['A', 'B'], current_turn_index: 0, consecutive_passes: 3 },
      states: [
        scrabbleState('sa', 'A', 0, { rack: ['A'], score: 10 }),
        scrabbleState('sb', 'B', 1, { rack: ['B'], score: 20 }),
        // a leave shrank the rotation but has not deleted this row yet; its stale score is the highest
        scrabbleState('sx', 'X', 2, { rack: ['Q'], score: 900 }),
      ],
    })
    db.session.bag = []
    // passes 4 >= 2 seats * 2: the stalemate ends the round, but the leaver's row is still there: lost, nothing published
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({ skipped: true })
    expect(db.session.phase).toBe('playing')
    expect(db.game.status).toBe('active')
    expect(db.game.finish_bookkeeping).toBeNull()
    // the leave deletes the seat: the retry publishes and never ranks or writes it
    db.states.splice(2, 1)
    expect(await processScrabblePass(db.supabase, 'G', 'A')).toEqual({})
    const finish = db.rpcCalls.filter((c) => c.name === 'finish_scrabble_session')[1]
    const writes = finish.args.p_state_writes as { player_id: string }[]
    expect(writes.map((w) => w.player_id).sort()).toEqual(['A', 'B'])
    expect(db.session.winner_player_id).toBe('B')
    expect(db.game.status).toBe('finished')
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
    expect((a.score as number) - (b.score as number)).toBeGreaterThan(10)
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

  it('a round someone else already finished is not finished again: nothing is re-tallied', async () => {
    const db = setup({ game: expiredGame, session: { phase: 'finished', status_message: 'result' } })
    const result = await finishExpiredScrabbleGame(db.supabase, { id: 'G', ...expiredGame } as never)
    expect(result).toEqual({ finished: true })
    expect(db.session.status_message).toBe('result')
    expect(db.states.map((s) => s.score)).toEqual([10, 20])
    // only the games flip was completed
    expect(db.game.status).toBe('finished')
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

  it('a finished round is not re-tallied; the games flip is completed', async () => {
    const db = setup({ session: { phase: 'finished', status_message: 'result' } })
    const result = await finishScrabbleGameEarly(db.supabase, 'G')
    expect(result).toEqual({ error: null })
    expect(db.session.status_message).toBe('result')
    expect(db.game.status).toBe('finished')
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

describe('a leave that ends the round never publishes a finish another writer already published', () => {
  const repair = (db: ReturnType<typeof setup>) =>
    db.supabase.rpc('finish_scrabble_session', {
      p_game_id: 'G',
      p_expected_updated_at: 'x',
      p_session_patch: {},
      p_state_writes: [],
      p_round: null,
    })

  it("a repair between the leave's session write and its seat deletion is blocked: nothing is published, no marker", async () => {
    const db = setup()
    let blocked: unknown
    db.hooks.afterSessionWrite = () => {
      db.hooks.afterSessionWrite = undefined
      void repair(db).then((r: { data: unknown }) => (blocked = r.data))
    }
    expect(await removeScrabblePlayer(db.supabase, 'G', 'B', 'Bob')).toEqual({ error: null })
    expect(blocked).toMatchObject({ status: 'lost', reason: 'leave_pending', games_flipped: false })
    // the leave itself published the round afterwards, once
    expect(db.game.status).toBe('finished')
  })

  it("a repair after the seat deletion publishes with its own timestamp and marker; the leave's compare-and-set then replaces nothing", async () => {
    const db = setup()
    // the repair stamps a known time and the leave runs later at a different one, so a leave that overwrote the repair's
    // finished_at / marker (a lost `onlyIfActive` guard) would be visible
    const repairAt = '2030-01-01T00:00:00.000Z'
    const leaveAt = '2030-01-01T00:00:05.000Z'
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      let published: Record<string, unknown> | undefined
      db.hooks.afterStateDelete = () => {
        db.hooks.afterStateDelete = undefined
        vi.setSystemTime(new Date(repairAt))
        void repair(db).then((r: { data: unknown }) => {
          published = r.data as Record<string, unknown>
        })
        vi.setSystemTime(new Date(leaveAt))
      }
      vi.setSystemTime(new Date(leaveAt))
      expect(await removeScrabblePlayer(db.supabase, 'G', 'B', 'Bob')).toEqual({ error: null })
      expect(published).toMatchObject({ status: 'already_finished', games_flipped: true })
      expect(db.session.phase).toBe('finished')
      expect(db.game.status).toBe('finished')
      // exactly one finish was published for the round (the repair's), and the leave replaced nothing
      expect(db.game.finished_at).toBe(repairAt)
      expect(db.game.finish_bookkeeping).toEqual({ finished_at: repairAt, attempts: 0 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a knockout leave (three seats to two) is not overtaken by a live finish before its seat is deleted', async () => {
    const db = setup({
      session: { turn_order: ['A', 'B', 'C'] },
      states: [
        scrabbleState('sa', 'A', 0, { rack: ['A'], score: 10 }),
        scrabbleState('sb', 'B', 1, { rack: ['B'], score: 20 }),
        scrabbleState('sc', 'C', 2, { rack: ['C'], score: 900 }),
      ],
    })
    let gap: unknown
    db.hooks.afterSessionWrite = () => {
      db.hooks.afterSessionWrite = undefined
      // the host ends the game now: it reads the playing session without C, but C's state row still exists
      void db.supabase
        .rpc('finish_scrabble_session', {
          p_game_id: 'G',
          p_expected_updated_at: db.session.updated_at,
          p_session_patch: { status_message: 'Host ended the game.' },
          p_state_writes: [],
          p_round: null,
        })
        .then((r: { data: unknown }) => (gap = r.data))
    }
    expect(await removeScrabblePlayer(db.supabase, 'G', 'C', 'Cy')).toEqual({ error: null })
    expect(gap).toMatchObject({ status: 'lost', reason: 'leave_pending', games_flipped: false })
    expect(db.game.status).toBe('active')
    expect(db.game.finish_bookkeeping).toBeNull()
    // once the seat is gone the same finish publishes
    const retry = await db.supabase.rpc('finish_scrabble_session', {
      p_game_id: 'G',
      p_expected_updated_at: db.session.updated_at,
      p_session_patch: { status_message: 'Host ended the game.' },
      p_state_writes: [],
      p_round: null,
    })
    expect(retry.data).toMatchObject({ status: 'finished', games_flipped: true })
  })

  it('a leave never publishes a round that Play Again started in the gap after its seat deletion', async () => {
    const db = setup()
    let repaired: Record<string, unknown> | undefined
    // the seat is gone, so the host / timer finish repairs and PUBLISHES round A inside the gap; the host then replays and starts
    // round B before the leave resumes
    db.hooks.afterStateDelete = () => {
      db.hooks.afterStateDelete = undefined
      void db.supabase
        .rpc('finish_scrabble_session', {
          p_game_id: 'G',
          p_expected_updated_at: 'x',
          p_session_patch: {},
          p_state_writes: [],
          p_round: null,
        })
        .then((r: { data: unknown }) => (repaired = r.data as Record<string, unknown>))
      db.game.status = 'active'
      db.game.finished_at = null
      db.game.finish_bookkeeping = null
      db.game.sessions_played = 2
      db.game.session_started_at = '2026-01-02T00:00:00.000Z'
    }
    expect(await removeScrabblePlayer(db.supabase, 'G', 'B', 'Bob')).toEqual({ error: null })
    expect(repaired).toMatchObject({ status: 'already_finished', games_flipped: true })
    // round B is still running: the leave's publication was bound to round A
    expect(db.game.status).toBe('active')
    expect(db.game.finished_at).toBeNull()
    expect(db.game.finish_bookkeeping).toBeNull()
  })

  it('a leave that is the only writer still publishes the finish', async () => {
    const db = setup()
    expect(await removeScrabblePlayer(db.supabase, 'G', 'B', 'Bob')).toEqual({ error: null })
    expect(db.session.phase).toBe('finished')
    expect(db.game.status).toBe('finished')
    expect(db.game.finished_at).not.toBeNull()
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

  it('a repair that carries a malformed patch never publishes the game (the fixture validates like the RPC)', async () => {
    const db = setup({ session: { phase: 'finished' } })
    const res = db.supabase.rpc('finish_scrabble_session', {
      p_game_id: 'G',
      p_expected_updated_at: db.session.updated_at,
      p_session_patch: { phase: 'finished' },
      p_state_writes: [],
      p_round: null,
    })
    expect((await res).data).toMatchObject({ status: 'invalid', games_flipped: false })
    expect(db.game.status).toBe('active')
  })

  it('a repair that this request published is a success even when Play Again reopened the room meanwhile', async () => {
    const db = setup({ session: { phase: 'finished' } })
    // the fixture repairs the active round for real (validating the request, flipping the game); the room is reopened (round B) only
    // AFTER the function returned, when the bookkeeping starts: the retained finished session no longer matches the games row
    bookkeeping.onRun = () => {
      db.game.status = 'waiting'
      db.game.sessions_played = 2
      db.game.session_started_at = '2026-01-02T00:00:00.000Z'
    }
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null })
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['finish_scrabble_session'])
    expect(bookkeeping.calls).toBe(1)
    expect(db.game.finish_bookkeeping).toMatchObject({ attempts: 0 })
  })

  it('a repair that published nothing (another writer published it) is still reread, not acknowledged', async () => {
    const db = setup({ session: { phase: 'finished' } })
    db.hooks.rpcResult = { status: 'already_finished', games_flipped: false }
    db.hooks.beforeRpc = () => {
      db.game.status = 'waiting'
      db.game.sessions_played = 2
      db.game.session_started_at = '2026-01-02T00:00:00.000Z'
    }
    expect(await finishScrabbleGameEarly(db.supabase, 'G')).toEqual({ error: null, skipped: true })
  })

  it('an already-finished answer while the game row is not finished is skipped as well', async () => {
    const db = setup({ session: { phase: 'finished' } })
    db.hooks.rpcResult = { status: 'already_finished', games_flipped: false }
    const result = await finishScrabbleGameEarly(db.supabase, 'G')
    expect(result).toEqual({ error: null, skipped: true })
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

  it('the fixture answers lost for a stale missing target on a finished session and invalid for a current-version one', async () => {
    const db = setup({ session: { phase: 'finished' } })
    const call = (version: unknown) =>
      db.supabase.rpc('finish_scrabble_session', {
        p_game_id: 'G',
        p_expected_updated_at: version,
        p_session_patch: {},
        p_state_writes: [{ player_id: '00000000-0000-4000-8000-00000000dead', score: 1 }],
        p_round: null,
      })
    expect((await call('older')).data).toMatchObject({ status: 'lost', games_flipped: false })
    expect((await call(db.session.updated_at)).data).toMatchObject({ status: 'invalid', reason: 'state_write' })
    expect(db.game.status).toBe('active')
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

describe('Play Again never skips the publication of a leave-ended round', () => {
  it('an active game whose session a leave finished (games row still active) is published before the replay is allowed', async () => {
    const db = setup({ session: { phase: 'finished' } })
    expect(await canScrabblePlayAgain(db.supabase, 'G', 'active')).toBe(true)
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['finish_scrabble_session'])
    expect(db.game.status).toBe('finished')
    expect(db.game.finish_bookkeeping).not.toBeNull()
  })

  it('the decision names the round the repair published, and the reset stays bound to it', async () => {
    const db = setup({ session: { phase: 'finished' } })
    const decision = await decideScrabblePlayAgain(db.supabase, 'G', 'active')
    expect(decision).toEqual({ allowed: true, round: { sessionsPlayed: 1, startedAt: '2026-01-01T00:00:00.000Z' } })
    const round = decision.round!
    // no intervening replay: the reset of round A still applies
    expect(await isScrabbleResetRoundCurrent(db.supabase, 'G', round)).toBe(true)
    // another Play Again replayed A (lobby) and started B meanwhile: the reset no longer applies
    db.game.status = 'active'
    db.game.sessions_played = 2
    db.game.session_started_at = '2026-01-02T00:00:00.000Z'
    expect(await isScrabbleResetRoundCurrent(db.supabase, 'G', round)).toBe(false)
    // ... even when B already finished (same status as A's), the round identity differs
    db.game.status = 'finished'
    expect(await isScrabbleResetRoundCurrent(db.supabase, 'G', round)).toBe(false)
  })

  it('a repair that cannot publish (the leaver seat is still there) refuses the replay and publishes nothing', async () => {
    const db = setup({ session: { phase: 'finished', turn_order: ['A'] } })
    expect(await canScrabblePlayAgain(db.supabase, 'G', 'active')).toBe(false)
    expect(db.game.status).toBe('active')
    expect(db.game.finish_bookkeeping ?? null).toBeNull()
  })

  it('the repair RPC is service_role-only: a user-client call is refused, the service-role client repairs', async () => {
    const db = setup({ session: { phase: 'finished' } })
    const asRole = (role: 'anon' | 'service_role') => ({
      from: db.supabase.from,
      rpc: async (n: string, a: Row) =>
        role === 'service_role'
          ? db.supabase.rpc(n, a)
          : { data: null, error: { message: `permission denied for function ${n}`, code: '42501' } },
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await canScrabblePlayAgain(asRole('anon') as never, 'G', 'active')).toBe(false)
    spy.mockRestore()
    expect(db.game.status).toBe('active')
    expect(await canScrabblePlayAgain(asRole('service_role') as never, 'G', 'active')).toBe(true)
    expect(db.game.status).toBe('finished')
  })

  it('the repair is bound to the round the replay check observed: a later round B is never published by it', async () => {
    const db = setup({ session: { phase: 'finished' } })
    // The check read round A's finished session and paused; round A is published elsewhere, Play Again + Start open round B (playing).
    let sessionReads = 0
    const paused = {
      rpc: db.supabase.rpc,
      from: (table: string) => {
        if (table === 'scrabble_sessions' && (sessionReads += 1) === 2) {
          db.game.status = 'active'
          db.game.finished_at = null
          db.game.finish_bookkeeping = null
          db.game.sessions_played = 2
          db.game.session_started_at = '2026-01-02T00:00:00.000Z'
          db.session.phase = 'playing'
        }
        return db.supabase.from(table)
      },
    }
    expect(await canScrabblePlayAgain(paused as never, 'G', 'active')).toBe(false)
    expect(db.rpcCalls[0].args.p_round).toEqual({ session_started_at: '2026-01-01T00:00:00.000Z', sessions_played: 1 })
    expect(db.game.status).toBe('active')
    expect(db.game.finished_at).toBeNull()
    expect(db.game.finish_bookkeeping).toBeNull()
    expect(db.session.phase).toBe('playing')
  })

  it('a live (playing) round is never touched and is not replayable', async () => {
    const db = setup()
    expect(await canScrabblePlayAgain(db.supabase, 'G', 'active')).toBe(false)
    expect(db.rpcCalls).toEqual([])
    expect(db.session.phase).toBe('playing')
  })

  it('a published game replays without another finish', async () => {
    const db = setup({ session: { phase: 'finished' } })
    expect(await canScrabblePlayAgain(db.supabase, 'G', 'finished')).toBe(true)
    expect(db.rpcCalls).toEqual([])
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

  it('the repair of a finished session rejects a changed rotation and accepts the stored one', async () => {
    const db = setup({ session: { phase: 'finished' } })
    const call = (turn_order: unknown) =>
      db.supabase.rpc('finish_scrabble_session', {
        p_game_id: 'G',
        p_expected_updated_at: db.session.updated_at,
        p_session_patch: { turn_order },
        p_state_writes: [],
        p_round: null,
      })
    expect((await call(['B'])).data).toMatchObject({ status: 'invalid', reason: 'turn_order', games_flipped: false })
    expect(db.game.status).toBe('active')
    expect((await call(db.session.turn_order)).data).toMatchObject({ status: 'already_finished', games_flipped: true })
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

describe('Play Again surfaces a failed repair instead of reporting an ineligible replay', () => {
  it('a repair whose function is not installed yet is the retryable "updating" error', async () => {
    const db = setup({ session: { phase: 'finished' } })
    db.hooks.rpcError = 'Could not find the function public.finish_scrabble_session'
    db.hooks.rpcErrorCode = 'PGRST202'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await decideScrabblePlayAgain(db.supabase, 'G', 'active')).toEqual({
      allowed: false,
      error: DB_UPDATING_MESSAGE,
    })
    spy.mockRestore()
  })

  it('a database failure of the repair is the generic internal error', async () => {
    const db = setup({ session: { phase: 'finished' } })
    db.hooks.rpcError = 'connection reset'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await decideScrabblePlayAgain(db.supabase, 'G', 'active')).toEqual({
      allowed: false,
      error: INTERNAL_ERROR_MESSAGE,
    })
    spy.mockRestore()
  })

  it('genuine ineligibility carries no error (a live round, a repair that did not publish)', async () => {
    expect(await decideScrabblePlayAgain(setup().supabase, 'G', 'active')).toEqual({ allowed: false })
    const pending = setup({ session: { phase: 'finished', turn_order: ['A'] } })
    expect(await decideScrabblePlayAgain(pending.supabase, 'G', 'active')).toEqual({ allowed: false })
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

  it('a malformed scalar in a state write is invalid and never publishes a repair', async () => {
    for (const bad of [
      { player_id: 'A', score: '9' },
      { player_id: 'A', score: 1.5 },
      { player_id: 'A', clock_ms_remaining: '5' },
      { player_id: 'A', timed_out: 'no' },
      { player_id: 'A', stats: [] },
      { player_id: 'A', extra: 1 },
    ]) {
      const db = setup({ session: { phase: 'finished' } })
      expect((await finishCall(db, [bad])).data).toMatchObject({ status: 'invalid', reason: 'state_write' })
      expect(db.game.status).toBe('active')
    }
    const ok = setup({ session: { phase: 'finished' } })
    expect((await finishCall(ok, [{ player_id: 'A', score: 9 }])).data).toMatchObject({ status: 'already_finished' })
    expect(ok.states[0].score).toBe(10) // a valid score permits the repair without reapplying it
  })

  it('a repair payload that changes the tiles is invalid and publishes nothing; the bare repair still publishes', async () => {
    const db = setup({ session: { phase: 'finished', bag: ['X', 'Y'] } })
    expect((await finishCall(db, [], { bag: [] })).data).toMatchObject({ status: 'invalid', reason: 'tiles' })
    expect(db.game.status).toBe('active')
    expect(db.game.finish_bookkeeping).toBeNull()
    expect((await finishCall(db, [])).data).toMatchObject({ status: 'already_finished', games_flipped: true })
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
})
