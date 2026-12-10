// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const success = vi.fn()
const info = vi.fn()
const toastError = vi.fn()
vi.mock('@/components/ui/ConfirmDialog', () => ({ useConfirm: () => ({ confirm: async () => true }) }))
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ success, info, error: toastError }) }))

import { useHostRemovePlayer } from './useHostRemovePlayer'

function respond(body: unknown, ok = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok, json: async () => body }))
  )
}

beforeEach(() => {
  success.mockClear()
  info.mockClear()
  toastError.mockClear()
})
afterEach(() => vi.unstubAllGlobals())

describe('useHostRemovePlayer', () => {
  it('says "Player removed" for a plain removal', async () => {
    respond({ success: true })
    const { result } = renderHook(() => useHostRemovePlayer('ABCD', 'tok'))
    await act(async () => {
      await result.current.removePlayer('p1', 'Pat')
    })
    expect(success).toHaveBeenCalledWith('Player removed')
    expect(info).not.toHaveBeenCalled()
  })

  it('tells the host when a Codewords kick still needs its team repaired', async () => {
    respond({ success: true, left: true, teamRepair: 'pending' })
    const { result } = renderHook(() => useHostRemovePlayer('ABCD', 'tok'))
    let removed = false
    await act(async () => {
      removed = await result.current.removePlayer('p1', 'Pat')
    })
    expect(removed).toBe(true)
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/team still needs repairing/), expect.any(Number))
    expect(success).not.toHaveBeenCalled()
  })
})
