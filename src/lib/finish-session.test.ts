import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
const recover = vi.hoisted(() => vi.fn())
vi.mock('@/lib/game-finish', () => ({ recoverFinishBookkeeping: recover }))

import { INTERNAL_ERROR_MESSAGE } from '@/lib/api-errors'
import { callFinishRpc, roundPayload } from './finish-session'

const call = (rpcResult: { data?: unknown; error?: unknown }) =>
  callFinishRpc(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { rpc: async () => rpcResult } as any,
    'finish_uno_session',
    {},
    'uno',
    'G'
  )

describe('callFinishRpc', () => {
  beforeEach(() => {
    recover.mockReset()
    recover.mockResolvedValue({ state: 'none' })
  })

  it('finished: won, and the bookkeeping owed by that flip runs', async () => {
    expect(await call({ data: { status: 'finished', games_flipped: true } })).toEqual({ won: true })
    expect(recover).toHaveBeenCalledTimes(1)
    // UNO never gives up its bookkeeping, on the finishing request too (the default cap could drop the marker)
    expect(recover).toHaveBeenCalledWith(expect.anything(), 'G', { keepOwed: true })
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

  it('a bookkeeping failure does not turn a landed finish into a failure', async () => {
    recover.mockResolvedValue({ state: 'error', error: 'x' })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await call({ data: { status: 'finished', games_flipped: true } })).toEqual({ won: true })
    // the failed attempt is logged with the game it belongs to (the marker is retried by the sweep, so this is the only trace)
    expect(logged).toHaveBeenCalledWith('[uno]', expect.stringContaining('finish bookkeeping for game G failed: x'))
    logged.mockRestore()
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
