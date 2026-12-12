import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// add_extra_bot inserts a players row, so the players_enforce_join_rules trigger can refuse it when a human
// join committed between this route's reads and the insert. That must surface as a 4xx, not a 500.

vi.mock('server-only', () => ({}))
vi.mock('@/lib/identity-server', () => ({ getProfileFromRequest: async () => null }))
vi.mock('@/lib/game-admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/game-admin')>()),
  assertHostGame: async () => ({
    error: null,
    status: 200,
    game: { game_type: GAME_TYPE, status: 'waiting', max_players: 6 },
  }),
}))

let GAME_TYPE = 'whot'
let ON_RPC: (() => void) | null = null
let RPC_ERRORS: ({ code?: string; message: string } | null)[] = []
let ROSTER: { id: string; name: string; is_bot: boolean; spectator: boolean; monopoly_token?: string | null }[] = []
const rpcNames: string[] = []
const rpcTokens: (string | null)[] = []

const client = {
  from: () => {
    let seatedOnly = false
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (col: string) => {
        if (col === 'spectator') seatedOnly = true
        return chain
      },
      then: (resolve: (v: unknown) => unknown) =>
        resolve({ data: seatedOnly ? ROSTER.filter((p) => !p.spectator) : ROSTER, error: null }),
    }
    return chain
  },
  rpc: async (_fn: string, args: { p_name: string; p_monopoly_token: string | null }) => {
    rpcNames.push(args.p_name)
    rpcTokens.push(args.p_monopoly_token)
    ON_RPC?.()
    const error = RPC_ERRORS.length > 1 ? RPC_ERRORS.shift()! : (RPC_ERRORS[0] ?? null)
    return { data: error ? null : { outcome: 'ok', player_id: 'b1' }, error }
  },
}
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => client }))

type Post = typeof import('./route').POST
let POST: Post

async function addBot() {
  return POST(
    new NextRequest('https://x.test/api/games/ABCD/bots', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostToken: 'h' }),
    }),
    { params: Promise.resolve({ code: 'abcd' }) }
  )
}

beforeEach(async () => {
  POST ??= (await import('./route')).POST
  vi.spyOn(console, 'error').mockImplementation(() => {})
  ROSTER = []
  rpcNames.length = 0
  rpcTokens.length = 0
  GAME_TYPE = 'whot'
  ON_RPC = null
  RPC_ERRORS = [null]
})

describe('POST /api/games/[code]/bots — the trigger refuses the bot row', () => {
  it('lobby full is the room-full 400, not a 500', async () => {
    RPC_ERRORS = [{ code: 'PJ001', message: 'players_join_lobby_full' }]
    const res = await addBot()
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'Room is already full — remove a player first' })
  })

  it('a name taken in the meantime is retried with a fresh roster, then a retryable 409', async () => {
    RPC_ERRORS = [{ code: 'PJ002', message: 'players_join_name_taken' }]
    const res = await addBot()
    expect(res.status).toBe(409)
    expect(rpcNames.length).toBeGreaterThan(1)
  })

  it('a bot name taken by a racing join is retried and the add succeeds', async () => {
    RPC_ERRORS = [{ code: 'PJ002', message: 'players_join_name_taken' }, null]
    const res = await addBot()
    expect(res.status).toBe(200)
    expect(rpcNames).toHaveLength(2)
  })

  it('never picks a name a spectator already uses', async () => {
    ROSTER = [{ id: 's1', name: 'bot 1', is_bot: false, spectator: true }]
    const res = await addBot()
    expect(res.status).toBe(200)
    expect(rpcNames).toEqual(['Bot 2'])
  })

  it('a room the host ended after the checks answers the same 409 as /api/players, with no name retry', async () => {
    RPC_ERRORS = [{ code: 'P0001', message: 'game_finished: cannot seat a player in a game its host ended' }]
    const res = await addBot()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'This session has ended' })
    expect(rpcNames).toHaveLength(1)
  })

  it('any other RPC failure is still a 500', async () => {
    RPC_ERRORS = [{ code: '57014', message: 'canceling statement' }]
    const res = await addBot()
    expect(res.status).toBe(500)
  })

  describe('monopoly token on retry', () => {
    const tokenTaken = {
      code: '23505',
      message: 'duplicate key value violates unique constraint "players_game_monopoly_token_unique"',
    }

    it('recomputes the token from the refreshed roster when a racing join takes it', async () => {
      GAME_TYPE = 'monopoly'
      RPC_ERRORS = [{ code: 'PJ002', message: 'players_join_name_taken' }, null]
      ON_RPC = () => {
        // Between attempts a human takes the token the first attempt picked.
        if (rpcTokens.length === 1) {
          ROSTER = [{ id: 'h1', name: 'Ann', is_bot: false, spectator: false, monopoly_token: rpcTokens[0] }]
        }
      }
      const res = await addBot()
      expect(res.status).toBe(200)
      expect(rpcTokens).toHaveLength(2)
      expect(rpcTokens[1]).not.toBeNull()
      expect(rpcTokens[1]).not.toBe(rpcTokens[0])
    })

    it('a token collision is retried with a fresh roster, never a 500', async () => {
      GAME_TYPE = 'monopoly'
      RPC_ERRORS = [tokenTaken, null]
      ON_RPC = () => {
        if (rpcTokens.length === 1) {
          ROSTER = [{ id: 'h1', name: 'Ann', is_bot: false, spectator: false, monopoly_token: rpcTokens[0] }]
        }
      }
      const res = await addBot()
      expect(res.status).toBe(200)
      expect(rpcTokens[1]).not.toBe(rpcTokens[0])
    })

    it('exhausted token retries are the retryable 409', async () => {
      GAME_TYPE = 'monopoly'
      RPC_ERRORS = [tokenTaken]
      const res = await addBot()
      expect(res.status).toBe(409)
      expect(rpcTokens).toHaveLength(3)
    })
  })
})
