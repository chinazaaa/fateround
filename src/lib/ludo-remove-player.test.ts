import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { removeLudoPlayer } from './ludo'
import { removeYahtzeePlayer } from './yahtzee'
import { removeSnakeAndLadderPlayer } from './snake-and-ladder'
import { removeMahjongPlayer } from './mahjong'

// The post-finish bookkeeping is not what these tests are about; they pin WHEN it runs and with which finish.
const bookkeeping = vi.hoisted(() => ({ calls: [] as unknown[][] }))
vi.mock('@/lib/game-finish', () => ({
  markGameFinished: vi.fn(async () => ({ error: null, won: true })),
  runPostFinishBookkeeping: async (_s: unknown, gameId: string, finishedAt: string, tracked: boolean) => {
    bookkeeping.calls.push([gameId, finishedAt, tracked])
  },
}))

const FINISHED_AT = '2026-12-04T10:00:00.000000+00:00'

type Rpc = (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>

/**
 * A minimal chainable client: reads answer from `tables`, every session / state WRITE is recorded (the leave must not make any of its
 * own: the session write, the finish and the seat delete are one database call), the database functions are the `rpc`.
 */
function client(table: string, session: Record<string, unknown>, rpc: Rpc) {
  const writes: string[] = []
  const rpcSpy = vi.fn(rpc)
  const rows: Record<string, unknown> = {
    [table]: session,
    games: { timer_seconds: 30, status: 'active' },
    players: [
      { id: 'A', name: 'A' },
      { id: 'B', name: 'B' },
      { id: 'C', name: 'C' },
    ],
    yahtzee_player_scores: [],
  }
  const from = (name: string) => {
    const q: Record<string, unknown> = {}
    q.select = () => q
    q.eq = () => q
    q.delete = () => {
      writes.push(`${name}.delete`)
      return q
    }
    q.update = () => {
      writes.push(`${name}.update`)
      return q
    }
    q.maybeSingle = async () => ({ data: rows[name], error: null })
    q.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows[name], error: null })
    return q
  }
  return { supabase: { from, rpc: rpcSpy } as unknown as SupabaseClient, writes, rpc: rpcSpy }
}

const engines = [
  {
    name: 'Ludo',
    table: 'ludo_sessions',
    remove: removeLudoPlayer,
    session: (order: string[]) => ({
      game_id: 'G',
      turn_order: order,
      current_turn_index: 0,
      phase: 'roll',
      updated_at: 'U1',
    }),
  },
  {
    name: 'Yahtzee',
    table: 'yahtzee_sessions',
    remove: removeYahtzeePlayer,
    session: (order: string[]) => ({
      game_id: 'G',
      turn_order: order,
      current_turn_index: 0,
      phase: 'rolling',
      updated_at: 'U1',
    }),
  },
  {
    name: 'Snake & Ladder',
    table: 'snake_ladder_sessions',
    remove: removeSnakeAndLadderPlayer,
    session: (order: string[]) => ({
      game_id: 'G',
      turn_order: order,
      current_turn_index: 0,
      phase: 'roll',
      updated_at: 'U1',
    }),
  },
  {
    name: 'Mahjong',
    table: 'mahjong_sessions',
    remove: removeMahjongPlayer,
    session: (order: string[]) => ({
      game_id: 'G',
      turn_order: order,
      current_turn_index: 0,
      phase: 'discard',
      updated_at: 'U1',
    }),
  },
] as const

beforeEach(() => {
  bookkeeping.calls = []
})

describe.each(engines)('$name: a leave that rewrites the session is ONE guarded database call', (e) => {
  // (Mahjong closes the table for any leave: there is no "plays on" variant.)
  const playsOn = e.name !== 'Mahjong'

  it.runIf(playsOn)(
    'a three-player leave asks for the session write and the seat delete together, bound to the version it read',
    async () => {
      const { supabase, writes, rpc } = client(e.table, e.session(['A', 'B', 'C']), async () => ({
        data: { status: 'deleted' },
        error: null,
      }))
      expect(await e.remove(supabase, 'G', 'B', 'B')).toEqual({ error: null })
      expect(rpc).toHaveBeenCalledTimes(1)
      expect(rpc).toHaveBeenCalledWith(
        'leave_seat_with_session',
        expect.objectContaining({
          p_game_id: 'G',
          p_player_id: 'B',
          p_session_table: e.table,
          p_expected_updated_at: 'U1',
          p_finish: false,
          p_patch: expect.objectContaining({ turn_order: ['A', 'C'] }),
        })
      )
      // no separate session write, no separate seat delete, no finish
      expect(
        writes.filter((w) => w.endsWith('_sessions.update') || w === 'games.update' || w === 'players.delete')
      ).toEqual([])
      expect(bookkeeping.calls).toEqual([])
    }
  )

  it('a game another request already finished: nothing is written and the seat is retained', async () => {
    const { supabase, writes, rpc } = client(e.table, e.session(['A', 'B', 'C']), async () => ({
      data: { status: 'game_finished' },
      error: null,
    }))
    expect(await e.remove(supabase, 'G', 'B', 'B')).toEqual({ error: null, gameFinished: true })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(writes).toEqual([])
    expect(bookkeeping.calls).toEqual([])
  })

  it('a session that changed since it was read is re-read and decided again, then gives up with an error', async () => {
    const { supabase, rpc } = client(e.table, e.session(['A', 'B', 'C']), async () => ({
      data: { status: 'session_changed' },
      error: null,
    }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const out = await e.remove(supabase, 'G', 'B', 'B')
      expect(out.error).toBeTruthy()
      expect(out.gameFinished).toBeUndefined()
    } finally {
      log.mockRestore()
    }
    expect(rpc.mock.calls.length).toBeGreaterThan(1)
    expect(rpc.mock.calls.every(([fn]) => fn === 'leave_seat_with_session')).toBe(true)
  })

  it('a forfeit commits the finish with the seat KEPT, runs the bookkeeping, then deletes the seat bound to that finish', async () => {
    const order = playsOn ? ['A', 'B'] : ['A', 'B', 'C']
    // What the bookkeeping had logged at the moment the seat delete ran: it must already be done (the leaver is still seated for it).
    let bookkeepingAtSeatDelete: unknown[][] | null = null
    const { supabase, rpc } = client(e.table, e.session(order), async (fn) => {
      if (fn === 'leave_seat_with_session')
        return { data: { status: 'finished', finished_at: FINISHED_AT }, error: null }
      bookkeepingAtSeatDelete = [...bookkeeping.calls]
      return { data: { status: 'deleted' }, error: null }
    })
    expect(await e.remove(supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(bookkeepingAtSeatDelete).toEqual([['G', FINISHED_AT, false]])
    expect(rpc.mock.calls.map(([fn]) => fn)).toEqual(['leave_seat_with_session', 'delete_seat_if_game_open'])
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_finish: true, p_session_table: e.table })
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_patch: expect.objectContaining({ phase: 'finished' }) })
    expect(bookkeeping.calls).toEqual([['G', FINISHED_AT, false]])
    // the seat delete is bound to the finish this leave committed: a finish that is not its own keeps the seat
    expect(rpc.mock.calls[1][1]).toMatchObject({
      p_game_id: 'G',
      p_player_id: 'B',
      p_require_open: false,
      p_expected_finished_at: FINISHED_AT,
    })
  })

  it('a forfeit whose seat delete finds another finish on the row keeps the seat (retained leave)', async () => {
    const order = playsOn ? ['A', 'B'] : ['A', 'B', 'C']
    const { supabase } = client(e.table, e.session(order), async (fn) =>
      fn === 'leave_seat_with_session'
        ? { data: { status: 'finished', finished_at: FINISHED_AT }, error: null }
        : { data: { status: 'game_finished' }, error: null }
    )
    expect(await e.remove(supabase, 'G', 'B', 'B')).toEqual({ error: null, gameFinished: true })
  })

  it('a leave of a game with no live session (lobby, spectator, finished) deletes through the guarded seat delete only', async () => {
    const { supabase, rpc } = client(e.table, e.session(['A', 'C']), async () => ({
      data: { status: 'deleted' },
      error: null,
    }))
    expect(await e.remove(supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('delete_seat_if_game_open', {
      p_game_id: 'G',
      p_player_id: 'B',
      p_require_open: true,
      p_session_table: e.table,
    })
  })

  it('a Start that committed since the session was read (the seat delete finds the leaver in the turn order) is decided again', async () => {
    let deletes = 0
    const { supabase, rpc } = client(e.table, e.session(['A', 'C']), async (fn) => {
      if (fn === 'delete_seat_if_game_open') {
        deletes++
        return { data: { status: 'session_changed' }, error: null }
      }
      return { data: { status: 'deleted' }, error: null }
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const out = await e.remove(supabase, 'G', 'B', 'B')
      expect(out.error).toBeTruthy()
    } finally {
      log.mockRestore()
    }
    expect(deletes).toBeGreaterThan(1)
    expect(rpc.mock.calls.every(([fn]) => fn === 'delete_seat_if_game_open')).toBe(true)
  })

  it('a host leaving a table that plays on, with nobody else eligible, is answered as a host-ended finish with the seat kept', async () => {
    const order = playsOn ? ['A', 'B'] : ['A', 'B', 'C']
    const { supabase, rpc } = client(e.table, e.session(order), async () => ({
      data: { status: 'host_ended', finished_at: FINISHED_AT },
      error: null,
    }))
    expect(await e.remove(supabase, 'G', 'B', 'B')).toEqual({
      error: null,
      gameFinished: true,
      hostEnded: { finishedAt: FINISHED_AT },
    })
    // nothing else is done for it here: no bookkeeping, no seat delete (the route owes the host-left bookkeeping and cleanup)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(bookkeeping.calls).toEqual([])
  })
})
