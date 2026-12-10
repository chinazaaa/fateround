import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { claimGameStart, releaseGameStart } from './game-start-claim'

const client = (
  answer: { data?: unknown; error?: { code?: string; message: string } | null },
  calls: unknown[][] = []
) =>
  ({
    rpc: async (...args: unknown[]) => {
      calls.push(args)
      return { data: answer.data ?? null, error: answer.error ?? null }
    },
  }) as unknown as SupabaseClient

describe('claimGameStart', () => {
  it('passes the game id and a fresh token, and returns that token when the claim is granted', async () => {
    const calls: unknown[][] = []
    const claim = await claimGameStart(client({ data: true }, calls), 'ABCD')
    expect(claim.ok && claim.token).toEqual(expect.any(String))
    expect(calls[0][0]).toBe('claim_game_start')
    expect(calls[0][1]).toEqual({ p_game_id: 'ABCD', p_token: claim.ok && claim.token })
  })

  it('reports a lost claim', async () => {
    await expect(claimGameStart(client({ data: false }), 'ABCD')).resolves.toEqual({ ok: false })
  })

  it('throws on a database error instead of starting unserialised', async () => {
    await expect(
      claimGameStart(client({ error: { code: '40001', message: 'serialization' } }), 'ABCD')
    ).rejects.toThrow()
  })

  it.each(['PGRST202', '42883'])('proceeds when the function is missing (%s)', async (code) => {
    const claim = await claimGameStart(client({ error: { code, message: 'missing' } }), 'ABCD')
    expect(claim.ok).toBe(true)
  })
})

describe('releaseGameStart', () => {
  it('releases by game id and token and never throws', async () => {
    const calls: unknown[][] = []
    await releaseGameStart(client({}, calls), 'ABCD', 'tok')
    expect(calls[0]).toEqual(['release_game_start', { p_game_id: 'ABCD', p_token: 'tok' }])
    const throwing = { rpc: async () => Promise.reject(new Error('down')) } as unknown as SupabaseClient
    await expect(releaseGameStart(throwing, 'ABCD', 'tok')).resolves.toBeUndefined()
  })
})
