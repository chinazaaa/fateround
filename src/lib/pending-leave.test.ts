import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('server-only', () => ({}))

import { completePendingFinishedLeave } from './pending-leave'
import { removeChessPlayer } from './chess'
import { removeCheckersPlayer } from './checkers'
import { removeDraughts10Player } from './draughts10'
import { removeWhotPlayer } from './whot'

type Row = Record<string, unknown>

/**
 * Tiny stateful Supabase stand-in: equality filters, update, delete, and one-shot failures
 * (`failNext['players:delete']`) so a leave can commit its session write and then fail its cleanup.
 */
function makeDb(tables: Record<string, Row[]>) {
  const failNext: Record<string, number> = {}
  const deletes: string[] = []
  const builder = (table: string) => {
    const filters: [string, unknown][] = []
    let patch: Row | null = null
    let deleting = false
    const match = () => (tables[table] ?? []).filter((r) => filters.every(([k, v]) => r[k] === v))
    const run = async () => {
      await Promise.resolve()
      if (deleting) {
        const key = `${table}:delete`
        if (failNext[key] > 0) {
          failNext[key]--
          return { data: null, error: { message: 'boom' } }
        }
        const doomed = match()
        for (const d of doomed) deletes.push(`${table}:${String(d.id ?? d.player_id)}`)
        tables[table] = tables[table].filter((r) => !doomed.includes(r))
        return { data: null, error: null }
      }
      if (patch) {
        const rows = match()
        for (const r of rows) Object.assign(r, patch)
        return { data: rows.map((r) => ({ ...r })), error: null }
      }
      return { data: match().map((r) => ({ ...r })), error: null }
    }
    const api: Record<string, unknown> = {
      select: () => api,
      order: () => api,
      eq: (k: string, v: unknown) => (filters.push([k, v]), api),
      update: (p: Row) => ((patch = p), api),
      delete: () => ((deleting = true), api),
      maybeSingle: async () => {
        const res = await run()
        return { data: (res.data as Row[] | null)?.[0] ?? null, error: res.error }
      },
      then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => run().then(resolve, reject),
    }
    return api
  }
  const client = {
    from: builder,
    rpc: async () => ({ data: true, error: null }),
  } as unknown as SupabaseClient
  return { client, tables, failNext, deletes }
}

const seat = (id: string, name: string, extra: Row = {}) => ({ id, game_id: 'G', name, ...extra })
const ids = (tables: Record<string, Row[]>) => tables.players.map((p) => p.id)

describe('completePendingFinishedLeave: heads-up engines', () => {
  const cases = [
    {
      type: 'chess',
      table: 'chess_sessions',
      cols: { player_white_id: 'a', player_black_id: 'b' },
      leave: removeChessPlayer,
    },
    {
      type: 'checkers',
      table: 'checkers_sessions',
      cols: { player_red_id: 'a', player_black_id: 'b' },
      leave: removeCheckersPlayer,
    },
    {
      type: 'checkers_international',
      table: 'checkers10_sessions',
      cols: { player_red_id: 'a', player_black_id: 'b' },
      leave: removeDraughts10Player,
    },
  ] as const

  for (const tc of cases) {
    describe(tc.type, () => {
      const build = () =>
        makeDb({
          [tc.table]: [{ game_id: 'G', status: 'active', winner_player_id: null, status_message: null, ...tc.cols }],
          players: [seat('a', 'Ann'), seat('b', 'Bob')],
          games: [{ id: 'G', status: 'active' }],
        })

      it('finishes the seat removal that failed after the forfeit committed, exactly once', async () => {
        const db = build()
        db.failNext['players:delete'] = 1
        const first = await tc.leave(db.client, 'G', 'a', 'Ann')
        expect(first.error).toBeTruthy() // route answers 500
        expect(db.tables[tc.table][0].status).toBe('finished')
        expect(ids(db.tables)).toEqual(['a', 'b'])

        const repeat = await completePendingFinishedLeave(db.client, tc.type, 'G', 'a', 'Ann')
        expect(repeat).toEqual({ error: null })
        expect(ids(db.tables)).toEqual(['b'])

        // Nothing is pending any more; the winner and a second repeat are untouched.
        expect(await completePendingFinishedLeave(db.client, tc.type, 'G', 'a', 'Ann')).toBeNull()
        expect(await completePendingFinishedLeave(db.client, tc.type, 'G', 'b', 'Bob')).toBeNull()
        expect(ids(db.tables)).toEqual(['b'])
        expect(db.deletes.filter((d) => d === 'players:a')).toHaveLength(1)
      })

      it('keeps the rows of a loser who resigned and of the winner', async () => {
        const db = build()
        Object.assign(db.tables[tc.table][0], {
          status: 'finished',
          winner_player_id: 'b',
          status_message: 'Ann resigned — Bob wins!',
        })
        expect(await completePendingFinishedLeave(db.client, tc.type, 'G', 'a', 'Ann')).toBeNull()
        expect(await completePendingFinishedLeave(db.client, tc.type, 'G', 'b', 'Bob')).toBeNull()
        expect(ids(db.tables)).toEqual(['a', 'b'])
      })

      it('keeps the rows after a draw and reports a failing cleanup so the repeat can retry', async () => {
        const db = build()
        Object.assign(db.tables[tc.table][0], { status: 'finished', is_draw: true, status_message: 'Draw' })
        expect(await completePendingFinishedLeave(db.client, tc.type, 'G', 'a', 'Ann')).toBeNull()

        const forfeit = build()
        forfeit.failNext['players:delete'] = 2
        await tc.leave(forfeit.client, 'G', 'a', 'Ann')
        const failed = await completePendingFinishedLeave(forfeit.client, tc.type, 'G', 'a', 'Ann')
        expect(failed).toMatchObject({ status: 500 })
        expect(ids(forfeit.tables)).toContain('a')
        expect(await completePendingFinishedLeave(forfeit.client, tc.type, 'G', 'a', 'Ann')).toEqual({ error: null })
      })
    })
  }
})

describe('completePendingFinishedLeave: whot', () => {
  const build = () =>
    makeDb({
      whot_sessions: [
        { game_id: 'G', phase: 'playing', turn_order: ['a', 'b'], current_turn_index: 0, finish_order: [] },
      ],
      whot_player_hands: [
        { id: 'h1', game_id: 'G', player_id: 'a', cards: [] },
        { id: 'h2', game_id: 'G', player_id: 'b', cards: [] },
      ],
      players: [seat('a', 'Ann'), seat('b', 'Bob')],
      games: [{ id: 'G', status: 'active', timer_seconds: 0 }],
    })

  it('completes a seat removal that failed after the finishing leave committed', async () => {
    const db = build()
    db.failNext['players:delete'] = 1
    const first = await removeWhotPlayer(db.client, 'G', 'a', 'Ann')
    expect(first.error).toBeTruthy()
    expect(db.tables.whot_sessions[0].phase).toBe('finished')
    expect(ids(db.tables)).toEqual(['a', 'b'])

    expect(await completePendingFinishedLeave(db.client, 'whot', 'G', 'a', 'Ann')).toEqual({ error: null })
    expect(ids(db.tables)).toEqual(['b'])
    expect(db.tables.whot_player_hands.map((h) => h.player_id)).toEqual(['b'])
    expect(await completePendingFinishedLeave(db.client, 'whot', 'G', 'a', 'Ann')).toBeNull()
  })

  it('keeps the rows of everyone still in the session, finishers and spectators', async () => {
    const db = build()
    Object.assign(db.tables.whot_sessions[0], { phase: 'finished', finish_order: ['b'] })
    db.tables.players.push(seat('w', 'Watcher', { spectator: true }))
    for (const [id, name] of [
      ['a', 'Ann'],
      ['b', 'Bob'],
      ['w', 'Watcher'],
    ]) {
      expect(await completePendingFinishedLeave(db.client, 'whot', 'G', id, name)).toBeNull()
    }
    expect(ids(db.tables)).toEqual(['a', 'b', 'w'])
  })
})

describe('completePendingFinishedLeave: Uno Team-Up', () => {
  // The cleanup is ONE database function (complete_uno_departure): it re-checks the marked departure under the
  // games / session locks. The stand-in below mirrors its contract, including the game row it reads.
  const build = (
    session: Row | null,
    game: { status: string; pending: boolean; recoverable?: boolean } = { status: 'finished', pending: false }
  ) => {
    const calls: { name: string; args: Row }[] = []
    const state = { pending: game.pending }
    // the claimed job's steps read tables through a thin inert chain (nothing to award in this stand-in)
    const inert = (): Record<string, unknown> => {
      const c: Record<string, unknown> = new Proxy(
        {},
        {
          get: (_t, key) =>
            key === 'then'
              ? (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null })
              : key === 'maybeSingle' || key === 'single'
                ? async () => ({ data: null, error: null })
                : () => c,
        }
      )
      return c
    }
    const client = {
      from: () => inert(),
      rpc: async (name: string, args: Row) => {
        calls.push({ name, args })
        // a recoverable job is CLAIMED and runs; the marker clears only when its completion is observed
        if (name === 'claim_finish_bookkeeping')
          return {
            data: game.recoverable
              ? { status: 'claimed', finished_at: '2026-01-01T00:00:00.000Z', attempts: 0 }
              : { status: 'held' },
            error: null,
          }
        if (name === 'renew_finish_bookkeeping') return { data: 'renewed', error: null }
        if (name === 'complete_finish_bookkeeping') {
          state.pending = false
          return { data: 'completed', error: null }
        }
        // complete_uno_departure: a player marked in left_player_ids of the CURRENT session, in any phase
        const marked = session && (session.left_player_ids as string[]).includes(String(args.p_player_id))
        if (!marked) return { data: { status: game.status === 'finished' ? 'none' : 'not_published' }, error: null }
        // like the SQL: a marker identifies its round only while the game is the PUBLISHED (finished) one - checked first
        if (!['finished', 'active'].includes(game.status)) return { data: { status: 'not_published' }, error: null }
        if (state.pending) return { data: { status: 'bookkeeping_pending' }, error: null }
        return { data: { status: 'completed' }, error: null }
      },
    } as unknown as SupabaseClient
    return { client, calls }
  }

  it('finishes the cleanup of a committed departure through the function', async () => {
    const db = build({ phase: 'finished', left_player_ids: ['a'] })
    expect(await completePendingFinishedLeave(db.client, 'uno', 'G', 'a', 'Ann')).toEqual({ error: null })
    expect(db.calls).toEqual([
      { name: 'complete_uno_departure', args: { p_game_id: 'G', p_player_id: 'a', p_observed_finished_at: null } },
    ])
  })

  it('a vanished game is an error (404), never a retained seat', async () => {
    const gone = {
      rpc: async () => ({ data: { status: 'none', reason: 'game_missing' }, error: null }),
    } as unknown as SupabaseClient
    expect(await completePendingFinishedLeave(gone, 'uno', 'G', 'a', 'Ann')).toMatchObject({ status: 404 })
  })

  it('a marked seat that a concurrent repeat leave already removed is a COMPLETED leave, not a retained seat', async () => {
    const db = build({ phase: 'finished', left_player_ids: ['a'] })
    const raced = {
      rpc: async () => ({ data: { status: 'already_removed' }, error: null }),
    } as unknown as SupabaseClient
    expect(await completePendingFinishedLeave(raced, 'uno', 'G', 'a', 'Ann')).toEqual({ error: null })
    void db
  })

  it('an unmarked seat (a finisher / winner) of a still PUBLISHED round stays retained (null)', async () => {
    expect(
      await completePendingFinishedLeave(
        build({ phase: 'finished', left_player_ids: ['a'] }).client,
        'uno',
        'G',
        'b',
        'Bob'
      )
    ).toBeNull()
  })

  it('a replaced or reopened round is NOT a retained result: a retryable 409, nothing to unsubscribe', async () => {
    expect(
      await completePendingFinishedLeave(
        build({ phase: 'finished', left_player_ids: [] }, { status: 'active', pending: false }).client,
        'uno',
        'G',
        'a',
        'Ann'
      )
    ).toEqual({ error: 'The game changed — please try again.', status: 409 })
  })

  it('a marked departure of a RUNNING round is completed; in a reopened lobby (waiting) it is a retryable 409 and only the departure call is made (the SQL suite asserts the rows)', async () => {
    const live = build({ phase: 'playing', left_player_ids: ['a'] }, { status: 'active', pending: false })
    expect(await completePendingFinishedLeave(live.client, 'uno', 'G', 'a', 'Ann')).toEqual({ error: null })
    // the status check comes before the bookkeeping check
    const lobby = build({ phase: 'finished', left_player_ids: ['a'] }, { status: 'waiting', pending: true })
    expect(await completePendingFinishedLeave(lobby.client, 'uno', 'G', 'a', 'Ann')).toMatchObject({ status: 409 })
    expect(lobby.calls.map((c) => c.name)).toEqual(['complete_uno_departure'])
  })

  it('owed bookkeeping: the departure cleanup is retried only AFTER the claimed bookkeeping job completed', async () => {
    const recoverable = build(
      { phase: 'finished', left_player_ids: ['a'] },
      { status: 'finished', pending: true, recoverable: true }
    )
    expect(await completePendingFinishedLeave(recoverable.client, 'uno', 'G', 'a', 'Ann')).toEqual({ error: null })
    // the cleanup retry comes only AFTER the claimed job completed
    expect(recoverable.calls.map((c) => c.name).filter((n) => n !== 'renew_finish_bookkeeping')).toEqual([
      'complete_uno_departure',
      'claim_finish_bookkeeping',
      'complete_finish_bookkeeping',
      'complete_uno_departure',
    ])
  })

  it('bookkeeping that cannot be completed answers a retryable 409', async () => {
    const stuck = build({ phase: 'finished', left_player_ids: ['a'] }, { status: 'finished', pending: true })
    expect(await completePendingFinishedLeave(stuck.client, 'uno', 'G', 'a', 'Ann')).toMatchObject({ status: 409 })
  })

  it('a database failure is a 500', async () => {
    const client = { rpc: async () => ({ data: null, error: { message: 'boom' } }) } as unknown as SupabaseClient
    expect(await completePendingFinishedLeave(client, 'uno', 'G', 'a', 'Ann')).toMatchObject({ status: 500 })
  })
})
