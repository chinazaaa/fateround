import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'

/**
 * Delete a player's seat through `delete_seat_if_game_open`: the games row is locked FIRST (the lock order of
 * `settle_host_leave` and `remove_player_if_game_open`), then the seat goes, in one transaction.
 *
 * The per-game engines read their own session, decide, and delete in separate calls, so a read taken before the delete says
 * nothing about the game at the moment of the delete. `requireOpen` lets the database decide instead:
 *   * true (a removal that did not itself finish the game: a lobby, spectator, finished or not-seated removal): the seat of a
 *     FINISHED game is kept and `gameFinished` is reported, so a finish that committed in between (a normal finish, not this
 *     leaver's own forfeit) keeps its result. The caller answers it like any leave of a finished game.
 *   * false (a forfeit that has just finished the game itself): the seat goes with the leaver.
 */
export async function deleteSeatIfGameOpen(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  { requireOpen }: { requireOpen: boolean }
): Promise<{ error: string | null; gameFinished?: true }> {
  const { data, error } = await supabase.rpc('delete_seat_if_game_open', {
    p_game_id: gameId,
    p_player_id: playerId,
    p_require_open: requireOpen,
  })
  if (error) return { error: internalErrorMessage('seat-removal', error) }
  const status = (data as { status?: string } | null)?.status
  if (status === 'game_finished') return { error: null, gameFinished: true }
  // A game that is gone has no seat left to delete (the cascade took it).
  if (status === 'deleted' || status === 'game_missing') return { error: null }
  return { error: internalErrorMessage('seat-removal', new Error(`unexpected answer: ${String(status)}`)) }
}
