import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'

/**
 * What a per-game engine's seat removal answers.
 *   * `gameFinished`: the game is finished, so the seat was KEPT (a finish owns the result; the caller answers a retained leave).
 *   * `hostEnded`: the leaver is the host and nobody else is eligible, so the database ENDED the room instead of deleting the seat
 *     (`gameFinished` is set too); it owes what any host-left finish owes (bookkeeping, session-bound cleanup).
 */
export type SeatDeleteResult = { error: string | null; gameFinished?: true; hostEnded?: { finishedAt: string } }

/**
 * Delete a player's seat of an OPEN game through `delete_seat_if_game_open`: the games row is locked FIRST (the lock order of
 * `settle_host_leave` and `remove_player_if_game_open`), then the seat goes, in one transaction.
 *
 * The per-game engines read their own session, decide, and delete in separate calls, so a read taken before the delete says
 * nothing about the game at the moment of the delete. The database decides instead: the seat of a FINISHED game is kept
 * (`gameFinished`), and the seat of a host who is leaving with nobody else eligible is kept too while the room is ended
 * (`hostEnded`). The forfeit of a game in progress is not part of this helper.
 */
export async function deleteSeatIfGameOpen(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string
): Promise<SeatDeleteResult> {
  const { data, error } = await supabase.rpc('delete_seat_if_game_open', { p_game_id: gameId, p_player_id: playerId })
  if (error) return { error: internalErrorMessage('seat-removal', error) }
  const answer = data as { status?: string; finished_at?: string } | null
  switch (answer?.status) {
    case 'game_finished':
      return { error: null, gameFinished: true }
    case 'host_ended':
      if (!answer.finished_at) break
      return { error: null, gameFinished: true, hostEnded: { finishedAt: answer.finished_at } }
    // A game that is gone has no seat left to delete (the cascade took it).
    case 'deleted':
    case 'game_missing':
      return { error: null }
  }
  return { error: internalErrorMessage('seat-removal', new Error(`unexpected answer: ${String(answer?.status)}`)) }
}
