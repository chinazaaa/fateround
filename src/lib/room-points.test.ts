import { describe, it, expect } from 'vitest'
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

describe('awardRoomGamePoints read errors', () => {
  type Err = { message: string } | null
  function makeClient(fail: Partial<Record<string, Err>>, roster: { players: unknown[]; members: unknown[] }) {
    const calls: string[] = []
    const rows: Record<string, unknown> = {
      room_games: { id: 'rg1', room_id: 'ROOM', points_awarded_at: null },
      games: { game_type: 'custom', status: 'finished' },
      players: roster.players,
      room_members: roster.members,
    }
    const client = {
      from(table: string) {
        const result = { data: fail[table] ? null : rows[table], error: fail[table] ?? null }
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          update: () => {
            calls.push(`update:${table}`)
            return b
          },
          maybeSingle: async () => result,
          single: async () => result,
          then: (res: (v: unknown) => unknown) => Promise.resolve(result).then(res),
        }
        return b
      },
      rpc: async (fn: string, args: { p_awards: unknown[] }) => {
        calls.push(`rpc:${fn}:${args.p_awards.length}`)
        return { data: 'awarded', error: null }
      },
    }
    return { client: client as never, calls }
  }
  const full = {
    players: [{ id: 'p1', name: 'Ada', room_member_id: 'm1', spectator: false }],
    members: [{ id: 'm1', display_name: 'Ada' }],
  }
  const boom = { message: 'boom' }

  it.each([
    ['players', { players: boom }],
    ['room_members', { room_members: boom }],
  ])('throws and writes nothing when the %s read fails', async (_name, fail) => {
    for (const lease of [undefined, 'A']) {
      const { client, calls } = makeClient(fail, full)
      await expect(awardRoomGamePoints(client, 'g', lease)).rejects.toThrow('roster read failed')
      expect(calls).toEqual([])
    }
  })

  it.each([
    ['room_games', { room_games: boom }],
    ['games', { games: boom }],
  ])('a lease owner throws when the %s lookup fails', async (_name, fail) => {
    const { client, calls } = makeClient(fail, full)
    await expect(awardRoomGamePoints(client, 'g', 'A')).rejects.toThrow('lookup failed')
    expect(calls).toEqual([])
  })

  it('a successful empty roster still submits the award', async () => {
    const { client, calls } = makeClient({}, { players: [], members: [] })
    await expect(awardRoomGamePoints(client, 'g', 'A')).resolves.toBe('done')
    expect(calls).toEqual(['rpc:award_room_game_points_fenced:0'])
  })
})
