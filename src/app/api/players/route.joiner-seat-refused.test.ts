import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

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
/** The seat insert is refused by the database (the host just ended the game). */
const CLOSED_ERROR = { message: 'game_finished: the host ended this game' }
let SEAT_ERROR: { message: string; code?: string } = CLOSED_ERROR
let participantDeleteError: { message: string } | null = null
const participantDeletes: unknown[] = []
const participantInserts: Array<Record<string, unknown>> = []

function makeClient() {
  return {
    from: (table: string) => {
      let deleting = false
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          if (deleting && table === 'participants') participantDeletes.push([col, val])
          return chain
        },
        neq: () => chain,
        ilike: () => chain,
        update: () => chain,
        delete: () => {
          deleting = true
          return chain
        },
        maybeSingle: async () => ({ data: table === 'games' ? GAME : null, error: null }),
        single: async () => ({ data: null, error: null }),
        insert: (payload: Record<string, unknown>) => {
          if (table === 'participants') participantInserts.push(payload)
          return {
            select: () => ({
              single: async () =>
                table === 'participants'
                  ? { data: { id: 'part-new' }, error: null }
                  : { data: null, error: SEAT_ERROR },
            }),
          }
        },
        then: (resolve: (v: unknown) => unknown) =>
          resolve({ data: [], count: 0, error: deleting && table === 'participants' ? participantDeleteError : null }),
      }
      return chain
    },
  }
}

const client = makeClient()
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => client }))
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => client }))

let POST: typeof import('./route').POST
const join = () =>
  POST(
    new NextRequest('https://x.test/api/players', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameCode: 'abcd', playerName: 'Joiner', gender: 'male', identityGender: 'male' }),
    })
  )

// The route module is large: load it once, outside any single test's timeout, even on a loaded CI runner.
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 120_000)

beforeEach(() => {
  SEAT_ERROR = CLOSED_ERROR
  participantDeleteError = null
  participantDeletes.length = 0
  participantInserts.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const base = { id: 'ABCD', status: 'waiting', game_type: 'smash_marry_kill', participant_mode: 'joiners' }

// The names-only branch stores every participant as 'female'; the gender-based branch stores the joiner's own gender.
// Asserting the stored value is what tells the two POST branches apart (both fixtures otherwise look alike).
describe.each([
  ['names-only joiners', { ...base, gender_based: false }, 'female'],
  ['gender-based joiners poll', { ...base, gender_based: true }, 'male'],
])('POST /api/players: %s whose seat insert is refused', (_name, game, insertedGender) => {
  beforeEach(() => {
    GAME = game
  })

  it('removes the new participant and answers the clean rejection', async () => {
    const res = await join()
    expect(res.status).toBe(409)
    expect(participantInserts).toHaveLength(1)
    expect(participantInserts[0]).toMatchObject({ gender: insertedGender })
    expect(participantDeletes).toEqual([['id', 'part-new']])
  })

  it('keeps the CONFIRMED closed-session 409 when the participant cleanup also fails (the orphan is logged by id, not reported as a retryable 500)', async () => {
    participantDeleteError = { message: 'delete failed' }
    const res = await join()
    expect(res.status).toBe(409)
    expect(participantInserts).toHaveLength(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('part-new'), expect.anything())
  })

  it('does not report a clean rejection while the participant row could not be removed (any other refusal)', async () => {
    SEAT_ERROR = { message: 'lobby full', code: 'PJ001' }
    participantDeleteError = { message: 'delete failed' }
    const res = await join()
    expect(res.status).toBe(500)
    expect(participantInserts).toHaveLength(1)
    expect(participantInserts[0]).toMatchObject({ gender: insertedGender })
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('part-new'), expect.anything())
  })
})
