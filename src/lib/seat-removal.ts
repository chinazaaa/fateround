import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'
import { runPostFinishBookkeeping } from '@/lib/game-finish'

/**
 * Delete a player's seat through `delete_seat_if_game_open`: the games row is locked FIRST (the lock order of
 * `settle_host_leave` and `remove_player_if_game_open`), then the seat goes, in one transaction.
 *
 * The per-game engines read their own session, decide, and delete in separate calls, so a read taken before the delete says
 * nothing about the game at the moment of the delete. `requireOpen` lets the database decide instead:
 *   * true (a removal that did not itself finish the game: a lobby, spectator, finished or not-seated removal): the seat of a
 *     FINISHED game is kept and `gameFinished` is reported, so a finish that committed in between (a normal finish, not this
 *     leaver's own forfeit) keeps its result. The caller answers it like any leave of a finished game.
 *   * false (a forfeit that has just finished the game itself): the seat goes with the leaver, but only out of the finish that
 *     forfeit COMMITTED (`finishedAt`, from `leaveSeatWithSession`): the seat of a game finished any other way stays.
 */
export async function deleteSeatIfGameOpen(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  { requireOpen, finishedAt }: { requireOpen: boolean; finishedAt?: string }
): Promise<{ error: string | null; gameFinished?: true }> {
  const { data, error } = await supabase.rpc('delete_seat_if_game_open', {
    p_game_id: gameId,
    p_player_id: playerId,
    p_require_open: requireOpen,
    ...(finishedAt ? { p_expected_finished_at: finishedAt } : {}),
  })
  if (error) return { error: internalErrorMessage('seat-removal', error) }
  const status = (data as { status?: string } | null)?.status
  if (status === 'game_finished') return { error: null, gameFinished: true }
  // A game that is gone has no seat left to delete (the cascade took it).
  if (status === 'deleted' || status === 'game_missing') return { error: null }
  return { error: internalErrorMessage('seat-removal', new Error(`unexpected answer: ${String(status)}`)) }
}

/**
 * A leave that REWRITES the engine's session, committed through `leave_seat_with_session`: the game state, the session version the
 * engine read (`expectedUpdatedAt`) and the write are checked and made in ONE transaction under the games row lock, so a finish that
 * landed after the engine read its session is never overwritten.
 *   * not `finishing` (the table plays on): the session write and the seat deletion commit together.
 *   * `finishing` (a forfeit, fewer than two players remain): the session write and the game's finish commit together with the seat
 *     KEPT; the post-finish bookkeeping then runs with the leaver still seated, and the seat is deleted afterwards, bound to the
 *     finish this call committed (a finish that is not this leave's keeps the seat).
 * `gameFinished`: the game was already finished, nothing was written (the seat stays, the leave is answered as a retained one).
 * `sessionChanged`: the session is gone, already finished, or no longer the version the engine read: nothing was written, and the engine
 * re-reads and decides again.
 */
export async function leaveSeatWithSession(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  {
    table,
    expectedUpdatedAt,
    patch,
    finishing,
  }: {
    table: 'yahtzee_sessions' | 'ludo_sessions' | 'snake_ladder_sessions' | 'mahjong_sessions'
    expectedUpdatedAt: string | null
    patch: Record<string, unknown>
    finishing: boolean
  }
): Promise<{ error: string | null; gameFinished?: true; sessionChanged?: true }> {
  const { data, error } = await supabase.rpc('leave_seat_with_session', {
    p_game_id: gameId,
    p_player_id: playerId,
    p_session_table: table,
    p_expected_updated_at: expectedUpdatedAt,
    p_patch: patch,
    p_finish: finishing,
  })
  if (error) return { error: internalErrorMessage('seat-removal', error) }
  const answer = data as { status?: string; finished_at?: string } | null
  switch (answer?.status) {
    case 'game_finished':
      return { error: null, gameFinished: true }
    case 'session_changed':
      return { error: null, sessionChanged: true }
    case 'game_missing':
    case 'deleted':
      return { error: null }
    case 'finished': {
      if (!answer.finished_at) break
      // The forfeit's own finish: it owes the bookkeeping every finish owes, run while the leaver's seat still exists.
      try {
        await runPostFinishBookkeeping(supabase, gameId, answer.finished_at, false)
      } catch (err) {
        console.error(`seat-removal: post-finish bookkeeping after a forfeit failed for ${gameId}`, err)
      }
      return deleteSeatIfGameOpen(supabase, gameId, playerId, { requireOpen: false, finishedAt: answer.finished_at })
    }
  }
  return { error: internalErrorMessage('seat-removal', new Error(`unexpected answer: ${String(answer?.status)}`)) }
}

/** How often an engine re-reads its session after `leaveSeatWithSession` reports it changed, before giving up. */
export const LEAVE_SESSION_ATTEMPTS = 4
