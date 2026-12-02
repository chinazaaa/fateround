import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_TOKEN, GAME_CODE, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * A Start deals through the shared initializers, which replace the previous round's rows; those rows are still read by the
 * previous round's owed post-finish bookkeeping. The refusal is decided INSIDE the start function (on the locked games row, before it
 * writes anything), so the route only maps its answer: while the bookkeeping is owed the Start answers a retryable 409 and
 * writes nothing (no table of its own, no games flip); once it settled the same Start deals and activates in one call.
 */

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}))
vi.mock('server-only', () => ({}))

let gameType = 'uno'
let marker: unknown = null
const writes: string[] = []
const startCalls: string[] = []

const stub = makeSupabaseStub({
  games: (ctx) => {
    if (ctx.op === 'update') {
      writes.push('games:update')
      return { data: null, error: null }
    }
    if (ctx.selects.includes('finish_bookkeeping')) return { data: { finish_bookkeeping: marker }, error: null }
    return { data: gameRow({ status: 'waiting', game_type: gameType }), error: null }
  },
  players: () => ({
    data: ['a', 'b'].map((id) => ({ id, name: id, spectator: false, gender: 'both', is_bot: false })),
    error: null,
  }),
  uno_sessions: (ctx) =>
    ctx.op === 'select'
      ? { data: null, error: null }
      : (writes.push(`uno_sessions:${ctx.op}`), { data: null, error: null }),
  uno_player_hands: (ctx) => (writes.push(`uno_player_hands:${ctx.op}`), { data: null, error: null }),
  scrabble_sessions: (ctx) =>
    ctx.op === 'select'
      ? { data: null, error: null }
      : (writes.push(`scrabble_sessions:${ctx.op}`), { data: null, error: null }),
  scrabble_player_state: (ctx) => (writes.push(`scrabble_player_state:${ctx.op}`), { data: null, error: null }),
})
let claim: 'held' | 'settled' = 'held'
const supabase = {
  ...stub,
  rpc: async (name: string) => {
    // the start function, as the database decides it on the locked row: refused while the marker is owed
    if (name === 'start_uno_game' || name === 'start_scrabble_game') {
      startCalls.push(name)
      return { data: { status: marker ? 'bookkeeping_pending' : 'started' }, error: null }
    }
    if (name !== 'claim_finish_bookkeeping') return { data: null, error: null }
    if (claim === 'settled') {
      marker = null
      return { data: { status: 'none' }, error: null }
    }
    return { data: { status: 'held' }, error: null }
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
  gameType = 'uno'
  marker = { finished_at: 'x', attempts: 0, leaver: 'a' }
  claim = 'held'
  writes.length = 0
  startCalls.length = 0
})

const start = () => POST(jsonRequest(`/api/games/${GAME_CODE}/start`, { hostToken: HOST_TOKEN }), codeParams())

describe.each(['uno', 'scrabble'])(
  'POST /api/games/[code]/start — %s with the previous round owing its bookkeeping',
  (type) => {
    beforeEach(() => {
      gameType = type
    })

    it('is a retryable 409 and replaces nothing', async () => {
      const res = await start()
      expect(res.status).toBe(409)
      // the start function was asked (twice: once more after the recovery attempt) and refused; nothing was written by the route
      expect(startCalls).toEqual([`start_${type}_game`, `start_${type}_game`])
      expect(writes).toEqual([])
    })

    it('deals (and activates in the same call) once the owed bookkeeping has settled', async () => {
      claim = 'settled'
      const res = await start()
      expect(res.status).toBe(200)
      expect(startCalls).toEqual([`start_${type}_game`, `start_${type}_game`])
      // the route writes no table and no games flip of its own: the start function dealt AND activated
      expect(writes).toEqual([])
    })
  }
)
