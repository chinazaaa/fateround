import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'
import { markGameFinished, runPostFinishBookkeeping } from '@/lib/game-finish'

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
export type SessionTable = 'yahtzee_sessions' | 'ludo_sessions' | 'snake_ladder_sessions' | 'mahjong_sessions'

/** What a per-game engine's leave answers. `hostEnded`: the leaver is the host and nobody else is eligible, so the room was ended with the seat kept. */
export type SeatLeaveResult = { error: string | null; gameFinished?: true; hostEnded?: { finishedAt: string } }

export async function deleteSeatIfGameOpen(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  // A seat delete that is not "only while open" must name the finish it belongs to: the type makes the unbound form unwritable.
  //   * `sessionTable` (a seat-only delete of a player the engine found outside its session's turn order): a Start that committed since
  //     that read put the player in the turn order, so the seat is kept and `sessionChanged` is reported (re-read and decide again).
  options: { requireOpen: true; sessionTable?: SessionTable } | { requireOpen: false; finishedAt: string }
): Promise<{ error: string | null; gameFinished?: true; sessionChanged?: true }> {
  const { data, error } = await supabase.rpc('delete_seat_if_game_open', {
    p_game_id: gameId,
    p_player_id: playerId,
    p_require_open: options.requireOpen,
    ...(options.requireOpen
      ? options.sessionTable
        ? { p_session_table: options.sessionTable }
        : {}
      : { p_expected_finished_at: options.finishedAt }),
  })
  if (error) return { error: internalErrorMessage('seat-removal', error) }
  const status = (data as { status?: string } | null)?.status
  if (status === 'game_finished') return { error: null, gameFinished: true }
  if (status === 'session_changed') return { error: null, sessionChanged: true }
  // A game that is gone has no seat left to delete (the cascade took it).
  if (status === 'deleted' || status === 'game_missing') return { error: null }
  return { error: internalErrorMessage('seat-removal', new Error(`unexpected answer: ${String(status)}`)) }
}

/**
 * The tail of a heads-up engine's forfeit (the leaver's session is already written as finished): finish the game with a finished_at
 * this leave chose, then delete the leaver's seat bound to exactly that finish. A game that was finished by someone else after
 * (another finished_at), reopened by Play Again (not finished any more) or whose finish did not land keeps the seat
 * (`gameFinished`), so a forfeit can never remove a seat from a result or a session that is not its own.
 */
export async function finishGameAndDeleteSeat(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string
): Promise<{ error: string | null; gameFinished?: true }> {
  const finishedAt = new Date().toISOString()
  await markGameFinished(supabase, gameId, finishedAt)
  return deleteSeatIfGameOpen(supabase, gameId, playerId, { requireOpen: false, finishedAt })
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
    table: SessionTable
    expectedUpdatedAt: string | null
    patch: Record<string, unknown>
    finishing: boolean
  }
): Promise<SeatLeaveResult & { sessionChanged?: true }> {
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
    // The leaver is the host and nobody else is eligible: the database ended the room instead of deleting the seat.
    case 'host_ended':
      if (!answer.finished_at) break
      return { error: null, gameFinished: true, hostEnded: { finishedAt: answer.finished_at } }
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
