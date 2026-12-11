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

  it('a round that published NO winner (every seat knocked out) is a draw: no seat is ranked first', async () => {
    const order = await getCompetitiveStandings(
      world('no_mercy', { session: { eliminated_player_ids: ['A', 'B', 'C', 'D'] } }),
      'G',
      'uno',
      players as never
    )
    expect(order).toEqual([])
  })

  it('a no-winner round with a live seat still ranks normally', async () => {
    const order = await getCompetitiveStandings(
      world('no_mercy', { session: { eliminated_player_ids: ['A', 'B', 'C'] } }),
      'G',
      'uno',
      players as never
    )
    expect(order[0]).toBe('D')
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

describe('a failed UNO standings read is never ranked as "the winner only" for a lease-owned award', () => {
  const num = (id: string, value: number) => ({ id, color: 'red', kind: 'number', value })
  type Answer = { data: unknown; error: { message: string } | null }
  const world = (
    fail: 'uno_sessions' | 'uno_player_hands' | 'games.settings' | 'players' | 'room_members' | null,
    hands: unknown[] | null,
    session: Record<string, unknown> = { winner_player_id: 'A', eliminated_player_ids: [] },
    /** seats flagged spectator in the committed rows; `C` is a watch-only spectator who is not a seat of the round */
    spectators: string[] = [],
    withWatcher = false
  ) => {
    const awards: unknown[] = []
    const answer = (table: string, cols?: string): Answer => {
      const failing =
        fail === table || (fail === 'games.settings' && table === 'games' && cols?.includes('uno_team_mode'))
      if (failing) return { data: null, error: { message: 'boom' } }
      switch (table) {
        case 'room_games':
          return { data: { id: 'rg', room_id: 'r', points_awarded_at: null }, error: null }
        case 'games':
          return {
            data: cols?.includes('uno_team_mode')
              ? { uno_team_mode: false, uno_mode: 'classic' }
              : { game_type: 'uno', status: 'finished' },
            error: null,
          }
        case 'players':
          return {
            data: (withWatcher ? ['A', 'B', 'C'] : ['A', 'B']).map((id) => ({
              id,
              name: id,
              room_member_id: `m${id}`,
              spectator: spectators.includes(id) || id === 'C',
            })),
            error: null,
          }
        case 'room_members':
          return {
            data: [
              { id: 'mA', display_name: 'A' },
              { id: 'mB', display_name: 'B' },
              { id: 'mC', display_name: 'C' },
            ],
            error: null,
          }
        case 'uno_sessions':
          return {
            data: { turn_order: ['A', 'B'], finish_order: [], left_player_ids: [], ...session },
            error: null,
          }
        default:
          return { data: hands, error: null }
      }
    }
    const client = {
      from: (table: string) => {
        let cols: string | undefined
        const b: Record<string, unknown> = {
          select: (c?: string) => {
            cols = c
            return b
          },
          eq: () => b,
          maybeSingle: async () => answer(table, cols),
          then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
            Promise.resolve(answer(table, cols)).then(ok, bad),
        }
        return b
      },
      rpc: async (name: string, args: unknown) => {
        if (name === 'award_room_game_points_fenced') awards.push(args)
        return { data: 'awarded', error: null }
      },
    } as unknown as SupabaseClient
    return { client, awards }
  }
  const handRows = [
    { player_id: 'A', cards: [num('a', 5)] },
    { player_id: 'B', cards: [num('b', 1)] },
  ]
  const players = ['A', 'B'].map((id) => ({ id, name: id, room_member_id: `m${id}` }))

  it.each(['uno_sessions', 'uno_player_hands', 'games.settings'] as const)(
    'throws when the %s read fails and the caller asked for strict reads',
    async (fail) => {
      await expect(
        getCompetitiveStandings(world(fail, handRows).client, 'G', 'uno', players as never, { throwOnReadError: true })
      ).rejects.toThrow(/uno standings read failed/)
    }
  )

  it('without the strict option the legacy best-effort answer is kept (winner only when the hand read failed)', async () => {
    expect(
      await getCompetitiveStandings(world('uno_player_hands', handRows).client, 'G', 'uno', players as never)
    ).toEqual(['A'])
  })

  it('a hand read that SUCCEEDS but is empty keeps the winner-only fallback, even when strict', async () => {
    expect(
      await getCompetitiveStandings(world(null, []).client, 'G', 'uno', players as never, { throwOnReadError: true })
    ).toEqual(['A'])
  })

  // a timed finish publishes the lowest hand total as its winner (B here); the standings follow that published result
  const timedWinnerB = { winner_player_id: 'B', eliminated_player_ids: [] }

  it('a strict read that succeeds ranks by the hands (B holds the lower total here)', async () => {
    expect(
      await getCompetitiveStandings(world(null, handRows, timedWinnerB).client, 'G', 'uno', players as never, {
        throwOnReadError: true,
      })
    ).toEqual(['B', 'A'])
  })

  it('awardRoomGamePoints under a lease stamps NOTHING when the hand read fails (the marker stays for the retry)', async () => {
    const failed = world('uno_player_hands', handRows)
    await expect(awardRoomGamePoints(failed.client, 'g', 'lease-owner')).rejects.toThrow(/uno standings read failed/)
    expect(failed.awards).toEqual([])
    // the same award with a healthy read stamps the PLACEMENT points (B first), not participation for everybody
    const ok = world(null, handRows, timedWinnerB)
    expect(await awardRoomGamePoints(ok.client, 'g', 'lease-owner')).toBe('done')
    expect(ok.awards).toHaveLength(1)
    const points = Object.fromEntries(
      (ok.awards[0] as { p_awards: { member_id: string; points: number }[] }).p_awards.map((a) => [
        a.member_id,
        a.points,
      ])
    )
    expect(points.mB).toBeGreaterThan(points.mA)
  })

  it('a competitive UNO DRAW (every seat knocked out, no winner) awards no points (no placement, participation or party completion) but still counts the game as played for every member', async () => {
    const draw = world(null, handRows, { winner_player_id: null, eliminated_player_ids: ['A', 'B'] })
    expect(await awardRoomGamePoints(draw.client, 'g', 'lease-owner')).toBe('done')
    const awarded = (draw.awards[0] as { p_awards: { member_id: string; points: number }[] }).p_awards
    expect(awarded.length).toBeGreaterThan(0)
    expect(awarded.every((a) => a.points === 0)).toBe(true)
  })

  it('a draw where every seat is flagged spectator (committed knockouts) still credits every seat, never a watch-only spectator', async () => {
    const draw = world(null, handRows, { winner_player_id: null, eliminated_player_ids: ['A', 'B'] }, ['A', 'B'], true)
    expect(await awardRoomGamePoints(draw.client, 'g', 'lease-owner')).toBe('done')
    const awarded = (draw.awards[0] as { p_awards: { member_id: string; points: number }[] }).p_awards
    expect(awarded.map((a) => a.member_id).sort()).toEqual(['mA', 'mB'])
    expect(awarded.every((a) => a.points === 0)).toBe(true)
  })

  it.each([
    ['players', /players lookup failed/],
    ['room_members', /room members lookup failed/],
  ] as const)(
    'a failed %s read under a lease throws and stamps nothing (an empty or partial award list must not close the game)',
    async (fail, message) => {
      const failed = world(fail, handRows)
      await expect(awardRoomGamePoints(failed.client, 'g', 'lease-owner')).rejects.toThrow(message)
      expect(failed.awards).toEqual([])
    }
  )
})
