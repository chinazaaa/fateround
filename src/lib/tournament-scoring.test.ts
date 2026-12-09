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
  type Rows = Record<string, { data: unknown; error?: unknown }>
  // Minimal table-keyed stand-in: every builder is chainable and resolves to the table's canned answer; writes are recorded.
  function makeDb(rows: Rows) {
    const updates: Array<{ table: string; payload: Record<string, unknown> }> = []
    const from = (table: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {}
      for (const m of ['select', 'eq', 'neq', 'in', 'is', 'or', 'order']) b[m] = () => b
      b.update = (payload: Record<string, unknown>) => {
        updates.push({ table, payload })
        return b
      }
      const answer = () => {
        const r = rows[table] ?? { data: null }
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
