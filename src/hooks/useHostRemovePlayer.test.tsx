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

  it('tells the host the team could not be checked after a Codewords kick (not that it needs repair)', async () => {
    respond({ success: true, left: true, teamRepair: 'pending' })
    const { result } = renderHook(() => useHostRemovePlayer('ABCD', 'tok'))
    let removed = false
    await act(async () => {
      removed = await result.current.removePlayer('p1', 'Pat')
    })
    expect(removed).toBe(true)
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(/could not be checked.*Reload the board to check it/),
      expect.any(Number)
    )
    expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/needs repairing/), expect.anything())
    expect(success).not.toHaveBeenCalled()
  })

  it('gives a lobby host team-assignment advice, not a board reload (a waiting lobby has no board)', async () => {
    respond({ success: true, left: true, teamRepair: 'lobby' })
    const { result } = renderHook(() => useHostRemovePlayer('ABCD', 'tok'))
    await act(async () => {
      await result.current.removePlayer('p1', 'Pat')
    })
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/Review the team assignments/), expect.any(Number))
    expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/Reload/), expect.anything())
  })

  it('gives neutral advice when the room state could not be read', async () => {
    respond({ success: true, left: true, teamRepair: 'unknown' })
    const { result } = renderHook(() => useHostRemovePlayer('ABCD', 'tok'))
    await act(async () => {
      await result.current.removePlayer('p1', 'Pat')
    })
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/Check the team assignments/), expect.any(Number))
    expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/Reload/), expect.anything())
  })
})
