import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('server-only', () => ({}))
const state = vi.hoisted(() => ({
  finished: false,
  finishError: false,
  finishErrorText: 'x',
  roundMismatch: false,
  afterStatus: 'active' as string,
  afterRound: 3 as number,
  afterStartedAt: 'x' as string,
  rereadError: false,
  reads: 0,
  finishArgs: [] as unknown[],
}))
vi.mock('@/lib/uno', () => ({
  finishExpiredUnoGame: async (_supabase: unknown, game: unknown) => {
    state.finishArgs.push(game)
    return state.finishError
      ? { won: false, error: state.finishErrorText }
      : state.roundMismatch
        ? { won: false, roundMismatch: true }
        : { won: state.finished }
  },
  unoGameSessionExpired: () => true,
}))
vi.mock('@/lib/supabase-admin', () => {
  return {
    getSupabaseAdmin: () => ({
      from: () => ({
        select: (columns: string) => ({
          eq: (column: string, value: string) => ({
            maybeSingle: async () => {
              state.reads += 1
              // Both reads must look the room up by its normalized id; a raw or wrong id finds no row, as in the database.
              if (column !== 'id' || value !== 'ABCD') return { data: null }
              // The stub answers only the columns the route asked for, so a read that drops one (e.g. the round identity)
              // sees it missing, exactly as the database would.
              const pick = (row: Record<string, unknown>) => {
                const wanted = columns.split(',').map((c) => c.trim())
                return Object.fromEntries(Object.entries(row).filter(([key]) => wanted.includes(key)))
              }
              // First read: the active, expired game; later reads: its status after the failed finish.
              return state.reads % 2 === 1
                ? {
                    data: pick({
                      id: 'ABCD',
                      status: 'active',
                      game_type: 'uno',
                      session_started_at: 'x',
                      game_duration_seconds: 1,
                      sessions_played: 3,
                      uno_mode: 'no_mercy',
                      uno_team_mode: true,
                    }),
                  }
                : state.rereadError
                  ? { data: null, error: { message: 'boom' } }
                  : {
                      data: pick({
                        status: state.afterStatus,
                        sessions_played: state.afterRound,
                        session_started_at: state.afterStartedAt,
                      }),
                    }
            },
          }),
        }),
      }),
    }),
  }
})

import { DB_UPDATING_MESSAGE } from '@/lib/api-errors'
import { POST } from './route'

const call = () =>
  POST(new NextRequest('https://x.test/api/games/ABCD/expire-uno', { method: 'POST' }), {
    params: Promise.resolve({ code: 'abcd' }),
  })

describe('POST /api/games/[code]/expire-uno', () => {
  beforeEach(() => {
    state.reads = 0
    state.finishArgs = []
    state.finishError = false
    state.finishErrorText = 'x'
    state.roundMismatch = false
    state.afterRound = 3
    state.afterStartedAt = 'x'
    state.rereadError = false
  })

  it('both reads select the round identity (round count and start time)', async () => {
    state.finished = false
    state.afterStatus = 'finished'
    state.afterRound = 4
    const res = await call()
    // a different finished round (round count differs) must not read as this round's finish
    expect(res.status).toBe(409)
  })

  it('hands the stored UNO mode and team flag to the expiry (a No Mercy team room is not ranked as Team-Up)', async () => {
    state.finished = true
    await call()
    expect(state.finishArgs[0]).toMatchObject({ uno_mode: 'no_mercy', uno_team_mode: true })
  })

  it('a landed finish answers success', async () => {
    state.finished = true
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ expired: true, finished: true })
  })

  it('a finish that lost to another finisher (game already finished) answers the same success', async () => {
    state.finished = false
    state.afterStatus = 'finished'
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ expired: true, finished: true })
  })

  it('a lost claim while the game is still running (a move won it) is a 409 conflict, not a 500', async () => {
    state.finished = false
    state.afterStatus = 'active'
    expect((await call()).status).toBe(409)
  })

  it('a round mismatch (a rematch started after the read) is a 409 before any status reread', async () => {
    state.roundMismatch = true
    state.afterStatus = 'finished'
    expect((await call()).status).toBe(409)
    expect(state.reads).toBe(1)
  })

  it('a failed status reread is a 500, not a conflict', async () => {
    state.finished = false
    state.rereadError = true
    expect((await call()).status).toBe(500)
  })

  it('a lost claim whose reread shows a DIFFERENT finished round is a 409, not a success', async () => {
    state.finished = false
    state.afterStatus = 'finished'
    state.afterRound = 4
    expect((await call()).status).toBe(409)
  })

  it('a lost claim whose reread shows a finished round with the same count but another start time is a 409', async () => {
    state.finished = false
    state.afterStatus = 'finished'
    state.afterRound = 3
    state.afterStartedAt = 'y'
    expect((await call()).status).toBe(409)
  })

  it('a database without finish_uno_session (migration not applied yet) is a retryable 503, not a 500', async () => {
    state.finishError = true
    state.finishErrorText = DB_UPDATING_MESSAGE
    const res = await call()
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: DB_UPDATING_MESSAGE })
  })

  it('a finish that errored is a 500 even if the game row already reads finished', async () => {
    state.finishError = true
    state.afterStatus = 'finished'
    expect((await call()).status).toBe(500)
  })
})
