'use client'

import { useCallback, useState } from 'react'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { useToast } from '@/components/ui/Toast'

export function useHostRemovePlayer(
  gameCode: string,
  hostToken: string,
  onRemoved?: (playerId: string) => void | Promise<void>
) {
  const { confirm } = useConfirm()
  const { success, info, error: toastError } = useToast()
  const [removingPlayerId, setRemovingPlayerId] = useState<string | null>(null)

  const removePlayer = useCallback(
    async (playerId: string, playerName: string) => {
      if (removingPlayerId) return false
      const ok = await confirm({
        title: `Remove ${playerName}?`,
        message: 'They will be kicked from the game and can rejoin if there is room.',
        confirmLabel: 'Remove',
        destructive: true,
      })
      if (!ok) return false

      setRemovingPlayerId(playerId)
      try {
        const res = await fetch('/api/players', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gameCode, playerId, hostToken }),
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error ?? 'Failed to remove player')
        await onRemoved?.(playerId)
        // A Codewords kick whose team could not be checked yet (a read failed): the removal stands, and the host is told only that the
        // team was not checked (a reload checks it and repairs it when it needs that; it can also find nothing to repair). A waiting
        // lobby has no board to reload, so its host is asked to review the team assignments.
        if (data.teamRepair === 'lobby') {
          info('Player removed, but their team could not be checked. Review the team assignments.', 8000)
        } else if (data.teamRepair === 'unknown') {
          // The room's current state could not be read: neutral guidance, neither a board reload nor a lobby review is claimed to apply.
          info('Player removed, but their team could not be checked. Check the team assignments.', 8000)
        } else if (data.teamRepair === 'pending') {
          info('Player removed, but their team could not be checked. Reload the board to check it.', 8000)
        } else {
          success('Player removed')
        }
        return true
      } catch (err) {
        toastError(err instanceof Error ? err.message : 'Failed to remove player')
        return false
      } finally {
        setRemovingPlayerId(null)
      }
    },
    [gameCode, hostToken, confirm, onRemoved, removingPlayerId, success, info, toastError]
  )

  return { removePlayer, removingPlayerId }
}
