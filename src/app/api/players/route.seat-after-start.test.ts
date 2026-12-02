import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * A join that read the lobby while it was `waiting` can reach its insert after the start committed: the database refuses the
 * seat (error code UF409, see players_seat_only_while_waiting). The joiner must be told to retry (409) so a fresh read applies
 * the ordinary rules of the active game; any other insert failure stays a 500.
 */

vi.mock('server-only', () => ({}))
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  enforceRateLimit: async () => null,
}))
vi.mock('@/lib/identity-server', () => ({ getProfileFromRequest: async () => null }))
vi.mock('@/lib/push', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/push')>()),
  maybeNotifyHostPlayerJoined: async () => {},
}))

let GAME: Record<string, unknown> = {}
let insertError: { code: string; message: string } | null = null

const client = {
  from: (table: string) => {
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: () => chain,
      neq: () => chain,
      ilike: () => chain,
      update: () => chain,
      maybeSingle: async () => ({ data: table === 'games' ? GAME : null, error: null }),
      insert: (row: Record<string, unknown>) => ({
        select: () => ({
          single: async () =>
            insertError
              ? { data: null, error: insertError }
              : {
                  data: { id: 'p-new', gender: 'both', identity_gender: null, resume_token: 'TOK', ...row },
                  error: null,
                },
        }),
      }),
      then: (resolve: (v: unknown) => unknown) => resolve({ data: [], count: 0, error: null }),
    }
    return chain
  },
}
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => client }))
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => client }))

type Post = typeof import('./route').POST
let POST: Post

const join = () =>
  POST(
    new NextRequest('https://x.test/api/players', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameCode: 'abcd', playerName: 'Late' }),
    })
  )

beforeEach(async () => {
  POST ??= (await import('./route')).POST
  insertError = null
}, 60_000)

describe.each(['uno', 'scrabble'])('POST /api/players — %s join racing the start', (gameType) => {
  beforeEach(() => {
    GAME = { id: 'ABCD', status: 'waiting', game_type: gameType, session_started_at: null }
  })

  it('a seat refused because the game just started is a 409 retry prompt', async () => {
    insertError = { code: 'UF409', message: 'a seat can only be created while the game is waiting' }
    const res = await join()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'The game just started — please try again.' })
  })

  it('any other insert failure is still an internal error', async () => {
    insertError = { code: 'XX000', message: 'boom' }
    expect((await join()).status).toBe(500)
  })

  it('an ordinary join succeeds', async () => {
    expect((await join()).status).toBe(200)
  })
})
