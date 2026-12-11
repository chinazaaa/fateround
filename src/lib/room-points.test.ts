import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { awardRoomGamePoints, isCompetitiveRoomGame, ROOM_POINTS } from './room-points'
import type { GameType } from '@/types'

describe('ROOM_POINTS', () => {
  it('placements descend and all values are positive', () => {
    expect(ROOM_POINTS.first).toBeGreaterThan(ROOM_POINTS.second)
    expect(ROOM_POINTS.second).toBeGreaterThan(ROOM_POINTS.third)
    for (const v of Object.values(ROOM_POINTS)) expect(v).toBeGreaterThan(0)
  })
})

describe('isCompetitiveRoomGame', () => {
  const competitive: GameType[] = [
    'monopoly',
    'yahtzee',
    'whot',
    'ludo',
    'snake_and_ladder',
    'bingo',
    'codewords',
    'sudoku',
    'word_hunt',
    'trivia',
  ]
  const nonCompetitive: GameType[] = ['smash_marry_kill', 'would_you_rather', 'hot_seat', 'custom', 'secret_message']

  it('classifies the competitive games as competitive', () => {
    for (const g of competitive) expect(isCompetitiveRoomGame(g), g).toBe(true)
  })
  it('does not classify poll/social games as competitive', () => {
    for (const g of nonCompetitive) expect(isCompetitiveRoomGame(g), g).toBe(false)
  })
})

describe('awardRoomGamePoints — roster reads', () => {
  function client(failed: 'players' | 'room_members' | 'trivia_answers' | null, gameType = 'custom') {
    const rpc = vi.fn().mockResolvedValue({ data: 'awarded', error: null })
    const rows: Record<string, unknown> = {
      room_games: { id: 'RG', room_id: 'R', points_awarded_at: null },
      games: { game_type: gameType, status: 'finished' },
    }
    const from = (table: string) => {
      const chain: Record<string, unknown> = {}
      chain.select = () => chain
      chain.eq = () => chain
      chain.maybeSingle = async () => ({ data: rows[table] ?? null, error: null })
      chain.then = (resolve: (v: unknown) => void) =>
        resolve(
          table === failed
            ? { data: null, error: { message: 'read failed' } }
            : {
                data: table === 'players' ? [{ id: 'P', name: 'a', room_member_id: 'M', spectator: false }] : [],
                error: null,
              }
        )
      return chain
    }
    return { supabase: { from, rpc } as unknown as SupabaseClient, rpc }
  }

  it.each(['players', 'room_members'] as const)('does not stamp the award when the %s read failed', async (failed) => {
    const { supabase, rpc } = client(failed)
    await expect(awardRoomGamePoints(supabase, 'g1')).rejects.toThrow('roster read failed')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('still submits when the roster read succeeds', async () => {
    const { supabase, rpc } = client(null)
    await expect(awardRoomGamePoints(supabase, 'g1')).resolves.toBe('done')
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('does not stamp a fallback award when the standings read failed (a failed read is not an empty standing)', async () => {
    const { supabase, rpc } = client('trivia_answers', 'trivia')
    await expect(awardRoomGamePoints(supabase, 'g1')).rejects.toThrow('standings read failed')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('keeps the fallback award for a standings read that succeeded with no rows', async () => {
    const { supabase, rpc } = client(null, 'trivia')
    await expect(awardRoomGamePoints(supabase, 'g1')).resolves.toBe('done')
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})
