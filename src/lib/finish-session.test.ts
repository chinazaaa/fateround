import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
const recover = vi.hoisted(() => vi.fn())
vi.mock('@/lib/game-finish', () => ({ recoverFinishBookkeeping: recover }))

import { INTERNAL_ERROR_MESSAGE } from '@/lib/api-errors'
import { callFinishRpc, callStartRpc } from './finish-session'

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

  it('a finish of a waiting game is an error that is flagged waiting (a leave turns it into a lobby removal)', async () => {
    expect(await call({ data: { status: 'invalid', reason: 'game_waiting' } })).toEqual({
      won: false,
      error: INTERNAL_ERROR_MESSAGE,
      waiting: true,
    })
  })

  it('retained: a leave that lost to Admin End keeps the seat, no bookkeeping', async () => {
    expect(await call({ data: { status: 'retained', games_flipped: false } })).toEqual({ won: false, retained: true })
    expect(recover).not.toHaveBeenCalled()
  })

  it('invalid and rpc errors are internal errors', async () => {
    expect(await call({ data: { status: 'invalid', reason: 'x' } })).toEqual({
      won: false,
      error: INTERNAL_ERROR_MESSAGE,
    })
    expect(await call({ error: { message: 'boom' } })).toEqual({ won: false, error: INTERNAL_ERROR_MESSAGE })
    expect(await call({ data: null })).toEqual({ won: false, error: INTERNAL_ERROR_MESSAGE })
    expect(recover).not.toHaveBeenCalled()
  })

  it('a bookkeeping failure does not turn a landed finish into a failure', async () => {
    recover.mockResolvedValue({ state: 'error', error: 'x' })
    expect(await call({ data: { status: 'finished', games_flipped: true } })).toEqual({ won: true })
  })
})

describe('callStartRpc', () => {
  const mk = (answers: unknown[]) => {
    const calls: string[] = []
    const supabase = {
      rpc: async (name: string) => {
        calls.push(name)
        return { data: answers.shift(), error: null }
      },
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { supabase: supabase as any, calls }
  }
  beforeEach(() => {
    recover.mockReset()
    recover.mockResolvedValue({ state: 'none' })
  })

  it('a start that is accepted is one call and runs no bookkeeping', async () => {
    const { supabase, calls } = mk([{ status: 'started' }])
    expect((await callStartRpc(supabase, 'start_uno_game', {}, 'G')).data).toEqual({ status: 'started' })
    expect(calls).toEqual(['start_uno_game'])
    expect(recover).not.toHaveBeenCalled()
  })

  it('owed bookkeeping is run once and the start attempted again', async () => {
    const { supabase, calls } = mk([{ status: 'bookkeeping_pending' }, { status: 'started' }])
    expect((await callStartRpc(supabase, 'start_scrabble_game', {}, 'G')).data).toEqual({ status: 'started' })
    expect(calls).toEqual(['start_scrabble_game', 'start_scrabble_game'])
    expect(recover).toHaveBeenCalledTimes(1)
  })

  it('a recovery that fails with a database error is returned, and the start is NOT retried', async () => {
    const { supabase, calls } = mk([{ status: 'bookkeeping_pending' }, { status: 'started' }])
    recover.mockResolvedValue({ state: 'error', error: 'x' })
    const res = await callStartRpc(supabase, 'start_uno_game', {}, 'G')
    expect(res.error).toEqual({ message: 'x' })
    expect(calls).toEqual(['start_uno_game'])
  })

  it('bookkeeping that is still owed after the one retry is reported as pending (no third call)', async () => {
    const { supabase, calls } = mk([{ status: 'bookkeeping_pending' }, { status: 'bookkeeping_pending' }])
    expect((await callStartRpc(supabase, 'start_uno_game', {}, 'G')).data).toEqual({ status: 'bookkeeping_pending' })
    expect(calls).toHaveLength(2)
  })
})
