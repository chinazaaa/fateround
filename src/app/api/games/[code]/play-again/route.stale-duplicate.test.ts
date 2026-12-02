import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GAME_CODE,
  HOST_TOKEN,
  codeParams,
  gameRow,
  jsonRequest,
  makeSupabaseStub,
  type ResolverContext,
} from '@/test-support/host-auth'

/**
 * Play Again destroys round data game-wide (votes, rounds, UNO hands, ...). A DELAYED duplicate (a double tap, a retry) that
 * read round N must not do ANY of it once round N+1 exists: the request first CLAIMS the round it read (one guarded update of
 * `sessions_played`), before the first destructive write, and answers 409 having touched nothing when it loses. A request
 * that fails after the claim puts the round identity back. (The owed-bookkeeping refusal has its own file: route.bookkeeping-guard.test.ts.)
 */

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<unknown>) => {
    void fn()
  },
}))
vi.mock('server-only', () => ({}))

const clearUnoSessionData = vi.fn()
vi.mock('@/lib/uno', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/uno')>()),
  clearUnoSessionData: (...args: unknown[]) => clearUnoSessionData(...args),
}))

const reopenSecretMessageBoard = vi.fn()
vi.mock('@/lib/anonymous-messages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/anonymous-messages')>()),
  reopenSecretMessageBoard: (...args: unknown[]) => reopenSecretMessageBoard(...args),
}))

let game: Record<string, unknown>
/** the stored `games` row as the database holds it (the locked row decides) */
let stored: {
  sessions_played: number
  finish_bookkeeping: unknown
  status: string
  session_started_at: string | null
  play_again_claimed_at: string | null
}
/** the round data Play Again may wipe: every row says which round it belongs to */
let votes: string[]
/** every write, in order: `games:update <keys>@<sessions_played filter>` or `<table>:delete` */
const log: string[] = []
/** how many restoration updates (the update that puts sessions_played back) still fail */
let failRestore = 0
/** runs inside the database function, BEFORE it takes the games lock (the window a delayed request can lose) */
let beforeWipe: (() => Promise<void>) | null = null
/** runs inside the spectator-reset function (after the wipe, before the final reset) */
let beforeReset: (() => void) | null = null

/** the conditions of a PostgREST update, applied to the stored row at "commit time" */
const matches = (calls: readonly { method: string; args: readonly unknown[] }[]) =>
  calls.every((c) => {
    const [col, val] = c.args as [string, unknown]
    if (col === 'id') return true
    const have = (stored as Record<string, unknown>)[col]
    if (c.method === 'eq') return have === val
    if (c.method === 'is') return have === val || (val === null && have == null)
    return true
  })

const stub = makeSupabaseStub({
  games: (ctx: ResolverContext) => {
    if (ctx.op === 'update') {
      const wants = ctx.filters['sessions_played']
      const payload = ctx.payload as Record<string, unknown>
      log.push(`games:update ${JSON.stringify(Object.keys(payload).sort())}@${String(wants)}`)
      if (
        typeof payload.sessions_played === 'number' &&
        typeof wants === 'number' &&
        payload.sessions_played < wants &&
        failRestore > 0
      ) {
        failRestore -= 1
        return { data: null, error: { message: 'blip' } }
      }
      if (!matches(ctx.filterCalls)) return { data: null, error: null }
      Object.assign(stored, payload)
      return { data: { ...game, ...stored }, error: null }
    }
    if (ctx.selects.some((c) => c?.includes('finish_bookkeeping'))) {
      if (failDiagnostic && log.length > 0) return { data: null, error: { message: 'boom' } }
      return {
        data: { finish_bookkeeping: stored.finish_bookkeeping, play_again_claimed_at: stored.play_again_claimed_at },
        error: null,
      }
    }
    // the read a request made EARLIER (its snapshot of the game), not the current row
    return { data: game, error: null }
  },
  votes: (ctx) => (log.push(`votes:${ctx.op}`), { data: null, error: null }),
  rounds: (ctx) =>
    ctx.op === 'delete' ? (log.push('rounds:delete'), { data: null, error: null }) : { data: [], error: null },
})
let resetStatus: string | null = null
const resetArgs: Record<string, unknown>[] = []
const wipeArgs: Record<string, unknown>[] = []
let wipeFails = false
/** the read that tells a lost claim apart (it runs after the claim update) fails */
let failDiagnostic = false
const supabase = {
  ...stub,
  rpc: async (name: string, args: Record<string, unknown>) => {
    if (name === 'play_again_clear_round') {
      wipeArgs.push(args)
      log.push('rpc:play_again_clear_round')
      if (beforeWipe) await beforeWipe()
      if (wipeFails) return { data: null, error: { message: 'boom' } }
      // the database function: ONE transaction under the games lock, bound to the claim (counter, status AND marker)
      if (
        stored.sessions_played !== args.p_sessions_played ||
        stored.status !== args.p_status ||
        stored.play_again_claimed_at !== args.p_claim_token
      )
        return { data: { status: 'changed' }, error: null }
      if (stored.finish_bookkeeping) return { data: { status: 'bookkeeping_pending' }, error: null }
      votes = []
      return { data: { status: 'cleared' }, error: null }
    }
    resetArgs.push(args)
    log.push('rpc:reset_lobby_spectators')
    beforeReset?.()
    if (resetStatus) return { data: { status: resetStatus }, error: null }
    const conflict =
      stored.sessions_played !== args.p_claimed_sessions_played || stored.status !== args.p_claimed_status
    return { data: { status: conflict ? 'conflict' : 'reset' }, error: null }
  },
}
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))
vi.mock('@/lib/push', () => ({ notifyGameEvent: async () => {} }))

type Post = typeof import('./route').POST
let POST: Post
beforeAll(async () => {
  POST = (await import('./route')).POST
}, 60_000)

beforeEach(() => {
  game = gameRow({ status: 'finished', game_type: 'uno', sessions_played: 1 })
  stored = {
    sessions_played: 1,
    finish_bookkeeping: null,
    status: 'finished',
    session_started_at: null,
    play_again_claimed_at: null,
  }
  votes = ['round-1']
  beforeWipe = null
  beforeReset = null
  wipeFails = false
  failDiagnostic = false
  wipeArgs.length = 0
  log.length = 0
  failRestore = 0
  resetStatus = null
  resetArgs.length = 0
  clearUnoSessionData.mockReset().mockResolvedValue({ error: null })
})

const post = () => POST(jsonRequest(`/api/games/${GAME_CODE}/play-again`, { hostToken: HOST_TOKEN }), codeParams())

describe('POST /api/games/[code]/play-again — claiming the round before destroying anything', () => {
  it('claims sessions_played FIRST, then clears, then resets on the claimed value', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    const claimAt = log.findIndex((l) => l.startsWith('games:update ["play_again_claimed_at","sessions_played"]@1'))
    const deleteAt = log.findIndex((l) => l === 'rpc:play_again_clear_round')
    const resetAt = log.findIndex((l) => l.includes('"status"') && l.endsWith('@2'))
    expect(claimAt).toBeGreaterThanOrEqual(0)
    expect(deleteAt).toBeGreaterThan(claimAt)
    expect(resetAt).toBeGreaterThan(deleteAt)
    expect(clearUnoSessionData).toHaveBeenCalledTimes(1)
  })

  it('a duplicate whose round has moved on is a 409 and runs NO destructive write, UNO clear included', async () => {
    stored.sessions_played = 2
    const res = await post()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'The game changed — please try again.' })
    expect(log.filter((l) => !l.startsWith('games:update'))).toEqual([])
    expect(clearUnoSessionData).not.toHaveBeenCalled()
  })

  it('a request that fails after the claim puts the round identity back', async () => {
    wipeFails = true
    const res = await post()
    expect(res.status).toBe(500)
    expect(stored.sessions_played).toBe(1)
    expect(log).toContain('games:update ["play_again_claimed_at","sessions_played"]@2')
  })

  it('binds the spectator reset to the claimed round (counter and status) for UNO / Scrabble', async () => {
    expect((await post()).status).toBe(200)
    expect(resetArgs[0]).toMatchObject({ p_claimed_sessions_played: 2, p_claimed_status: 'finished' })
  })

  it('hands the clearer the exact round it claimed; a clearer that finds the round moved on is a 409 and the claim is put back', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(clearUnoSessionData).toHaveBeenCalledWith(expect.anything(), GAME_CODE.toUpperCase(), {
      sessionsPlayed: 2,
      status: 'finished',
    })
    clearUnoSessionData.mockResolvedValue({ error: null, conflict: true })
    stored.sessions_played = 1
    const overtaken = await post()
    expect(overtaken.status).toBe(409)
    expect(stored.sessions_played).toBe(1)
  })

  it('the claim is restored only while the status the claim read is unchanged (a start that activated the game keeps its counter)', async () => {
    clearUnoSessionData.mockImplementation(async () => {
      stored.status = 'active' // a start won the race after the claim
      return { error: 'boom' }
    })
    const res = await post()
    expect(res.status).toBe(500)
    expect(stored.sessions_played).toBe(2)
  })

  it('a failing counter restoration is retried with the same guards and never hides the original error', async () => {
    wipeFails = true
    failRestore = 1 // the first restoration attempt fails, the retry lands
    const res = await post()
    expect(res.status).toBe(500)
    expect(stored.sessions_played).toBe(1)
    expect(log.filter((l) => l === 'games:update ["play_again_claimed_at","sessions_played"]@2')).toHaveLength(2)
    // a persistent failure is logged, the request still answers its own error
    failRestore = 99
    stored.sessions_played = 1
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await post()).status).toBe(500)
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('could not restore sessions_played'), expect.anything())
    logged.mockRestore()
    failRestore = 0
  })

  it('a start that activated the game after this request read it (the counter did not move) loses the claim: nothing is cleared', async () => {
    // the request read `waiting`; start_uno_game then activated the round WITHOUT touching sessions_played
    game = gameRow({ status: 'waiting', game_type: 'uno', sessions_played: 1, session_started_at: null })
    stored.status = 'active'
    stored.session_started_at = '2026-01-01T00:00:00.000Z'
    const res = await post()
    expect(res.status).toBe(409)
    expect(log.filter((l) => !l.startsWith('games:update'))).toEqual([])
    expect(clearUnoSessionData).not.toHaveBeenCalled()
  })

  it('a UNO lobby (waiting) has no round data to clear: the per-game clearer does not run, the reset still happens', async () => {
    game = gameRow({ status: 'waiting', game_type: 'uno', sessions_played: 1, session_started_at: null })
    stored.status = 'waiting'
    const res = await post()
    expect(res.status).toBe(200)
    expect(clearUnoSessionData).not.toHaveBeenCalled()
  })

  it('a start that wins the race against the spectator reset (conflict from the atomic reset) is a 409', async () => {
    resetStatus = 'conflict'
    const res = await post()
    expect(res.status).toBe(409)
    // the claim is put back; the round was not reset
    expect(stored.sessions_played).toBe(1)
  })

  it('a request that reads a game another Play Again has claimed (still finished) does not stack a second claim: 409, nothing written', async () => {
    // A claimed 1 -> 2 and is still cleaning up: the row holds A's fresh marker. B read AFTER that claim.
    stored.sessions_played = 2
    stored.play_again_claimed_at = new Date().toISOString()
    game = gameRow({
      status: 'finished',
      game_type: 'uno',
      sessions_played: 2,
      play_again_claimed_at: stored.play_again_claimed_at,
    })
    const res = await post()
    expect(res.status).toBe(409)
    expect(log).toEqual([])
    expect(stored.sessions_played).toBe(2)
    expect(votes).toEqual(['round-1'])
  })

  it('the claim itself names an absent marker: a marker that landed after B read the game still refuses B', async () => {
    // B's snapshot shows no marker (read before A's claim) but A claimed meanwhile: the guarded update matches nothing
    stored.play_again_claimed_at = new Date().toISOString()
    const res = await post()
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: expect.stringContaining('already in progress') })
    expect(log.filter((l) => !l.startsWith('games:update'))).toEqual([])
    expect(votes).toEqual(['round-1'])
  })

  it('a successful reset RELEASES the claim marker', async () => {
    expect((await post()).status).toBe(200)
    expect(stored.play_again_claimed_at).toBeNull()
    expect(stored.sessions_played).toBe(2)
  })

  it('the Secret Message path (it ends without the final reset) releases the claim marker itself', async () => {
    reopenSecretMessageBoard.mockReset().mockResolvedValue({ error: null })
    game = gameRow({ status: 'finished', game_type: 'secret_message', sessions_played: 1 })
    expect((await post()).status).toBe(200)
    expect(stored.play_again_claimed_at).toBeNull()
  })

  it('a failed request releases the marker together with the counter', async () => {
    wipeFails = true
    expect((await post()).status).toBe(500)
    expect(stored.play_again_claimed_at).toBeNull()
    expect(stored.sessions_played).toBe(1)
  })

  it('an ABANDONED claim (older than the lease) is taken over; a stale snapshot of it is not honoured as a live owner', async () => {
    const dead = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    stored.sessions_played = 2
    stored.play_again_claimed_at = dead
    game = gameRow({ status: 'finished', game_type: 'uno', sessions_played: 2, play_again_claimed_at: dead })
    expect((await post()).status).toBe(200)
    expect(stored.sessions_played).toBe(3)
    expect(stored.play_again_claimed_at).toBeNull()
  })

  it('a failed diagnostic read after a lost claim is a 500, not a guessed 409', async () => {
    stored.sessions_played = 2 // the claim loses
    failDiagnostic = true
    expect((await post()).status).toBe(500)
    failDiagnostic = false
    expect((await post()).status).toBe(409)
  })
})

/**
 * THE STALE-REQUEST CLASS. A Play Again that was claimed, stalls past its lease, and wakes up after another Play Again took the
 * game over, reset it and a new round started must not delete a single row of that new round: every destructive step is the
 * database function bound (under the games lock) to the claim the request holds.
 */
describe('POST /api/games/[code]/play-again — a delayed request cannot destroy a later round', () => {
  it('stale A (claimed 1->2) is overtaken by B (2->3, reset) and a NEW round started: A deletes NOTHING of the new round', async () => {
    const realNow = Date.now
    beforeWipe = async () => {
      // --- while A is between its claim and its wipe: its lease runs out, B takes over and finishes, a new round starts ---
      beforeWipe = null
      const later = realNow() + 10 * 60 * 1000
      vi.spyOn(Date, 'now').mockReturnValue(later)
      const bGame = { ...game, sessions_played: 2, play_again_claimed_at: stored.play_again_claimed_at }
      game = gameRow(bGame)
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(later)
      const b = await post()
      expect(b.status).toBe(200)
      expect(stored.sessions_played).toBe(3)
      // the next round starts from the lobby B reopened and writes its rows
      stored.status = 'active'
      votes = ['new-round-vote']
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
    const a = await post()
    expect(a.status).toBe(409)
    expect(votes).toEqual(['new-round-vote'])
    expect(stored.status).toBe('active')
    expect(stored.sessions_played).toBe(3)
    // A's wipe named ITS claim (round 2) and was refused on the locked row
    expect(wipeArgs[0]).toMatchObject({ p_sessions_played: 2, p_status: 'finished' })
  })

  it('stale A whose claim was released and re-taken at the SAME counter (B failed and reverted) still writes nothing: the marker is its identity', async () => {
    beforeWipe = async () => {
      beforeWipe = null
      // another request claimed the same counter value after A's marker was cleared: a different marker
      stored.play_again_claimed_at = new Date(Date.now() + 1000).toISOString()
      votes = ['new-round-vote']
    }
    const a = await post()
    expect(a.status).toBe(409)
    expect(votes).toEqual(['new-round-vote'])
  })

  it('a wipe refused for owed bookkeeping is the retryable bookkeeping 409 and the claim is put back', async () => {
    beforeWipe = async () => {
      beforeWipe = null
      stored.finish_bookkeeping = { finished_at: 'x' }
    }
    const res = await post()
    expect(res.status).toBe(409)
    expect(votes).toEqual(['round-1'])
    expect(stored.play_again_claimed_at).toBeNull()
  })

  it('a database failure of the wipe is a 500 (not a retry prompt)', async () => {
    wipeFails = true
    expect((await post()).status).toBe(500)
  })

  it('the final reset applies only while the request still holds ITS claim: a takeover after the wipe is a 409 and its round is untouched', async () => {
    beforeReset = () => {
      // another request took the (expired) claim over after A's wipe: its own counter and marker
      stored.sessions_played = 3
      stored.play_again_claimed_at = new Date(Date.now() + 5000).toISOString()
      beforeReset = null
    }
    const res = await post()
    expect(res.status).toBe(409)
    expect(stored.status).toBe('finished')
    expect(stored.sessions_played).toBe(3)
  })

  it('a takeover that left the same counter (only the marker moved) still refuses the final reset', async () => {
    beforeReset = () => {
      stored.play_again_claimed_at = new Date(Date.now() + 5000).toISOString()
      beforeReset = null
    }
    const res = await post()
    expect(res.status).toBe(409)
    expect(stored.status).toBe('finished')
  })

  it("a failing request never puts back a counter or releases a marker that is no longer its own (a takeover's claim stands)", async () => {
    beforeWipe = async () => {
      beforeWipe = null
      stored.play_again_claimed_at = new Date(Date.now() + 5000).toISOString() // B's claim, same counter
    }
    const marker = () => stored.play_again_claimed_at
    expect((await post()).status).toBe(409)
    expect(stored.sessions_played).toBe(2)
    expect(marker()).not.toBeNull()
  })
})
