import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// A concurrent join that passed this route's own pre-checks can still be refused by the
// players_enforce_join_rules trigger (PJ001 lobby full / PJ002 name taken). The route must turn that into
// the same 400 its pre-checks return — never a 500 — in every join branch.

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

// The Codewords late-join steps the rollback tests drive (everything else of the module stays real).
const lateJoin = vi.hoisted(() => ({
  // set once the rollback has run: from then on the players read is the rollback's seat confirmation
  armed: false,
  assign: null as null | (() => Promise<{ role: string | null; error: string | null }>),
  remove: null as null | (() => Promise<{ error: string | null; gameFinished: boolean; hostChanged?: true }>),
}))
vi.mock('@/lib/codewords', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/codewords')>()
  return {
    ...orig,
    assignCodewordsLateJoinOperative: (...args: Parameters<typeof orig.assignCodewordsLateJoinOperative>) =>
      lateJoin.assign ? lateJoin.assign() : orig.assignCodewordsLateJoinOperative(...args),
    removePlayerIfGameOpen: (...args: Parameters<typeof orig.removePlayerIfGameOpen>) => {
      lateJoin.armed = true
      return lateJoin.remove ? lateJoin.remove() : orig.removePlayerIfGameOpen(...args)
    },
  }
})

type InsertResult = { data: Record<string, unknown> | null; error: { code?: string; message: string } | null }

let GAME: Record<string, unknown> = {}
// Applied to GAME when a `players` insert runs: the game moving on between the route's read and the refusal.
let FLIP_ON_INSERT: Record<string, unknown> | null = null
// Head count the roster count queries report (the route's own seat pre-check).
let PLAYER_COUNT = 0
// What the late-join rollback's seat read finds (null: the seat is gone); `error` makes that read fail.
let SEAT: Record<string, unknown> | null = { id: 'p-new' }
let SEAT_READ_ERROR = false
// One entry is consumed per `players` insert; the last one repeats.
let INSERT_RESULTS: InsertResult[] = []
const inserts: Record<string, unknown>[] = []

function nextInsertResult(row: Record<string, unknown>): InsertResult {
  const result = INSERT_RESULTS.length > 1 ? INSERT_RESULTS.shift()! : INSERT_RESULTS[0]
  if (result.error) return result
  return { data: { id: 'p-new', gender: 'both', identity_gender: null, resume_token: 'TOK', ...row }, error: null }
}

function makeClient() {
  return {
    from: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        neq: () => chain,
        ilike: () => chain,
        update: () => chain,
        delete: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () =>
          table === 'players' && lateJoin.armed
            ? SEAT_READ_ERROR
              ? { data: null, error: { message: 'read failed' } }
              : { data: SEAT, error: null }
            : { data: table === 'games' ? GAME : null, error: null },
        insert: (row: Record<string, unknown>) => {
          if (table === 'players') {
            inserts.push(row)
            if (FLIP_ON_INSERT) GAME = { ...GAME, ...FLIP_ON_INSERT }
          }
          return {
            select: () => ({
              single: async () =>
                table === 'players' ? nextInsertResult(row) : { data: { id: 'x', ...row }, error: null },
            }),
          }
        },
        then: (resolve: (v: unknown) => unknown) => resolve({ data: [], count: PLAYER_COUNT, error: null }),
      }
      return chain
    },
  }
}

const client = makeClient()
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => client }))
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => client }))

type Post = typeof import('./route').POST
let POST: Post

async function join(body: Record<string, unknown> = {}) {
  return POST(
    new NextRequest('https://x.test/api/players', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameCode: 'abcd', playerName: 'Ann', ...body }),
    })
  )
}

const FULL = { code: 'PJ001', message: 'players_join_lobby_full' }
const TAKEN = { code: 'PJ002', message: 'players_join_name_taken' }

beforeEach(async () => {
  POST ??= (await import('./route')).POST
  inserts.length = 0
  FLIP_ON_INSERT = null
  lateJoin.assign = null
  lateJoin.remove = null
  SEAT = { id: 'p-new' }
  SEAT_READ_ERROR = false
  lateJoin.armed = false
  PLAYER_COUNT = 0
  INSERT_RESULTS = [{ data: null, error: FULL }]
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

function game(game_type: string, extra: Record<string, unknown> = {}) {
  GAME = { id: 'ABCD', status: 'waiting', game_type, max_players: 4, ...extra }
}

describe('POST /api/players — a join the database trigger refuses', () => {
  // [game type, message the branch returns for a full lobby, message for a taken name]
  const branches: [string, string, string][] = [
    ['uno', 'This game is full', 'That name is already taken'],
    ['whot', 'This game is full', 'That name is already taken'],
    ['monopoly', 'This game is full', 'That name is already taken'],
    ['yahtzee', 'This game is full', 'That name is already taken'],
    ['ludo', 'This game is full', 'That name is already taken'],
    ['chess', 'This game is full', 'That name is already taken'],
    ['scrabble', 'This game is full', 'That name is already taken'],
    ['codewords', 'This game is full', 'That name is already taken'],
    ['describe_it', 'This game is full', 'That name is already taken'],
    ['word_rush', 'This game is full', 'That name is already taken'],
    ['bingo', 'This bingo room is full', 'That name is already taken'],
    ['two_truths', 'This room is full', 'That name is already taken in this game'],
  ]

  it.each(branches)('%s: lobby full becomes the same 400 as the pre-check', async (type, full) => {
    game(type)
    INSERT_RESULTS = [{ data: null, error: FULL }]
    const res = await join({ monopolyToken: 'car' })
    expect(res.status).toBe(400)
    // A race loser never gets the watch flag, even though allow_viewers defaults on.
    await expect(res.json()).resolves.toEqual({ error: full })
    expect(inserts).toHaveLength(1)
  })

  it.each(branches)('%s: name taken becomes the same 400 as the pre-check', async (type, _full, taken) => {
    game(type)
    INSERT_RESULTS = [{ data: null, error: TAKEN }]
    const res = await join({ monopolyToken: 'car' })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: taken })
  })

  // A race loser (refused by the trigger after the route's pre-checks passed) can never be promised a
  // working "watch instead": the later viewer request depends on state that may change in between.
  // [label, game type, state of the game when the route read it, state it is in when the insert is refused]
  const states: [string, string, Record<string, unknown>, Record<string, unknown>][] = [
    ['waiting', 'uno', {}, {}],
    ['waiting codewords', 'codewords', {}, {}],
    ['started meanwhile', 'uno', {}, { status: 'active' }],
    ['codewords started meanwhile', 'codewords', {}, { status: 'active' }],
    ['finished meanwhile', 'uno', {}, { status: 'finished' }],
    ['viewers disabled', 'uno', { allow_viewers: false }, {}],
    ['viewers disabled meanwhile', 'uno', {}, { allow_viewers: false }],
  ]

  it.each(states)('%s: a race loser never gets the watch offer', async (_label, type, extra, flip) => {
    game(type, extra)
    FLIP_ON_INSERT = flip
    const res = await join({ joinAsViewer: false })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'This game is full' })
    expect(inserts).toHaveLength(1)
  })

  it('a pre-check refusal (no seat before the insert) still offers watch instead', async () => {
    game('uno', { max_players: 1 })
    PLAYER_COUNT = 99
    const res = await join()
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'This game is full', full: true })
    expect(inserts).toHaveLength(0)
  })

  it('omits the watch-instead flag when the game does not allow viewers (plain full error)', async () => {
    game('uno', { allow_viewers: false })
    const res = await join()
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'This game is full' })
  })

  it('still answers 500 for an unrelated insert failure', async () => {
    game('uno')
    INSERT_RESULTS = [{ data: null, error: { code: '23503', message: 'insert violates foreign key' } }]
    const res = await join()
    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toEqual({ error: 'Something went wrong. Please try again.' })
  })

  it('anonymous room: full lobby is the room-full 400', async () => {
    game('anonymous_messages')
    INSERT_RESULTS = [{ data: null, error: FULL }]
    const res = await join({ playerName: undefined })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ error: 'This room is full' })
  })

  it('anonymous room: a generated name that lost a race is regenerated and the join succeeds', async () => {
    game('anonymous_messages')
    INSERT_RESULTS = [
      { data: null, error: TAKEN },
      { data: null, error: null },
    ]
    const res = await join({ playerName: undefined })
    expect(res.status).toBe(200)
    expect(inserts).toHaveLength(2)
  })

  it('anonymous room: gives up with the name-taken 400 after repeated collisions', async () => {
    game('anonymous_messages')
    INSERT_RESULTS = [{ data: null, error: TAKEN }]
    const res = await join({ playerName: undefined })
    expect(res.status).toBe(400)
    expect(inserts).toHaveLength(4)
  })
})

describe('POST /api/players — a Codewords late join whose role assignment fails', () => {
  const ok = (): InsertResult[] => [{ data: { id: 'p-new' }, error: null }]
  beforeEach(() => {
    game('codewords', { status: 'active', allow_late_players: true, codewords_late_join: true })
    INSERT_RESULTS = ok()
    lateJoin.assign = async () => ({ role: null, error: 'assign failed' })
  })

  it('the seat is removed and the join is an error while the room is still open', async () => {
    lateJoin.remove = async () => ({ error: null, gameFinished: false })
    const res = await join({ joinAsViewer: false })
    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toEqual({ error: 'assign failed' })
  })

  it('a room that FINISHED meanwhile keeps the seat, so the join answers with that seat instead of an error that hides it', async () => {
    lateJoin.remove = async () => ({ error: null, gameFinished: true })
    const res = await join({ joinAsViewer: false })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { playerId?: string; resumeToken?: string }
    expect(body.playerId).toBe('p-new')
    expect(body.resumeToken).toBe('TOK')
  })

  it('a room that finished but whose seat is GONE (kicked meanwhile) answers the error, never credentials that no longer resolve', async () => {
    lateJoin.remove = async () => ({ error: null, gameFinished: true })
    SEAT = null
    const res = await join({ joinAsViewer: false })
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('TOK')
  })

  it('a seat read that fails is not proof the seat exists', async () => {
    lateJoin.remove = async () => ({ error: null, gameFinished: true })
    SEAT_READ_ERROR = true
    expect((await join({ joinAsViewer: false })).status).toBe(500)
  })

  it('a seat the host made the host (hostChanged, not deleted) is retained: the join answers with it', async () => {
    lateJoin.remove = async () => ({ error: null, gameFinished: false, hostChanged: true })
    const res = await join({ joinAsViewer: false })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { playerId?: string }).playerId).toBe('p-new')
  })
})
