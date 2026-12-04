import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deleteSeatIfGameOpen } from './seat-removal'

const client = (answer: { data?: unknown; error?: unknown }) => {
  const rpc = vi.fn(async () => ({ data: answer.data ?? null, error: answer.error ?? null }))
  return { supabase: { rpc } as unknown as SupabaseClient, rpc }
}

describe('deleteSeatIfGameOpen', () => {
  it('passes the game, the seat and the require-open flag to the locked database function', async () => {
    const { supabase, rpc } = client({ data: { status: 'deleted' } })
    expect(await deleteSeatIfGameOpen(supabase, 'G', 'P', { requireOpen: true })).toEqual({ error: null })
    expect(rpc).toHaveBeenCalledWith('delete_seat_if_game_open', {
      p_game_id: 'G',
      p_player_id: 'P',
      p_require_open: true,
    })
  })

  it('reports a finished game as retained, not as an error', async () => {
    const { supabase } = client({ data: { status: 'game_finished' } })
    expect(await deleteSeatIfGameOpen(supabase, 'G', 'P', { requireOpen: true })).toEqual({
      error: null,
      gameFinished: true,
    })
  })

  it('a missing game has no seat left to delete', async () => {
    const { supabase } = client({ data: { status: 'game_missing' } })
    expect(await deleteSeatIfGameOpen(supabase, 'G', 'P', { requireOpen: false, finishedAt: 'T' })).toEqual({
      error: null,
    })
  })

  it('an error or an unknown answer is a failure (never a silent success)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(
      (await deleteSeatIfGameOpen(client({ error: { message: 'x' } }).supabase, 'G', 'P', { requireOpen: true })).error
    ).toBeTruthy()
    expect(
      (await deleteSeatIfGameOpen(client({ data: { status: '???' } }).supabase, 'G', 'P', { requireOpen: true })).error
    ).toBeTruthy()
    spy.mockRestore()
  })
})

describe('deleteSeatIfGameOpen: a seat-only delete checks the session', () => {
  it('names the session table, and reports a leaver found in its turn order as a changed session', async () => {
    const { supabase, rpc } = client({ data: { status: 'session_changed' } })
    expect(
      await deleteSeatIfGameOpen(supabase, 'G', 'P', { requireOpen: true, sessionTable: 'ludo_sessions' })
    ).toEqual({
      error: null,
      sessionChanged: true,
    })
    expect(rpc).toHaveBeenCalledWith('delete_seat_if_game_open', {
      p_game_id: 'G',
      p_player_id: 'P',
      p_require_open: true,
      p_session_table: 'ludo_sessions',
    })
  })
})

describe('deleteSeatIfGameOpen: a forfeit is bound to the finish it committed', () => {
  it('passes the expected finish identity only when given', async () => {
    const { supabase, rpc } = client({ data: { status: 'deleted' } })
    await deleteSeatIfGameOpen(supabase, 'G', 'P', { requireOpen: false, finishedAt: '2026-12-04T10:00:00+00:00' })
    expect(rpc).toHaveBeenCalledWith('delete_seat_if_game_open', {
      p_game_id: 'G',
      p_player_id: 'P',
      p_require_open: false,
      p_expected_finished_at: '2026-12-04T10:00:00+00:00',
    })
  })
})
