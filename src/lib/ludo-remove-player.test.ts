import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { removeLudoPlayer } from './ludo'

/** A minimal chainable client: reads answer from `tables`, `ludo_sessions` updates are recorded, the seat delete is an rpc. */
function client(gameStatus: string) {
  const sessionUpdates: Record<string, unknown>[] = []
  const rpc = vi.fn(async () => ({ data: { status: 'deleted' }, error: null }))
  const session = {
    game_id: 'G',
    turn_order: ['A', 'B', 'C'],
    current_turn_index: 0,
    phase: 'roll',
  }
  const rows: Record<string, unknown> = {
    ludo_sessions: session,
    games: { timer_seconds: 30, status: gameStatus },
    players: [
      { id: 'A', name: 'A' },
      { id: 'B', name: 'B' },
      { id: 'C', name: 'C' },
    ],
  }
  const from = (table: string) => {
    const q: Record<string, unknown> = {}
    q.select = () => q
    q.eq = () => q
    q.delete = () => q
    q.update = (u: Record<string, unknown>) => {
      if (table === 'ludo_sessions') sessionUpdates.push(u)
      return q
    }
    q.maybeSingle = async () => ({ data: rows[table], error: null })
    q.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows[table], error: null })
    return q
  }
  return { supabase: { from, rpc } as unknown as SupabaseClient, sessionUpdates, rpc }
}

describe('removeLudoPlayer: a leave never rewrites the session of a game that finished', () => {
  it('leaves the session and the seat alone when the game is already finished', async () => {
    const { supabase, sessionUpdates, rpc } = client('finished')
    expect(await removeLudoPlayer(supabase, 'G', 'B', 'B')).toEqual({ error: null, gameFinished: true })
    expect(sessionUpdates).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
  })

  it('rewrites the session and deletes the seat while the game is open', async () => {
    const { supabase, sessionUpdates, rpc } = client('active')
    expect(await removeLudoPlayer(supabase, 'G', 'B', 'B')).toEqual({ error: null })
    expect(sessionUpdates).toHaveLength(1)
    expect(sessionUpdates[0]).toMatchObject({ turn_order: ['A', 'C'], phase: 'roll' })
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})
