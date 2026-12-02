import { describe, it, expect } from 'vitest'
import { awardRoomGamePoints, getCompetitiveStandings, isCompetitiveRoomGame, ROOM_POINTS } from './room-points'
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
  /** the column list each table's query selected, as the last read of the world below recorded it */
  const selected: Record<string, string | undefined> = {}
  const world = (
    unoMode: string,
    over: { session?: Record<string, unknown>; hands?: { player_id: string; cards: unknown[] }[] } = {}
  ) => {
    const rows: Record<string, unknown> = {
      uno_sessions: {
        winner_player_id: null,
        turn_order: ['A', 'B', 'C', 'D'],
        finish_order: [],
        left_player_ids: [],
        eliminated_player_ids: [],
        ...over.session,
      },
      uno_player_hands: over.hands ?? [
        { player_id: 'A', cards: [num('a', 1)] },
        { player_id: 'B', cards: [num('b', 2)] },
        { player_id: 'C', cards: [num('c', 20)] },
        { player_id: 'D', cards: [num('d', 3)] },
      ],
      games: { uno_team_mode: true, uno_mode: unoMode },
    }
    // like PostgREST, a row carries ONLY the columns the query selected: a read that stops asking for `uno_mode` must not keep
    // receiving it from the fixture (production would then see it undefined and default to Classic)
    const project = (data: unknown, cols: string | undefined) => {
      if (!cols || cols.trim() === '*' || data === null || typeof data !== 'object' || Array.isArray(data)) return data
      const wanted = cols.split(',').map((c) => c.trim())
      return Object.fromEntries(
        wanted.filter((c) => c in (data as object)).map((c) => [c, (data as Record<string, unknown>)[c]])
      )
    }
    const builder = (table: string) => {
      let cols: string | undefined
      const result = () => ({ data: project(rows[table], cols), error: null })
      const b: Record<string, unknown> = {
        select: (c?: string) => {
          cols = c
          selected[table] = c
          return b
        },
        eq: () => b,
        maybeSingle: () => Promise.resolve(result()),
        then: (resolve: (v: unknown) => void) => resolve(result()),
      }
      return b
    }
    return { from: builder } as unknown as SupabaseClient
  }
  const players = ['A', 'B', 'C', 'D'].map((id) => ({ id, name: id, room_member_id: `m${id}` }))

  it('the games read asks for BOTH the Team-Up flag and the mode (the fixture only returns what was selected)', async () => {
    await getCompetitiveStandings(world('classic'), 'G', 'uno', players as never)
    expect(selected.games).toContain('uno_team_mode')
    expect(selected.games).toContain('uno_mode')
  })

  it('Classic with the Team-Up flag ranks by team: the team with the lower combined hand wins (B and D first)', async () => {
    const order = await getCompetitiveStandings(world('classic'), 'G', 'uno', players as never)
    expect(order.slice(0, 2).sort()).toEqual(['B', 'D'])
  })

  it('No Mercy ignores a stored Team-Up flag and ranks individually (the lowest single hand, A, first), like the finish that ended the round', async () => {
    const order = await getCompetitiveStandings(world('no_mercy'), 'G', 'uno', players as never)
    expect(order).toEqual(['A', 'B', 'D', 'C'])
  })

  it('a finish that PUBLISHED its winner (a forfeit: A left, C forfeited) ranks that team first, not the team with the lower hand total', async () => {
    const wild = (id: string) => ({ id, color: 'wild', kind: 'wild' })
    const hands = [
      { player_id: 'B', cards: [wild('w1')] },
      { player_id: 'C', cards: [num('c', 1)] },
      { player_id: 'D', cards: [wild('w2')] },
    ]
    const forfeit = { winner_player_id: 'B', left_player_ids: ['A'] }
    const order = await getCompetitiveStandings(
      world('classic', { session: forfeit, hands }),
      'G',
      'uno',
      players as never
    )
    expect(order.slice(0, 2).sort()).toEqual(['B', 'D'])
    // with no published winner the hand totals still decide (C's team holds the lowest total)
    const undecided = await getCompetitiveStandings(
      world('classic', { session: { left_player_ids: ['A'] }, hands }),
      'G',
      'uno',
      players as never
    )
    expect(undecided[0]).toBe('C')
  })
})

describe('awardRoomGamePoints: a failed lookup of a TRACKED finish is retried, never read as "nothing to award"', () => {
  const db = (rows: Record<string, { data: unknown; error: { message: string } | null }>) =>
    ({
      from: (table: string) => {
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'eq']) chain[m] = () => chain
        chain.maybeSingle = async () => rows[table] ?? { data: null, error: null }
        return chain
      },
    }) as unknown as SupabaseClient

  it('throws on a room lookup error when the finish holds the lease (the marker and the leaver seat stay for the retry)', async () => {
    const supabase = db({ room_games: { data: null, error: { message: 'boom' } } })
    await expect(awardRoomGamePoints(supabase, 'abcd', 'lease-owner')).rejects.toThrow(/room game lookup failed/)
  })

  it('throws on a game lookup error when the finish holds the lease', async () => {
    const supabase = db({
      room_games: { data: { id: 'rg', room_id: 'r', points_awarded_at: null }, error: null },
      games: { data: null, error: { message: 'boom' } },
    })
    await expect(awardRoomGamePoints(supabase, 'abcd', 'lease-owner')).rejects.toThrow(/game lookup failed/)
  })

  it('a successful lookup with no room game, or an existing award stamp, is done', async () => {
    expect(await awardRoomGamePoints(db({}), 'abcd', 'lease-owner')).toBe('done')
    const stamped = db({
      room_games: { data: { id: 'rg', room_id: 'r', points_awarded_at: '2026-01-01' }, error: null },
    })
    expect(await awardRoomGamePoints(stamped, 'abcd', 'lease-owner')).toBe('done')
  })

  it('an untracked finish keeps the legacy best-effort answer on a lookup error', async () => {
    const supabase = db({ room_games: { data: null, error: { message: 'boom' } } })
    expect(await awardRoomGamePoints(supabase, 'abcd')).toBe('done')
  })
})
