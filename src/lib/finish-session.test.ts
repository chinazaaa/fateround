import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('server-only', () => ({}))
const recover = vi.hoisted(() => ({ run: async (): Promise<{ state: string; error?: string }> => ({ state: 'done' }) }))
vi.mock('@/lib/game-finish', () => ({ recoverFinishBookkeeping: () => recover.run() }))

import { callFinishRpc, FINISH_RECOVERY_WAIT_MS } from './finish-session'

const supabase = (outcome: unknown) => ({ rpc: async () => ({ data: outcome, error: null }) }) as never
const finished = { status: 'finished', games_flipped: true }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('callFinishRpc bookkeeping wait', () => {
  it('answers won once the bookkeeping is done', async () => {
    recover.run = async () => ({ state: 'done' })
    expect(await callFinishRpc(supabase(finished), 'finish_scrabble_session', {}, 'scrabble', 'G')).toEqual({
      won: true,
    })
  })

  it('a stalled bookkeeping claim does not hold a committed finish: won after the bound, the stall is logged', async () => {
    vi.useFakeTimers()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    recover.run = () => new Promise(() => {}) // never settles
    const pending = callFinishRpc(supabase(finished), 'finish_scrabble_session', {}, 'scrabble', 'G')
    await vi.advanceTimersByTimeAsync(FINISH_RECOVERY_WAIT_MS + 1)
    expect(await pending).toEqual({ won: true })
    expect(log.mock.calls.flat().join(' ')).toContain('still running')
  })

  it('a bookkeeping call that throws is a logged failure, never a failed finish', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    recover.run = async () => {
      throw new Error('boom')
    }
    expect(await callFinishRpc(supabase(finished), 'finish_scrabble_session', {}, 'scrabble', 'G')).toEqual({
      won: true,
    })
    expect(log.mock.calls.flat().join(' ')).toContain('boom')
  })
})
