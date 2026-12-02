import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_TOKEN, codeParams, jsonRequest, makeSupabaseStub } from '@/test-support/tournament-host-auth'

/**
 * A Scrabble room of a bracket round is dealt by start_scrabble_game, which also flips the room to `active` in the SAME transaction.
 * The route therefore deals ONLY the room's expected members (a stray joiner is not part of the round: `partialRoster`) and writes
 * no games flip of its own for Scrabble; Whot still flips here.
 */

vi.mock('server-only', () => ({}))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}))

const initializeScrabbleGame = vi.fn()
const initializeWhotGame = vi.fn()
vi.mock('@/lib/scrabble', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/scrabble')>()),
  initializeScrabbleGame: (...args: unknown[]) => initializeScrabbleGame(...args),
}))
vi.mock('@/lib/whot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whot')>()),
  initializeWhotGame: (...args: unknown[]) => initializeWhotGame(...args),
}))

let gameType = 'scrabble'
const gameWrites: unknown[] = []
const roomWrites: unknown[] = []

function stub() {
  return makeSupabaseStub({
    tournaments: () => ({
      data: { host_token: HOST_TOKEN, format: 'school', status: 'active', game_type: gameType, game_config: {} },
      error: null,
    }),
    tournament_games: (ctx) => {
      if (ctx.op === 'update') {
        roomWrites.push(ctx.payload)
        return { data: null, error: null }
      }
      return {
        data: [{ id: 'tg1', game_id: 'ROOM1', round_number: 1, is_bye: false, member_ids: ['t1', 't2'] }],
        error: null,
      }
    },
    tournament_players: () => ({
      data: [
        { id: 't1', player_name: 'Ann', is_eliminated: false },
        { id: 't2', player_name: 'Bob', is_eliminated: false },
      ],
      error: null,
    }),
    games: (ctx) => {
      if (ctx.op === 'update') {
        gameWrites.push(ctx.payload)
        return { data: null, error: null }
      }
      return { data: { status: 'waiting' }, error: null }
    },
    players: () => ({
      data: [
        { id: 'p1', name: 'Ann', spectator: false },
        { id: 'p2', name: 'Bob', spectator: false },
        { id: 'p3', name: 'Stray', spectator: false },
      ],
      error: null,
    }),
  })
}
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => stub() }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => stub() }))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  gameType = 'scrabble'
  gameWrites.length = 0
  roomWrites.length = 0
  initializeScrabbleGame.mockReset().mockResolvedValue({})
  initializeWhotGame.mockReset().mockResolvedValue({})
})

const post = () =>
  POST(jsonRequest('/api/tournaments/TCODE/rounds/start', { hostToken: HOST_TOKEN }), codeParams('TCODE'))

describe('POST /api/tournaments/[code]/rounds/start — dealing a group room', () => {
  it('scrabble: deals only the expected members, on purpose, and writes no games flip (the deal activated the room)', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ started: 1 })
    expect(initializeScrabbleGame).toHaveBeenCalledTimes(1)
    const [, gameId, seats, opts] = initializeScrabbleGame.mock.calls[0]
    expect(gameId).toBe('ROOM1')
    expect(seats).toEqual(['p1', 'p2'])
    expect(opts).toEqual({ partialRoster: true })
    expect(gameWrites).toEqual([])
    // the bracket row still goes active
    expect(roomWrites).toEqual([{ status: 'active' }])
  })

  it('scrabble: a refused deal (another start won, or the bookkeeping is still owed) is a 409 and flips nothing', async () => {
    initializeScrabbleGame.mockResolvedValue({ error: 'The previous round is still being finalised', conflict: true })
    const res = await post()
    expect(res.status).toBe(409)
    expect(gameWrites).toEqual([])
    expect(roomWrites).toEqual([])
  })

  it('whot: the route still flips the room itself', async () => {
    gameType = 'whot'
    const res = await post()
    expect(res.status).toBe(200)
    expect(initializeWhotGame).toHaveBeenCalledTimes(1)
    expect(gameWrites).toHaveLength(1)
    expect(gameWrites[0]).toMatchObject({ status: 'active', current_round_number: 1 })
  })
})
