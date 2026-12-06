import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('server-only', () => ({}))
type Result = { error?: string; skipped?: boolean; conflict?: boolean }
const { state, act } = vi.hoisted(() => {
  const state = { result: {} as Result, notified: 0 }
  return { state, act: async () => state.result }
})
vi.mock('@/lib/uno', () => ({
  processUnoPlay: act,
  processUnoPlayMulti: act,
  processUnoJumpIn: act,
  processUnoDraw: act,
  processUnoPass: act,
  processUnoChallenge: act,
  processUnoChoose: act,
  processUnoSwap: act,
  processUnoCall: act,
  processUnoTeamLeaveDecision: act,
  processUnoExpireTurn: act,
}))
vi.mock('@/lib/push', () => ({
  scheduleTurnNotification: () => {
    state.notified += 1
  },
}))
vi.mock('@/lib/game-admin', () => ({ assertPlayer: async () => ({ player: { id: 'A' } }) }))
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', game_type: 'uno' } }) }),
      }),
    }),
  }),
}))

import { POST as play } from './play/route'
import { POST as playMulti } from './play-multi/route'
import { POST as jumpIn } from './jump-in/route'
import { POST as draw } from './draw/route'
import { POST as pass } from './pass/route'
import { POST as challenge } from './challenge/route'
import { POST as choose } from './choose/route'
import { POST as swap } from './swap/route'
import { POST as callUno } from './call-uno/route'
import { POST as teamLeave } from './team-leave/route'
import { POST as expireTurn } from './expire-turn/route'

const auth = { gameId: 'abcd', resumeToken: 'ABCD1234' }
const routes: [string, (req: NextRequest) => Promise<Response>, Record<string, unknown>, boolean][] = [
  ['play', play, { ...auth, cardId: 'c1' }, true],
  ['play-multi', playMulti, { ...auth, cardIds: ['c1', 'c2'] }, true],
  ['jump-in', jumpIn, { ...auth, cardId: 'c1' }, true],
  ['draw', draw, auth, true],
  ['pass', pass, auth, true],
  ['challenge', challenge, { ...auth, challenge: true }, true],
  ['choose', choose, { ...auth, color: 'red' }, true],
  ['swap', swap, { ...auth, targetId: 'B' }, true],
  ['call-uno', callUno, auth, false],
  ['team-leave', teamLeave, { ...auth, decision: 'continue' }, true],
  ['expire-turn', expireTurn, { gameId: 'abcd' }, false],
]

const call = (name: string, handler: (req: NextRequest) => Promise<Response>, body: Record<string, unknown>) =>
  handler(
    new NextRequest(`https://x.test/api/uno/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  )

// Review thread audit: a lost claim (the processor answers skipped / conflict) is NEVER a success response and never a turn notification.
describe('every UNO action route answers a lost claim with 409, no success body and no notification', () => {
  beforeEach(() => {
    state.notified = 0
  })

  it.each(routes)('%s', async (name, handler, body) => {
    state.result = name === 'expire-turn' ? { skipped: true, conflict: true } : { skipped: true }
    const res = await call(name, handler, body)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'Game changed, please try again.' })
    expect(state.notified).toBe(0)
  })

  it.each(routes)(
    '%s: an error stays an error (never success), and success still succeeds',
    async (name, handler, body, notifies) => {
      state.result = { error: 'boom' }
      const failed = await call(name, handler, body)
      expect(failed.status).toBeGreaterThanOrEqual(400)
      expect(state.notified).toBe(0)

      state.result = {}
      const ok = await call(name, handler, body)
      expect(ok.status).toBe(200)
      expect(state.notified).toBe(notifies ? 1 : 0)
    }
  )
})
