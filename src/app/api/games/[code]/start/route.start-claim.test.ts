import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_TOKEN, GAME_CODE, codeParams, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

/**
 * Overlapping starts (host double-tap, client retry). The status check in the route is not atomic
 * with the session writes, so every overlapping request used to seed the game: Trivia, Two Truths,
 * Quiplash, Word Hunt, ... ended up with their rounds twice (10 became 30, several "active" at
 * once) and the others answered the loser with a 500. The route now claims the lobby with one
 * conditional update; a request that loses the claim must stop before it reads or writes anything.
 */

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}))
vi.mock('server-only', () => ({}))

let claimRows: Array<{ id: string }> = []
let playersRead = 0
let gameType = 'trivia'
let roster: Array<Record<string, unknown>> = []
let flipRows: unknown = [{ id: 'ABCD' }]
const flips: Array<Record<string, unknown>> = []
const claimUpdates: Array<Record<string, unknown>> = []

const supabase = makeSupabaseStub({
  games: ({ op, payload, filters }) => {
    if (op === 'update' && (payload as Record<string, unknown>).status === 'active') {
      flips.push(filters)
      return { data: flipRows, error: null }
    }
    if (op === 'update') {
      claimUpdates.push(payload as Record<string, unknown>)
      if ((payload as Record<string, unknown>).start_claimed_at === null && !recordDone) releasedBeforeRecordDone = true
      const p = payload as Record<string, unknown>
      // The claim answers with the rows it won; the release only needs to not fail.
      return { data: p.start_claimed_at ? claimRows : [{ id: 'ABCD' }], error: null }
    }
    return { data: gameRow({ status: 'waiting', game_type: gameType }), error: null }
  },
  rounds: () => ({ data: { id: 'round-1' }, error: null }),
  word_grouping_solutions: () => ({ data: null, error: null }),
  players: () => {
    playersRead += 1
    return { data: roster, error: null }
  },
})

vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))
// Content-history recording is held open by the test so it can watch the claim release.
let recordGate: Promise<void> = Promise.resolve()
let recordDone = false
let releasedBeforeRecordDone = false
vi.mock('@/lib/seen-content', () => ({
  recordSeenContent: async () => {
    await recordGate
    recordDone = true
  },
  fetchSeenContentForPlayers: async () => new Map(),
}))

let POST: typeof import('./route').POST
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  claimRows = [{ id: 'ABCD' }]
  playersRead = 0
  gameType = 'trivia'
  roster = []
  flipRows = [{ id: 'ABCD' }]
  flips.length = 0
  claimUpdates.length = 0
  recordGate = Promise.resolve()
  recordDone = false
  releasedBeforeRecordDone = false
})

const start = () => POST(jsonRequest(`/api/games/${GAME_CODE}/start`, { hostToken: HOST_TOKEN }), codeParams())

describe('POST /api/games/[code]/start — overlapping starts', () => {
  it('turns away a start that lost the claim before it touches the session', async () => {
    claimRows = []
    const res = await start()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'Game already started' })
    expect(playersRead).toBe(0)
    // Only the failed claim; there is nothing to release.
    expect(claimUpdates).toHaveLength(1)
    expect(claimUpdates[0].start_claimed_at).toEqual(expect.any(String))
  })

  it('runs the start for the request that won the claim, then releases it', async () => {
    const res = await start()
    // No players seated, so the start stops at its first check — but only the winner got there.
    expect(res.status).toBe(400)
    expect(playersRead).toBe(1)
    expect(claimUpdates).toHaveLength(2)
    expect(claimUpdates[1]).toEqual({ start_claimed_at: null, start_claimed_by: null })
  })

  it('activates the game only while it still owns the claim', async () => {
    gameType = 'anonymous_messages'
    roster = [
      { id: 'a', name: 'a', spectator: false, gender: 'both' },
      { id: 'b', name: 'b', spectator: false, gender: 'both' },
    ]
    const res = await start()
    expect(res.status).toBe(200)
    expect(flips).toHaveLength(1)
    // The flip is fenced on the owner token the claim stamped.
    expect(flips[0].start_claimed_by).toEqual(expect.any(String))
  })

  it('answers 409 when a later start took over the claim before this one activated', async () => {
    gameType = 'anonymous_messages'
    roster = [
      { id: 'a', name: 'a', spectator: false, gender: 'both' },
      { id: 'b', name: 'b', spectator: false, gender: 'both' },
    ]
    flipRows = [] // the conditional update matched no row: another start owns the game now
    const res = await start()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'Game already started' })
  })

  it('finishes recording content history before it releases the claim', async () => {
    gameType = 'word_grouping'
    roster = [
      { id: 'a', name: 'a', spectator: false, gender: 'both' },
      { id: 'b', name: 'b', spectator: false, gender: 'both' },
    ]
    // The recorder is slow (it reads the players, then upserts). If the claim were released while it
    // is still running, a second start could begin before history is written, and the recorder's
    // fenced client would fail its ownership check and silently drop the history.
    let open!: () => void
    recordGate = new Promise<void>((resolve) => {
      open = resolve
    })
    const pending = start()
    await new Promise((r) => setTimeout(r, 50))
    expect(releasedBeforeRecordDone).toBe(false)
    open()
    const res = await pending
    expect(res.status).toBe(200)
    expect(recordDone).toBe(true)
    expect(releasedBeforeRecordDone).toBe(false)
    expect(claimUpdates.at(-1)).toEqual({ start_claimed_at: null, start_claimed_by: null })
  })
})
