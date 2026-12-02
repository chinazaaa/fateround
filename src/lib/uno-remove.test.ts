import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { removeUnoPlayer } from './uno'

// removeUnoPlayer (non-team path) drops a leaver from turn_order and ends the game once
// fewer than two players are still IN PLAY. Players who already went out (finish_order)
// or were knocked out (eliminated_player_ids) stay seated in turn_order — they're skipped
// on their turn — but are NOT still playing. These tests pin that such seats never count
// as active players, so a lone survivor is never left playing against themselves.

type Row = { data: unknown; error: unknown }

const SESSION_VERSION = '2026-01-01T00:00:00.000Z'

function makeMock(opts: { session: unknown; players: { id: string; name: string }[] }) {
  const sessionUpdates: Record<string, unknown>[] = []
  /** the leaver each leave function was asked to remove: the real functions remove (and register) exactly this seat */
  const leavers: { name: string; playerId: unknown }[] = []

  function chain(result: Row): Promise<Row> & Record<string, unknown> {
    const p = Promise.resolve(result) as Promise<Row> & Record<string, unknown>
    p.eq = () => chain(result)
    p.order = () => chain(result)
    p.select = () => chain(result)
    p.maybeSingle = () => Promise.resolve(result)
    return p
  }

  const supabase = {
    // A finishing leave is ONE finish_uno_session call: record its patch (the function forces phase = finished).
    rpc(
      name: string,
      args: {
        p_session_patch?: Record<string, unknown>
        p_expected_updated_at?: unknown
        p_remove_player_id?: unknown
        p_player_id?: unknown
      }
    ) {
      // both leave functions REQUIRE the session version the caller read: a call without it records nothing and is rejected
      if (args.p_expected_updated_at == null) return Promise.resolve({ data: { status: 'invalid' }, error: null })
      // a stale (non-null) token is a lost claim, not an invalid call: the app retries it
      if (args.p_expected_updated_at !== SESSION_VERSION)
        return Promise.resolve({ data: { status: 'lost' }, error: null })
      if (name === 'finish_uno_session') {
        leavers.push({ name, playerId: args.p_remove_player_id })
        sessionUpdates.push({ ...args.p_session_patch, phase: 'finished', turn_deadline_at: null })
        return Promise.resolve({ data: { status: 'finished', games_flipped: false }, error: null })
      }
      if (name === 'leave_uno_seat') {
        leavers.push({ name, playerId: args.p_player_id })
        // The non-finishing leave: claim + patch + the leaver's rows in one call.
        sessionUpdates.push(args.p_session_patch ?? {})
        return Promise.resolve({ data: { status: 'left' }, error: null })
      }
      return Promise.resolve({ data: null, error: null })
    },
    from(table: string) {
      return {
        select() {
          if (table === 'uno_sessions') return chain({ data: opts.session, error: null })
          // Non-team game: uno_team_mode false so the team-leave branch is skipped.
          if (table === 'games') return chain({ data: { timer_seconds: 0, uno_team_mode: false }, error: null })
          if (table === 'players') return chain({ data: opts.players, error: null })
          return chain({ data: null, error: null })
        },
        update(vals: Record<string, unknown>) {
          // A leave claims the session ONLY through leave_uno_seat / finish_uno_session: a direct session update is a failure.
          void vals
          if (table === 'uno_sessions') return chain({ data: null, error: { message: 'direct uno_sessions update' } })
          return chain({ data: null, error: null })
        },
        delete() {
          return chain({ data: null, error: null })
        },
      }
    },
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { supabase: supabase as any, sessionUpdates, leavers }
}

const players = [
  { id: 'W', name: 'Winner' },
  { id: 'X', name: 'Xena' },
  { id: 'Y', name: 'Yusuf' },
  { id: 'Z', name: 'Zola' },
]

function session(over: Record<string, unknown> = {}) {
  return {
    game_id: 'G1',
    phase: 'playing',
    turn_order: ['W', 'X', 'Y', 'Z'],
    current_turn_index: 1,
    finish_order: ['W'], // W already emptied their hand and won
    eliminated_player_ids: [],
    uno_pending_player: null,
    updated_at: SESSION_VERSION,
    ...over,
  }
}

describe('removeUnoPlayer — finished / eliminated seats do not count as active players', () => {
  it('ends the game when only a finished winner + one survivor remain', async () => {
    const m = makeMock({ session: session({ turn_order: ['W', 'X', 'Z'] }), players })
    const res = await removeUnoPlayer(m.supabase, 'G1', 'Z', 'Zola')

    expect(res.error).toBeNull()
    // a finishing leave names the leaver: without p_remove_player_id the real function would neither register nor remove the seat
    expect(m.leavers).toEqual([{ name: 'finish_uno_session', playerId: 'Z' }])
    const patch = m.sessionUpdates[0]
    expect(patch.phase).toBe('finished')
    expect(patch.winner_player_id).toBe('W')
    expect(patch.turn_deadline_at).toBeNull()
    expect(String(patch.status_message)).toContain('Winner wins')
  })

  it('treats an eliminated seat as out of play too', async () => {
    // W finished, Y eliminated (knocked out), X and Z active. Z leaves → only X remains active.
    const m = makeMock({
      session: session({ turn_order: ['W', 'X', 'Y', 'Z'], finish_order: ['W'], eliminated_player_ids: ['Y'] }),
      players,
    })
    const res = await removeUnoPlayer(m.supabase, 'G1', 'Z', 'Zola')

    expect(res.error).toBeNull()
    expect(m.leavers).toEqual([{ name: 'finish_uno_session', playerId: 'Z' }])
    const patch = m.sessionUpdates[0]
    expect(patch.phase).toBe('finished')
    expect(patch.winner_player_id).toBe('W')
  })

  it('keeps playing while two players still hold cards, ignoring the finished seat', async () => {
    const m = makeMock({ session: session(), players })
    const res = await removeUnoPlayer(m.supabase, 'G1', 'Z', 'Zola')

    expect(res.error).toBeNull()
    // a continuing leave names the leaver as p_player_id
    expect(m.leavers).toEqual([{ name: 'leave_uno_seat', playerId: 'Z' }])
    const patch = m.sessionUpdates[0]
    expect(patch.phase).toBeUndefined()
    expect(patch.turn_order).toEqual(['W', 'X', 'Y'])
  })

  it('lone survivor wins when nobody had finished yet', async () => {
    const m = makeMock({ session: session({ turn_order: ['X', 'Y'], finish_order: [] }), players })
    const res = await removeUnoPlayer(m.supabase, 'G1', 'Y', 'Yusuf')

    expect(res.error).toBeNull()
    expect(m.leavers).toEqual([{ name: 'finish_uno_session', playerId: 'Y' }])
    const patch = m.sessionUpdates[0]
    expect(patch.phase).toBe('finished')
    expect(patch.winner_player_id).toBe('X')
  })
})

describe('clearUnoSessionData — bound to the claimed Play Again round', () => {
  const stub = (data: unknown, error: { message: string } | null = null) => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    return {
      calls,
      supabase: {
        rpc: async (name: string, args: Record<string, unknown>) => (calls.push({ name, args }), { data, error }),
      } as unknown as SupabaseClient,
    }
  }
  it('deletes through the locked function with the claimed counter and status', async () => {
    const { clearUnoSessionData } = await import('./uno')
    const { supabase, calls } = stub({ status: 'cleared' })
    expect(await clearUnoSessionData(supabase, 'G', { sessionsPlayed: 3, status: 'finished' })).toEqual({ error: null })
    expect(calls).toEqual([
      { name: 'clear_uno_session', args: { p_game_id: 'G', p_sessions_played: 3, p_status: 'finished' } },
    ])
  })
  it('a round that moved on is a conflict; no claimed round writes nothing; a failure is an error', async () => {
    const { clearUnoSessionData } = await import('./uno')
    expect(
      await clearUnoSessionData(stub({ status: 'changed' }).supabase, 'G', { sessionsPlayed: 3, status: 'finished' })
    ).toEqual({
      error: null,
      conflict: true,
    })
    const none = stub({ status: 'cleared' })
    expect(await clearUnoSessionData(none.supabase, 'G')).toEqual({ error: null })
    expect(none.calls).toHaveLength(0)
    expect(
      (
        await clearUnoSessionData(stub(null, { message: 'boom' }).supabase, 'G', {
          sessionsPlayed: 3,
          status: 'finished',
        })
      ).error
    ).toBeTruthy()
  })
})
