import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('server-only', () => ({}))
const recover = vi.hoisted(() => vi.fn())
vi.mock('@/lib/game-finish', () => ({ recoverFinishBookkeeping: recover }))

import { DB_UPDATING_MESSAGE, INTERNAL_ERROR_MESSAGE } from '@/lib/api-errors'
import { callFinishRpc, roundPayload, FINISH_BOOKKEEPING_WAIT_MS } from './finish-session'

const call = (
  rpcResult: { data?: unknown; error?: unknown },
  gameRow?: { data?: unknown; error?: unknown } | Promise<{ data?: unknown; error?: unknown }>
) =>
  callFinishRpc(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    {
      rpc: async () => rpcResult,
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => (await gameRow) ?? { data: null, error: null } }) }),
      }),
    } as any,
    'finish_uno_session',
    {},
    'uno',
    'G'
  )

describe('callFinishRpc', () => {
  // console.error spies must not leak into later tests (their real diagnostics would be swallowed)
  afterEach(() => {
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    recover.mockReset()
    recover.mockResolvedValue({ state: 'none' })
  })

  it('finished: won, and the bookkeeping owed by that flip runs', async () => {
    expect(await call({ data: { status: 'finished', games_flipped: true } })).toEqual({ won: true })
    expect(recover).toHaveBeenCalledTimes(1)
  })

  it('a stalled bookkeeping claim does not hold the committed finish: answers won after the deadline, marker left to the sweep', async () => {
    vi.useFakeTimers()
    try {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      recover.mockReturnValue(new Promise(() => {})) // never settles
      const p = call({ data: { status: 'finished', games_flipped: true } })
      await vi.advanceTimersByTimeAsync(FINISH_BOOKKEEPING_WAIT_MS + 1)
      expect(await p).toEqual({ won: true })
      // a response timeout is logged as such, not as a lease / step retry
      const lines = err.mock.calls.map((c) => c.join(' '))
      expect(lines.some((l) => l.includes('request stopped waiting'))).toBe(true)
      expect(lines.some((l) => l.includes('lease renewal failed'))).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a rejecting bookkeeping attempt is logged, never thrown into the committed finish', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    recover.mockRejectedValue(new Error('boom'))
    expect(await call({ data: { status: 'finished', games_flipped: true } })).toEqual({ won: true })
    expect(logged).toHaveBeenCalledWith('[uno]', expect.stringContaining('finish bookkeeping for game G failed: boom'))
  })

  it('finished without a flip (game already ended otherwise): no bookkeeping run', async () => {
    expect(await call({ data: { status: 'finished', games_flipped: false } })).toEqual({ won: true })
    expect(recover).not.toHaveBeenCalled()
  })

  it('already_finished: not won, flagged already, bookkeeping only when this call completed the flip', async () => {
    expect(await call({ data: { status: 'already_finished', games_flipped: true } })).toEqual({
      won: false,
      already: true,
    })
    expect(recover).toHaveBeenCalledTimes(1)
    recover.mockClear()
    expect(await call({ data: { status: 'already_finished', games_flipped: false } })).toEqual({
      won: false,
      already: true,
    })
    expect(recover).not.toHaveBeenCalled()
  })

  it('lost: not won, no bookkeeping, no error', async () => {
    expect(await call({ data: { status: 'lost', games_flipped: false } })).toEqual({ won: false })
    expect(recover).not.toHaveBeenCalled()
  })

  it('lost with reason round is a round mismatch (never the ordinary CAS loss), no bookkeeping', async () => {
    expect(await call({ data: { status: 'lost', reason: 'round', games_flipped: false } })).toEqual({
      won: false,
      roundMismatch: true,
    })
    expect(recover).not.toHaveBeenCalled()
  })

  it('a session that is gone (the round was reset) is a lost claim, not a server error', async () => {
    expect(await call({ data: { status: 'invalid', reason: 'session_missing' } })).toEqual({ won: false })
  })

  it('a reopened lobby (Play Again left the session in place) is a lost claim too', async () => {
    expect(await call({ data: { status: 'invalid', reason: 'game_waiting' } })).toEqual({ won: false })
    expect(recover).not.toHaveBeenCalled()
  })

  it('every other rejection (malformed payload) and every rpc error is the generic internal error', async () => {
    const internal = { won: false, error: INTERNAL_ERROR_MESSAGE }
    expect(await call({ data: { status: 'invalid', reason: 'x' } })).toEqual(internal)
    expect(await call({ error: { message: 'boom' } })).toEqual(internal)
    expect(await call({ data: null })).toEqual(internal)
    expect(recover).not.toHaveBeenCalled()
  })

  it('a finish function that is not installed yet (PGRST202 / 42883) is the retryable DB_UPDATING error, not the internal one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const updating = { won: false, error: DB_UPDATING_MESSAGE }
    expect(await call({ error: { code: 'PGRST202', message: 'Could not find the function' } })).toEqual(updating)
    expect(
      await call({ error: { code: '42883', message: 'function public.finish_uno_session(uuid, text) does not exist' } })
    ).toEqual(updating)
    // a deployed finish function whose BODY calls a helper that does not resolve is a real failure, not an old database
    expect(
      await call({ error: { code: '42883', message: 'function public.some_helper(uuid) does not exist' } })
    ).toEqual({
      won: false,
      error: INTERNAL_ERROR_MESSAGE,
    })
    expect(recover).not.toHaveBeenCalled()
  })

  describe('the delayed bookkeeping belongs to the finish this call committed', () => {
    const finished = {
      data: { status: 'finished', games_flipped: true, finished_at: '2026-12-04T10:00:00.123456+00:00' },
    }
    const game = (over: Record<string, unknown>) => ({
      data: { status: 'finished', finished_at: '2026-12-04T10:00:00.123456+00:00', ...over },
    })

    it('runs while the game is still that finished round (the instant may be spelled differently)', async () => {
      expect(await call(finished, game({ finished_at: '2026-12-04T10:00:00.123456Z' }))).toEqual({ won: true })
      expect(recover).toHaveBeenCalledTimes(1)
    })

    it('is skipped when a rematch reopened the game or finished another round since', async () => {
      expect(await call(finished, game({ status: 'waiting', finished_at: null }))).toEqual({ won: true })
      expect(await call(finished, game({ status: 'active' }))).toEqual({ won: true })
      expect(await call(finished, game({ finished_at: '2026-12-04T10:05:00.000000+00:00' }))).toEqual({ won: true })
      expect(await call(finished, game({ finished_at: '2026-12-04T10:00:00.123457+00:00' }))).toEqual({ won: true })
      expect(recover).not.toHaveBeenCalled()
    })

    it('a failed or empty re-read cannot confirm the round: no inline bookkeeping (marker left to the sweep), finish still won, deferral logged', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      const deferral = ['[uno]', expect.stringContaining('game G deferred (the finished round could not be confirmed)')]
      // each reread failure must log its own deferral: one call's log must not satisfy the other's assertion
      expect(await call(finished, { error: { message: 'x' } })).toEqual({ won: true })
      expect(logged).toHaveBeenCalledTimes(1)
      expect(logged).toHaveBeenLastCalledWith(...deferral)
      expect(await call(finished, { data: null })).toEqual({ won: true })
      expect(logged).toHaveBeenCalledTimes(2)
      expect(logged).toHaveBeenLastCalledWith(...deferral)
      expect(recover).not.toHaveBeenCalled()
    })

    it('no finish instant to compare keeps the run', async () => {
      await call({ data: { status: 'finished', games_flipped: true } }, game({ status: 'waiting' }))
      expect(recover).toHaveBeenCalledTimes(1)
    })

    it('a stalled re-read shares the eight-second budget: the finish answers, no bookkeeping starts', async () => {
      vi.useFakeTimers()
      try {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const p = call(finished, new Promise(() => {}))
        await vi.advanceTimersByTimeAsync(FINISH_BOOKKEEPING_WAIT_MS + 1)
        expect(await p).toEqual({ won: true })
        expect(recover).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('a slow re-read leaves only the remaining budget to the bookkeeping (one deadline, not two)', async () => {
      vi.useFakeTimers()
      try {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        recover.mockReturnValue(new Promise(() => {}))
        let release!: (v: unknown) => void
        const slow = new Promise((r) => (release = r))
        const p = call(finished, slow as Promise<{ data?: unknown }>)
        await vi.advanceTimersByTimeAsync(FINISH_BOOKKEEPING_WAIT_MS - 1000)
        release(game({}))
        await vi.advanceTimersByTimeAsync(1001)
        expect(await p).toEqual({ won: true })
        expect(recover).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('a bookkeeping failure does not turn a landed finish into a failure', async () => {
    recover.mockResolvedValue({ state: 'error', error: 'x' })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await call({ data: { status: 'finished', games_flipped: true } })).toEqual({ won: true })
    // the failed attempt is logged with the game it belongs to (the marker is retried by the sweep, so this is the only trace)
    expect(logged).toHaveBeenCalledWith('[uno]', expect.stringContaining('finish bookkeeping for game G failed: x'))
    logged.mockRestore()
  })

  it('a deferral (retry, no error) is logged with the game, and the finish stays a success', async () => {
    recover.mockResolvedValue({ state: 'retry' })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await call({ data: { status: 'finished', games_flipped: true } })).toEqual({ won: true })
    expect(logged).toHaveBeenCalledWith('[uno]', expect.stringContaining('finish bookkeeping for game G deferred'))
  })

  it('does not leak a console.error spy out of the missing-RPC test', () => {
    expect(vi.isMockFunction(console.error)).toBe(false)
  })
})

describe('roundPayload', () => {
  it('sends only the keys the caller knows, and an explicit null as null', () => {
    expect(roundPayload(undefined)).toBeNull()
    expect(roundPayload({})).toEqual({})
    expect(roundPayload({ sessionsPlayed: 3 })).toEqual({ sessions_played: 3 })
    expect(roundPayload({ sessionStartedAt: null, sessionsPlayed: undefined, gameDurationSeconds: 120 })).toEqual({
      session_started_at: null,
      game_duration_seconds: 120,
    })
  })
})
