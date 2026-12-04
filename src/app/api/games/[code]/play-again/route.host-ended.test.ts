import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * Play Again in a room its host ENDED. The database refuses to promote a spectator while the room is still `finished` +
 * `host_ended` (players_require_unfinished_game_on_promote), and Play Again's seat reset promotes the host seat, so the reopen
 * and the reset have to be ONE step (reopen_host_ended_game_for_play_again) that runs before anything else promotes a seat.
 * The fake below enforces that guard on every players write and implements the RPC the way the SQL does.
 */

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<unknown>) => void fn(),
}))
vi.mock('server-only', () => ({}))

const HOST_PID = '11111111-1111-4111-8111-111111111111'
const OTHER_PID = '22222222-2222-4222-8222-222222222222'

type Row = Record<string, unknown>
let games: Row[]
let players: Row[]
let rpcCalls: { fn: string; args: Row }[]
let rpcOutcome: Row | null
let failSecondPlayersWrite = false

const guardRefuses = (gameId: string) => {
  const g = games.find((x) => x.id === gameId)
  return g?.status === 'finished' && g?.result_reason === 'host_ended'
}

const supabase = {
  ...makeSupabaseStub({
    games: ({ op, payload }) => {
      if (op === 'update') {
        Object.assign(games[0], payload as Row)
        return { data: games[0], error: null }
      }
      return { data: games[0], error: null }
    },
    players: ({ op, payload, filters }) => {
      if (op !== 'update') return { data: players, error: null }
      const p = payload as Row
      if (p.spectator === false && guardRefuses(String(filters.game_id))) {
        return { data: null, error: { message: 'game_finished: cannot seat a player in a game its host ended' } }
      }
      if (failSecondPlayersWrite && p.spectator === false) return { data: null, error: { message: 'boom' } }
      for (const row of players) {
        if (row.is_bot !== true && (p.spectator === true || row.id === HOST_PID)) row.spectator = p.spectator
      }
      return { data: null, error: null }
    },
  }),
  rpc: async (fn: string, args: Row) => {
    rpcCalls.push({ fn, args })
    if (rpcOutcome) {
      // The room stopped being host-ended between the route's read and the locked check.
      if (rpcOutcome.status === 'not_host_ended') Object.assign(games[0], { status: 'waiting', result_reason: null })
      return { data: rpcOutcome, error: null }
    }
    const g = games[0]
    if (!(g.status === 'finished' && g.result_reason === 'host_ended'))
      return { data: { status: 'not_host_ended' }, error: null }
    if (g.sessions_played !== args.p_expected_sessions_played)
      return { data: { status: 'session_changed' }, error: null }
    Object.assign(g, {
      status: 'waiting',
      result_reason: null,
      finished_at: null,
      session_started_at: null,
      sessions_played: (g.sessions_played as number) + 1,
    })
    for (const p of players)
      if (p.is_bot !== true) p.spectator = !(args.p_keep_player_ids as string[]).includes(p.id as string)
    return { data: { status: 'reopened' }, error: null }
  },
}

vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  games = [gameRow({ status: 'finished', result_reason: 'host_ended', sessions_played: 3, game_type: 'trivia' })]
  players = [
    { id: HOST_PID, game_id: 'ABCD', is_bot: false, spectator: false },
    { id: OTHER_PID, game_id: 'ABCD', is_bot: false, spectator: false },
  ]
  rpcCalls = []
  rpcOutcome = null
  failSecondPlayersWrite = false
})

const post = (body: Row = {}) =>
  POST(
    jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN, hostPlayerId: HOST_PID, ...body }),
    codeParams()
  )

describe('POST /api/games/[code]/play-again in a room its host ended', () => {
  it('reopens the room and seats the host again (the reset no longer trips the promotion guard)', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(rpcCalls).toEqual([
      {
        fn: 'reopen_host_ended_game_for_play_again',
        args: { p_game_id: 'ABCD', p_expected_sessions_played: 3, p_keep_player_ids: [HOST_PID] },
      },
    ])
    expect(games[0]).toMatchObject({ status: 'waiting', result_reason: null, sessions_played: 4 })
    expect(players.map((p) => [p.id, p.spectator])).toEqual([
      [HOST_PID, false],
      [OTHER_PID, true],
    ])
  })

  it('a stale request (another Play Again got in first) changes nothing and answers 409', async () => {
    rpcOutcome = { status: 'session_changed' }
    const res = await post()
    expect(res.status).toBe(409)
    expect(games[0]).toMatchObject({ status: 'finished', result_reason: 'host_ended', sessions_played: 3 })
    expect(players.every((p) => p.spectator === false)).toBe(true)
  })

  it('never reaches the state "finished and everybody a spectator": a failure after the reopen leaves a waiting lobby', async () => {
    failSecondPlayersWrite = true
    const res = await post()
    expect(res.status).toBe(500)
    expect(games[0].status).toBe('waiting')
    expect(games[0].result_reason).toBeNull()
  })

  it('a room that is NOT host-ended does not call the reopen function', async () => {
    games = [gameRow({ status: 'finished', result_reason: null, sessions_played: 3, game_type: 'trivia' })]
    const res = await post()
    expect(res.status).toBe(200)
    expect(rpcCalls).toEqual([])
  })

  it('the locked row decides: a room that stopped being host-ended after the read just takes the ordinary path', async () => {
    rpcOutcome = { status: 'not_host_ended' }
    const res = await post()
    expect(res.status).toBe(200)
    expect(rpcCalls).toHaveLength(1)
  })
})
