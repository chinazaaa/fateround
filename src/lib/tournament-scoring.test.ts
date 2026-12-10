import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  incrementTournamentPointsBatch,
  applyTournamentLifeLoss,
  resolveKnockoutGroupRoom,
} from '@/lib/tournament-scoring'

const rpc = vi.fn()
const supabase = { rpc } as unknown as SupabaseClient

beforeEach(() => {
  rpc.mockReset()
  rpc.mockResolvedValue({ error: null })
})

describe('incrementTournamentPointsBatch', () => {
  it('sends every player in a single batched RPC with the {player_id, points} shape', async () => {
    await incrementTournamentPointsBatch(supabase, { a: 10, b: 7, c: 0 })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('increment_tournament_points_batch', {
      p_updates: [
        { player_id: 'a', points: 10 },
        { player_id: 'b', points: 7 },
        { player_id: 'c', points: 0 }, // zero-point placements still count a game
      ],
    })
  })

  it('is a no-op (no RPC) for an empty points map', async () => {
    await incrementTournamentPointsBatch(supabase, {})
    expect(rpc).not.toHaveBeenCalled()
  })

  it('swallows an RPC error without throwing', async () => {
    rpc.mockResolvedValue({ error: { message: 'boom' } })
    await expect(incrementTournamentPointsBatch(supabase, { a: 5 })).resolves.toBeUndefined()
  })
})

describe('applyTournamentLifeLoss', () => {
  it('sends all bottom-N ids in a single batched RPC', async () => {
    await applyTournamentLifeLoss(supabase, ['p1', 'p2'])
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('apply_tournament_life_loss', { p_player_ids: ['p1', 'p2'] })
  })

  it('is a no-op (no RPC) for an empty id list', async () => {
    await applyTournamentLifeLoss(supabase, [])
    expect(rpc).not.toHaveBeenCalled()
  })

  it('swallows an RPC error without throwing', async () => {
    rpc.mockResolvedValue({ error: { message: 'boom' } })
    await expect(applyTournamentLifeLoss(supabase, ['p1'])).resolves.toBeUndefined()
  })
})

describe('resolveKnockoutGroupRoom', () => {
  type Answer = { data: unknown; error?: unknown }
  // a table answers its canned value to every query, or (an array) its answers in query order, the last one repeating
  type Rows = Record<string, Answer | Answer[]>
  // Minimal table-keyed stand-in: every builder is chainable and resolves to the table's canned answer; writes are recorded.
  function makeDb(rows: Rows) {
    const updates: Array<{ table: string; payload: Record<string, unknown> }> = []
    const queues: Record<string, Answer[]> = {}
    for (const [t, r] of Object.entries(rows)) if (Array.isArray(r)) queues[t] = [...r]
    const from = (table: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {}
      for (const m of ['select', 'eq', 'neq', 'in', 'is', 'or', 'order']) b[m] = () => b
      b.update = (payload: Record<string, unknown>) => {
        updates.push({ table, payload })
        return b
      }
      const queue = queues[table] ?? null
      const answer = () => {
        const r = (queue ? (queue.length > 1 ? queue.shift() : queue[0]) : (rows[table] as Answer)) ?? { data: null }
        return { data: r.data, error: r.error ?? null }
      }
      b.maybeSingle = async () => answer()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      b.then = (res: any, rej: any) => Promise.resolve(answer()).then(res, rej)
      return b
    }
    return { db: { from } as unknown as SupabaseClient, updates }
  }
  const roomRows = (over: Rows = {}): Rows => ({
    tournament_games: {
      data: {
        id: 'TG',
        tournament_id: 'T',
        round_number: 1,
        member_ids: ['t1', 't2', 't3'],
        status: 'active',
        is_bye: false,
      },
    },
    tournaments: {
      data: { format: 'knockout', status: 'active', game_type: 'scrabble', game_config: { group_size: 4 } },
    },
    players: { data: [{ id: 'p1', name: 'Ann' }] },
    scrabble_player_state: { data: [{ player_id: 'p1', score: 30 }] },
    tournament_players: {
      data: [
        { id: 't1', player_name: 'Ann', is_eliminated: false },
        { id: 't2', player_name: 'Bob', is_eliminated: false },
        { id: 't3', player_name: 'Cyd', is_eliminated: true },
      ],
    },
    ...over,
  })

  it('a member whose seat is gone when the room is scored (they left) scores zero instead of ranking as a bye', async () => {
    const { db, updates } = makeDb(roomRows())
    expect(await resolveKnockoutGroupRoom(db, 'G')).toBe('done')
    const claim = updates.find((u) => u.table === 'tournament_games')
    // Ann scored; Bob left (zero); Cyd was eliminated earlier (not scored)
    expect(claim?.payload.placements).toEqual({ t1: 30, t2: 0 })
  })

  it('a failed score read leaves the room unscored and reports it incomplete (nothing is claimed)', async () => {
    const { db, updates } = makeDb(roomRows({ scrabble_player_state: { data: null, error: { message: 'boom' } } }))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await resolveKnockoutGroupRoom(db, 'G')).toBe('incomplete')
    spy.mockRestore()
    expect(updates).toEqual([])
  })

  it('a failed room or tournament read is incomplete, never a done no-op that clears the retry marker', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failedRoom = makeDb(roomRows({ tournament_games: { data: null, error: { message: 'boom' } } }))
    expect(await resolveKnockoutGroupRoom(failedRoom.db, 'G')).toBe('incomplete')
    expect(failedRoom.updates).toEqual([])
    const failedTournament = makeDb(roomRows({ tournaments: { data: null, error: { message: 'boom' } } }))
    expect(await resolveKnockoutGroupRoom(failedTournament.db, 'G')).toBe('incomplete')
    expect(failedTournament.updates).toEqual([])
    spy.mockRestore()
  })

  describe('the round-wide cut after the room is claimed', () => {
    const finishedRoom = { id: 'TG1', placements: { t1: 30 }, status: 'finished', is_bye: false }
    const claimed = { data: [{ id: 'TG' }] }
    const base = roomRows()
    const withCut = (over: Rows) =>
      makeDb({
        ...base,
        tournament_games: [base.tournament_games as Answer, claimed, { data: [finishedRoom] }],
        tournaments: [base.tournaments as Answer, { data: [{ id: 'T' }] }, { data: [{ id: 'T' }] }],
        tournament_players: [
          base.tournament_players as Answer,
          { data: [{ id: 't1' }, { id: 't2' }, { id: 't3' }, { id: 't4' }] },
          { data: [] },
        ],
        ...over,
      })

    it('a full cut is done', async () => {
      const { db, updates } = withCut({})
      expect(await resolveKnockoutGroupRoom(db, 'G')).toBe('done')
      expect(updates.some((u) => u.table === 'tournament_players' && u.payload.is_eliminated === true)).toBe(true)
    })

    it.each([
      [
        'the barrier read',
        { tournament_games: [roomRows().tournament_games as Answer, claimed, { data: null, error: { message: 'x' } }] },
      ],
      [
        'the single-execution guard',
        { tournaments: [roomRows().tournaments as Answer, { data: null, error: { message: 'x' } }] },
      ],
      [
        'the field read',
        {
          tournament_players: [roomRows().tournament_players as Answer, { data: null, error: { message: 'x' } }],
        },
      ],
      [
        'the elimination',
        {
          tournament_players: [
            roomRows().tournament_players as Answer,
            { data: [{ id: 't1' }, { id: 't2' }, { id: 't3' }, { id: 't4' }] },
            { data: null, error: { message: 'x' } },
          ],
        },
      ],
    ] as [string, Rows][])('a failed %s is incomplete, not done', async (_name, over) => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      expect(await resolveKnockoutGroupRoom(withCut(over).db, 'G')).toBe('incomplete')
      spy.mockRestore()
    })

    it('an already scored room whose cut is still owed retries the cut; a repeated cut is a guarded no-op', async () => {
      const scored = { data: { ...((base.tournament_games as Answer).data as object), status: 'finished' } }
      const owed = makeDb({
        ...base,
        tournament_games: [scored, { data: [finishedRoom] }],
        tournaments: [{ data: [{ id: 'T' }] }],
        tournament_players: [{ data: [{ id: 't1' }, { id: 't2' }, { id: 't3' }, { id: 't4' }] }, { data: [] }],
      })
      expect(await resolveKnockoutGroupRoom(owed.db, 'G')).toBe('done')
      expect(owed.updates.some((u) => u.table === 'tournament_players')).toBe(true)
      const repeated = makeDb({
        ...base,
        tournament_games: [scored, { data: [finishedRoom] }],
        tournaments: [{ data: [] }],
      })
      expect(await resolveKnockoutGroupRoom(repeated.db, 'G')).toBe('done')
      expect(repeated.updates.some((u) => u.table === 'tournament_players')).toBe(false)
    })
  })

  it('legitimate no-ops (an already finished room, a bye room, another game) stay done', async () => {
    for (const room of [
      { id: 'TG', status: 'finished', is_bye: false },
      { id: 'TG', status: 'active', is_bye: true },
    ]) {
      expect(await resolveKnockoutGroupRoom(makeDb(roomRows({ tournament_games: { data: room } })).db, 'G')).toBe(
        'done'
      )
    }
    expect(await resolveKnockoutGroupRoom(makeDb({ tournament_games: { data: null } }).db, 'G')).toBe('done')
  })
})
