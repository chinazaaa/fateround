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
    game: { game_type: 'whot', status: 'waiting', max_players: 6 },
  }),
}))

let RPC_ERRORS: ({ code?: string; message: string } | null)[] = []
let ROSTER: { id: string; name: string; is_bot: boolean; spectator: boolean }[] = []
const rpcNames: string[] = []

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
  rpc: async (_fn: string, args: { p_name: string }) => {
    rpcNames.push(args.p_name)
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

  it('any other RPC failure is still a 500', async () => {
    RPC_ERRORS = [{ code: '57014', message: 'canceling statement' }]
    const res = await addBot()
    expect(res.status).toBe(500)
  })
})
