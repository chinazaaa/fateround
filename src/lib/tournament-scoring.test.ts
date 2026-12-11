import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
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

describe('resolveKnockoutGroupRoom: a failed score read is a thrown failure (the finish bookkeeping keeps its marker for the retry)', () => {
  const world = (failing: 'players' | 'scrabble_player_state' | 'tournament_players' | null) => {
    const rows: Record<string, unknown> = {
      tournament_games: {
        id: 'tg',
        tournament_id: 't',
        round_number: 1,
        member_ids: ['m1', 'm2', 'm3'],
        status: 'active',
        is_bye: false,
      },
      tournaments: { format: 'knockout', status: 'active', game_type: 'scrabble', game_config: { group_size: 3 } },
    }
    const writes: string[] = []
    const client = {
      from: (table: string) => {
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'in', 'is', 'order']) chain[m] = () => chain
        for (const m of ['update', 'insert', 'delete', 'upsert']) chain[m] = () => (writes.push(`${m}:${table}`), chain)
        const answer = () =>
          table === failing ? { data: null, error: { message: 'boom' } } : { data: rows[table] ?? [], error: null }
        chain.maybeSingle = async () => answer()
        chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
          Promise.resolve(answer()).then(ok, bad)
        return chain
      },
      rpc: vi.fn(),
    } as unknown as SupabaseClient
    return { client, writes }
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(['players', 'scrabble_player_state', 'tournament_players'] as const)(
    'throws when the %s query fails, and commits nothing',
    async (failing) => {
      const { client, writes } = world(failing)
      vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(resolveKnockoutGroupRoom(client, 'ABCD')).rejects.toThrow(/failed to load scoring data/)
      expect(writes).toEqual([])
    }
  )
})
