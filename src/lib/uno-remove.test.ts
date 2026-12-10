import { describe, it, expect } from 'vitest'
import { removeUnoPlayer } from './uno'

// removeUnoPlayer (non-team path) drops a leaver from turn_order and ends the game once
// fewer than two players are still IN PLAY. Players who already went out (finish_order)
// or were knocked out (eliminated_player_ids) stay seated in turn_order — they're skipped
// on their turn — but are NOT still playing. These tests pin that such seats never count
// as active players, so a lone survivor is never left playing against themselves.

type Row = { data: unknown; error: unknown }

function makeMock(opts: { session: unknown; players: { id: string; name: string }[] }) {
  const sessionUpdates: Record<string, unknown>[] = []
  const gameUpdates: { vals: Record<string, unknown>; eqs: [string, unknown][] }[] = []
  // ordered log of the writes that matter for lock order: when the session update COMPLETES and when the players delete STARTS
  const events: string[] = []

  function chain(result: Row): Promise<Row> & Record<string, unknown> {
    const p = Promise.resolve(result) as Promise<Row> & Record<string, unknown>
    p.eq = () => chain(result)
    p.order = () => chain(result)
    p.select = () => chain(result)
    p.maybeSingle = () => Promise.resolve(result)
    return p
  }

  const supabase = {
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
          if (table === 'uno_sessions') {
            sessionUpdates.push(vals)
            // completes on a later tick, so a caller that does not await it lets a later write start first
            const slow = new Promise<Row>((resolve) =>
              setTimeout(() => {
                events.push('session-update-done')
                resolve({ data: [{ id: 'S' }], error: null })
              }, 5)
            ) as Promise<Row> & Record<string, unknown>
            slow.eq = () => slow
            slow.select = () => slow
            return slow
          }
          if (table === 'games') {
            const rec = { vals, eqs: [] as [string, unknown][] }
            gameUpdates.push(rec)
            const guarded = (): Promise<Row> & Record<string, unknown> => {
              const c = chain({ data: [{ id: 'G1' }], error: null })
              c.eq = (col: string, v: unknown) => {
                rec.eqs.push([col, v])
                return guarded()
              }
              return c
            }
            return guarded()
          }
          return chain({ data: null, error: null })
        },
        delete() {
          if (table === 'players') events.push('players-delete-start')
          return chain({ data: null, error: null })
        },
      }
    },
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { supabase: supabase as any, sessionUpdates, gameUpdates, events }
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
    ...over,
  }
}

describe('removeUnoPlayer — finished / eliminated seats do not count as active players', () => {
  it('ends the game when only a finished winner + one survivor remain', async () => {
    const m = makeMock({ session: session({ turn_order: ['W', 'X', 'Z'] }), players })
    const res = await removeUnoPlayer(m.supabase, 'G1', 'Z', 'Zola')

    expect(res.error).toBeNull()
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
    const patch = m.sessionUpdates[0]
    expect(patch.phase).toBe('finished')
    expect(patch.winner_player_id).toBe('W')
  })

  it('keeps playing while two players still hold cards, ignoring the finished seat', async () => {
    const m = makeMock({ session: session(), players })
    const res = await removeUnoPlayer(m.supabase, 'G1', 'Z', 'Zola')

    expect(res.error).toBeNull()
    const patch = m.sessionUpdates[0]
    expect(patch.phase).toBeUndefined()
    expect(patch.turn_order).toEqual(['W', 'X', 'Y'])
  })

  it('lone survivor wins when nobody had finished yet', async () => {
    const m = makeMock({ session: session({ turn_order: ['X', 'Y'], finish_order: [] }), players })
    const res = await removeUnoPlayer(m.supabase, 'G1', 'Y', 'Yusuf')

    expect(res.error).toBeNull()
    const patch = m.sessionUpdates[0]
    expect(patch.phase).toBe('finished')
    expect(patch.winner_player_id).toBe('X')
  })

  it('a leave that ends the round only finishes a game that is still ACTIVE (it must not overwrite an earlier finish timestamp)', async () => {
    const m = makeMock({ session: session({ turn_order: ['X', 'Y'], finish_order: [] }), players })
    await removeUnoPlayer(m.supabase, 'G1', 'Y', 'Yusuf')
    expect(m.gameUpdates).toHaveLength(1)
    expect(m.gameUpdates[0]!.vals.status).toBe('finished')
    expect(m.gameUpdates[0]!.eqs).toContainEqual(['status', 'active'])
  })
})

// The players delete's `ON DELETE SET NULL` on uno_sessions.wd4_player_id locks the session row and then the games row (the
// activity trigger): the reverse of apply_uno_move's games -> session order. A leaver who played the pending Wild Draw Four
// must therefore be cleared from the session by the leave's own write, before the delete finds anything to null.
describe('removeUnoPlayer: a leaver holding the pending Wild Draw Four', () => {
  it('clears wd4_player_id with the session write, so the players delete takes no session lock', async () => {
    const m = makeMock({
      session: session({ phase: 'challenge_window', wd4_player_id: 'Z', turn_order: ['W', 'X', 'Y', 'Z'] }),
      players,
    })
    await removeUnoPlayer(m.supabase, 'G1', 'Z', 'Zola')
    expect(m.sessionUpdates[0]!.wd4_player_id).toBeNull()
    // Lock order protected: the session update must complete BEFORE the players delete starts. Otherwise the delete's
    // ON DELETE SET NULL locks uno_sessions first and the player activity trigger then touches games, the reverse of
    // apply_uno_move's games -> session order (a deadlock window).
    expect(m.events.indexOf('players-delete-start')).toBeGreaterThan(m.events.indexOf('session-update-done'))
    expect(m.events.indexOf('session-update-done')).toBeGreaterThanOrEqual(0)
  })

  it('leaves the reference alone when another player played it', async () => {
    const m = makeMock({ session: session({ wd4_player_id: 'X' }), players })
    await removeUnoPlayer(m.supabase, 'G1', 'Z', 'Zola')
    expect(m.sessionUpdates[0]).not.toHaveProperty('wd4_player_id')
  })
})
