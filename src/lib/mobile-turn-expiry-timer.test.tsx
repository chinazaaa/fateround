// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The hook lives in apps/mobile, whose tsconfig (expo base) is not installable from this workspace, so vite cannot transform it.
 * Transpile the real source here instead and run it against React with the countdown stubbed to "already at zero" (a deadline that
 * stays past never changes the value, which is exactly the case under test).
 */
type TurnExpiryTimer = (opts: {
  deadlineAt: string | null | undefined
  enabled: boolean
  onExpire: () => void | Promise<unknown>
  cooldownMs?: number
  retryWhileOverdue?: boolean
}) => void

function loadHook(): TurnExpiryTimer {
  const source = readFileSync(path.resolve(__dirname, '../../apps/mobile/hooks/useTurnExpiryTimer.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } })
  const mod = { exports: {} as Record<string, unknown> }
  const fakeRequire = (id: string) => {
    if (id === 'react') return React
    if (id === '@/components/party/useAbsoluteDeadline') return { useAbsoluteDeadline: () => 0 }
    throw new Error(`unexpected import ${id}`)
  }
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, fakeRequire)
  return mod.exports.useTurnExpiryTimer as TurnExpiryTimer
}

const useTurnExpiryTimer = loadHook()

describe('mobile useTurnExpiryTimer: retryWhileOverdue', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const settle = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  it('repeats a failed expiry for the same still-past deadline', async () => {
    const onExpire = vi.fn().mockRejectedValue(new Error('503'))
    renderHook(() =>
      useTurnExpiryTimer({ deadlineAt: '2026-01-01T00:00:00Z', enabled: true, onExpire, retryWhileOverdue: true })
    )
    await settle(0)
    expect(onExpire).toHaveBeenCalledTimes(1)
    await settle(3100)
    expect(onExpire).toHaveBeenCalledTimes(2)
  })

  it('stays fire-once for callers that do not opt in', async () => {
    const onExpire = vi.fn().mockRejectedValue(new Error('503'))
    renderHook(() => useTurnExpiryTimer({ deadlineAt: '2026-01-01T00:00:00Z', enabled: true, onExpire }))
    await settle(10_000)
    expect(onExpire).toHaveBeenCalledTimes(1)
  })

  it('stops retrying once the deadline is disarmed', async () => {
    const onExpire = vi.fn().mockResolvedValue({ ok: true })
    const { rerender } = renderHook(
      ({ deadlineAt }: { deadlineAt: string | null }) =>
        useTurnExpiryTimer({ deadlineAt, enabled: true, onExpire, retryWhileOverdue: true }),
      { initialProps: { deadlineAt: '2026-01-01T00:00:00Z' as string | null } }
    )
    await settle(0)
    rerender({ deadlineAt: null })
    await settle(10_000)
    expect(onExpire).toHaveBeenCalledTimes(1)
  })
})

describe('mobile UnoPlayerView act()', () => {
  // Every action is `void act(...)`: a rejection (the 409 of a lost claim, a refused move) must be shown, not left unhandled.
  it('catches a rejected action and tells the player', () => {
    const src = readFileSync(path.resolve(__dirname, '../../apps/mobile/components/games/UnoPlayerView.tsx'), 'utf8')
    const act = src.slice(src.indexOf('const act = async'), src.indexOf('const playCard'))
    expect(act).toMatch(/catch \(err\)[\s\S]*toast\.error\(/)
  })
  it('arms the turn expiry to repeat while the deadline stays past', () => {
    const src = readFileSync(path.resolve(__dirname, '../../apps/mobile/components/games/UnoPlayerView.tsx'), 'utf8')
    expect(src).toMatch(/useTurnExpiryTimer\(\{[\s\S]*?retryWhileOverdue: true/)
  })
})
