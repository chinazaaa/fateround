import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deleteSeatIfGameOpen } from './seat-removal'

const client = (answer: { data?: unknown; error?: unknown }) => {
  const rpc = vi.fn(async () => ({ data: answer.data ?? null, error: answer.error ?? null }))
  return { supabase: { rpc } as unknown as SupabaseClient, rpc }
}

describe('deleteSeatIfGameOpen', () => {
  it('passes only the game and the seat to the locked database function', async () => {
    const { supabase, rpc } = client({ data: { status: 'deleted' } })
    expect(await deleteSeatIfGameOpen(supabase, 'G', 'P')).toEqual({ error: null })
    expect(rpc).toHaveBeenCalledWith('delete_seat_if_game_open', { p_game_id: 'G', p_player_id: 'P' })
  })

  it('reports a finished game as retained, not as an error', async () => {
    const { supabase } = client({ data: { status: 'game_finished' } })
    expect(await deleteSeatIfGameOpen(supabase, 'G', 'P')).toEqual({ error: null, gameFinished: true })
  })

  it('reports a host whose room the database ended instead of deleting the seat, with the finish it wrote', async () => {
    const { supabase } = client({ data: { status: 'host_ended', finished_at: '2026-01-01T00:00:00.000000+00:00' } })
    expect(await deleteSeatIfGameOpen(supabase, 'G', 'P')).toEqual({
      error: null,
      gameFinished: true,
      hostEnded: { finishedAt: '2026-01-01T00:00:00.000000+00:00' },
    })
  })

  it('a missing game has no seat left to delete', async () => {
    const { supabase } = client({ data: { status: 'game_missing' } })
    expect(await deleteSeatIfGameOpen(supabase, 'G', 'P')).toEqual({ error: null })
  })

  it('an error, an unknown answer or a host_ended answer without its finish is a failure (never a silent success)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await deleteSeatIfGameOpen(client({ error: { message: 'x' } }).supabase, 'G', 'P')).error).toBeTruthy()
    expect((await deleteSeatIfGameOpen(client({ data: { status: '???' } }).supabase, 'G', 'P')).error).toBeTruthy()
    expect(
      (await deleteSeatIfGameOpen(client({ data: { status: 'host_ended' } }).supabase, 'G', 'P')).error
    ).toBeTruthy()
    spy.mockRestore()
  })
})
