import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GAME_CODE, HOST_TOKEN, gameRow, jsonRequest, makeSupabaseStub } from '@/test-support/host-auth'

vi.mock('server-only', () => ({}))

/**
 * In a joiners-mode Word Rush game the host's removal of a participant IS a leave of the linked seat: it goes through the one
 * database function (under the games row lock; it settles a departed host's handoff in the deleting transaction), never
 * through plain row deletes that could race a leave or hide a failed read.
 */
const PARTICIPANT_ID = '22222222-2222-4222-8222-222222222222'
const LEAVER = 'leaver-player'
const writes: string[] = []
/** The filters of every participants delete: it must name the requested participant by id. */
const deleted: Array<Record<string, unknown>> = []
let failPlayers: 'link' | 'name' | false = false
const leaves: Array<{ gameId: string; playerId: string; opts?: unknown }> = []
/** Every RPC, recorded apart from the direct row deletes. */
const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []
let outcome: { status: string; [k: string]: unknown } = { status: 'deleted' }
let gameType = 'word_rush'
let divergedName = false
let hostSeat = false
vi.mock('@/lib/word-rush-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/word-rush-server')>()),
  leaveWordRushPlayer: async (_s: unknown, gameId: string, playerId: string, opts?: unknown) => {
    leaves.push({ gameId, playerId, opts })
    return outcome
  },
}))
const resolvers = new Proxy({} as Record<string, never>, {
  get: (_t, table: string) => (call: { op: string; filters: Record<string, unknown> }) => {
    if (call.op !== 'select') writes.push(`${table}:${call.op}`)
    if (call.op === 'delete' && table === 'participants') deleted.push(call.filters)
    if (table === 'games')
      return {
        data: gameRow({
          status: 'waiting',
          game_type: gameType,
          participant_mode: 'joiners',
          ...(hostSeat ? { host_player_id: LEAVER } : {}),
        }),
        error: null,
      }
    if (table === 'participants') return { data: { id: PARTICIPANT_ID, game_id: 'ABCD', name: 'Leaver' }, error: null }
    if (table === 'players') {
      // The failing lookup: the one by link (it filters on participant_id) or the one by name.
      const isLink = call.filters.participant_id !== undefined
      if ((failPlayers === 'link' && isLink) || (failPlayers === 'name' && !isLink)) {
        return { data: null, error: { message: 'players read failed' } }
      }
      // (a link lookup that finds nothing, so the name lookup runs)
      if (failPlayers === 'name' && isLink) return { data: null, error: null }
      // The seat is linked to the participant but its NAME has diverged (a rename that only updated one of them): only the
      // link finds it.
      if (divergedName)
        return {
          data: call.filters.participant_id === PARTICIPANT_ID ? { id: LEAVER, name: 'Renamed' } : null,
          error: null,
        }
      return { data: { id: LEAVER, name: 'Leaver' }, error: null }
    }
    return { data: null, error: null }
  },
}) as never
let pairError: { message: string } | null = null
const supabase = {
  ...makeSupabaseStub(resolvers),
  // The pair delete is ONE database function (a failed seat delete rolls the participant delete back).
  rpc: async (name: string, args: Record<string, unknown>) => {
    writes.push(`rpc:${name}`)
    rpcCalls.push({ name, args })
    return { data: { status: 'deleted' }, error: pairError }
  },
}
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: () => supabase }))
vi.mock('@/lib/supabase-anon', () => ({ getSupabaseAnon: () => supabase }))

let DELETE: typeof import('./route').DELETE
beforeAll(async () => {
  DELETE = (await import('./route')).DELETE
}, 60_000)
beforeEach(() => {
  writes.length = 0
  leaves.length = 0
  outcome = { status: 'deleted' }
  gameType = 'word_rush'
  divergedName = false
  failPlayers = false
  pairError = null
  hostSeat = false
  deleted.length = 0
  rpcCalls.length = 0
})

const call = () =>
  DELETE(
    jsonRequest(
      '/api/participants',
      { gameCode: GAME_CODE, hostToken: HOST_TOKEN, participantId: PARTICIPANT_ID },
      'DELETE'
    )
  )

describe('DELETE /api/participants on a Word Rush joiners game', () => {
  it('removes the linked seat through the leave function, with no direct row delete', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    // A host-initiated removal: the database refuses it once the game has started (decided under the games row lock).
    expect(leaves).toEqual([{ gameId: 'ABCD', playerId: LEAVER, opts: { lobbyOnly: true } }])
    expect(writes).toEqual([])
  })

  it('a removal of a game that has started is the same 409 every other game type answers, and changes nothing', async () => {
    outcome = { status: 'game_started' }
    const res = await call()
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('Game has already started')
    expect(writes).toEqual([])
  })

  it('finds the seat by its link, not by name: a seat whose name diverged is still removed through the leave', async () => {
    divergedName = true
    const res = await call()
    expect(res.status).toBe(200)
    expect(leaves).toEqual([{ gameId: 'ABCD', playerId: LEAVER, opts: { lobbyOnly: true } }])
    expect(writes).toEqual([])
  })

  it('a leave whose seat deletion is still owed is a success the database completes (nothing is deleted from here)', async () => {
    outcome = { status: 'pending' }
    const res = await call()
    expect(res.status).toBe(200)
    expect(((await res.json()) as { pending?: boolean }).pending).toBe(true)
    expect(writes).toEqual([])
  })

  it.each([
    ['participant_ambiguous', 409],
    ['game_finished', 409],
    ['host_ended', 409],
  ])('%s is a conflict and deletes nothing', async (status, code) => {
    outcome = { status }
    const res = await call()
    expect(res.status).toBe(code)
    expect(writes).toEqual([])
  })

  it('a database error is a server error and deletes nothing', async () => {
    outcome = { status: 'error', error: 'down', internal: true }
    const res = await call()
    expect(res.status).toBe(500)
    expect(writes).toEqual([])
  })

  it.each(['link', 'name'] as const)(
    'a failed %s lookup is an error, never "no seat": nothing is deleted',
    async (which) => {
      failPlayers = which
      const res = await call()
      expect(res.status).toBe(500)
      expect(writes).toEqual([])
    }
  )

  it('another game type deletes the REQUESTED participant by id even when the seat name diverged', async () => {
    gameType = 'trivia'
    divergedName = true
    const res = await call()
    expect(res.status).toBe(200)
    // The pair goes through ONE database function naming both the participant and its seat; no direct participant delete.
    expect(rpcCalls.filter((c) => c.name === 'delete_joiner_pair')).toEqual([
      { name: 'delete_joiner_pair', args: expect.objectContaining({ p_participant_id: PARTICIPANT_ID }) },
    ])
    expect(rpcCalls[0].args).toEqual(expect.objectContaining({ p_player_id: LEAVER }))
    expect(deleted).toEqual([])
  })

  it('the host seat is not removed as an ordinary participant (a host leave is not performed here)', async () => {
    hostSeat = true
    const res = await call()
    expect(res.status).toBe(409)
    expect(leaves).toEqual([])
    expect(writes).toEqual([])
  })

  it('a failed pair delete is an error (one transaction: nothing half-removed)', async () => {
    gameType = 'trivia'
    pairError = { message: 'seat delete failed' }
    const res = await call()
    expect(res.status).toBe(500)
  })

  it('another game type still deletes the pair directly', async () => {
    gameType = 'trivia'
    const res = await call()
    expect(res.status).toBe(200)
    expect(leaves).toEqual([])
    expect(writes).toContain('rpc:delete_joiner_pair')
  })
})
