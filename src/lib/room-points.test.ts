import { describe, it, expect } from 'vitest'
import { getCompetitiveStandings, isCompetitiveRoomGame, ROOM_POINTS } from './room-points'
import type { SupabaseClient } from '@supabase/supabase-js'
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

describe('getCompetitiveStandings: UNO Team-Up is effective only outside No Mercy', () => {
  const num = (id: string, value: number) => ({ id, color: 'red', kind: 'number', value })
  const world = (unoMode: string) => {
    const rows: Record<string, unknown> = {
      uno_sessions: {
        winner_player_id: null,
        turn_order: ['A', 'B', 'C', 'D'],
        finish_order: [],
        left_player_ids: [],
        eliminated_player_ids: [],
      },
      uno_player_hands: [
        { player_id: 'A', cards: [num('a', 1)] },
        { player_id: 'B', cards: [num('b', 2)] },
        { player_id: 'C', cards: [num('c', 20)] },
        { player_id: 'D', cards: [num('d', 3)] },
      ],
      games: { uno_team_mode: true, uno_mode: unoMode },
    }
    const builder = (table: string) => {
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        maybeSingle: () => Promise.resolve({ data: rows[table], error: null }),
        then: (resolve: (v: unknown) => void) => resolve({ data: rows[table], error: null }),
      }
      return b
    }
    return { from: builder } as unknown as SupabaseClient
  }
  const players = ['A', 'B', 'C', 'D'].map((id) => ({ id, name: id, room_member_id: `m${id}` }))

  it('Classic with the Team-Up flag ranks by team: the team with the lower combined hand wins (B and D first)', async () => {
    const order = await getCompetitiveStandings(world('classic'), 'G', 'uno', players as never)
    expect(order.slice(0, 2).sort()).toEqual(['B', 'D'])
  })

  it('No Mercy ignores a stored Team-Up flag and ranks individually (the lowest single hand, A, first), like the finish that ended the round', async () => {
    const order = await getCompetitiveStandings(world('no_mercy'), 'G', 'uno', players as never)
    expect(order).toEqual(['A', 'B', 'D', 'C'])
  })
})
