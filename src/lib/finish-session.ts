import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'
import { recoverFinishBookkeeping } from '@/lib/game-finish'

/**
 * Outcome of finishing a round through its transactional database function
 * (`finish_uno_session` / `finish_scrabble_session`).
 *
 * - `won`      this call finished the round (session, hands / scores, series points and the games row, atomically).
 * - `already`  the round was already finished by someone else; the function only completed the games-row flip
 *              (it never re-ranks, re-awards or rewrites). Callers treat it as "the round is over".
 * - neither    the compare-and-swap lost: the session changed since the caller read it and the round is NOT known
 *              to be over (the caller reports `skipped`, which the routes answer with 409). `roundMismatch` marks a
 *              finish decided about ANOTHER round: it must never be read as "someone finished it".
 * - `error`    the function failed (or rejected the payload): the generic internal error (500).
 */
export type FinishResult = {
  won: boolean
  already?: boolean
  error?: string
  roundMismatch?: boolean
  /** The game is still `waiting` (an old deal that never activated): there is no live round to finish. */
  waiting?: boolean
  /** The game was ended otherwise while a leave was pending: the result is published and the leaver KEEPS the seat. */
  retained?: boolean
}

/**
 * The round a finish was DECIDED about (an expiry decided from a snapshot): the function compares it with the games
 * row under its lock and answers `lost` for another round (a rematch after the snapshot). Only the keys the caller
 * knows are sent.
 */
export type FinishRound = {
  sessionStartedAt?: string | null
  sessionsPlayed?: number | null
  /** The time limit an expiry was decided with: a later extension changes it, so the finish answers `lost`. */
  gameDurationSeconds?: number | null
}

export function roundPayload(round?: FinishRound): Record<string, unknown> | null {
  if (!round) return null
  return {
    ...(round.sessionStartedAt !== undefined ? { session_started_at: round.sessionStartedAt } : {}),
    ...(round.sessionsPlayed !== undefined ? { sessions_played: round.sessionsPlayed } : {}),
    ...(round.gameDurationSeconds !== undefined ? { game_duration_seconds: round.gameDurationSeconds } : {}),
  }
}

type FinishRpcOutcome = { status?: string; games_flipped?: boolean; reason?: string }

/**
 * Call a finish function and map its jsonb outcome. When the call flipped the games row, the durable
 * `finish_bookkeeping` marker it wrote in the same transaction is claimed and the post-finish bookkeeping (room
 * points, round facts, tournament work) runs; a failure there is not a failed finish (the marker is swept later).
 */
export async function callFinishRpc(
  supabase: SupabaseClient,
  rpc: 'finish_uno_session' | 'finish_scrabble_session',
  args: Record<string, unknown>,
  context: 'uno' | 'scrabble',
  gameId: string
): Promise<FinishResult> {
  const { data, error } = await supabase.rpc(rpc, args)
  if (error) return { won: false, error: internalErrorMessage(context, error) }
  const outcome = (data ?? {}) as FinishRpcOutcome
  // `round`: the finish was decided about another round (a rematch); distinct from a stale version.
  if (outcome.status === 'lost')
    return outcome.reason === 'round' ? { won: false, roundMismatch: true } : { won: false }
  if (outcome.status === 'retained') return { won: false, retained: true }
  // the session that supplied the version is gone (the round was reset): a lost claim, not a server error
  if (outcome.status === 'invalid' && outcome.reason === 'session_missing') return { won: false }
  if (outcome.status !== 'finished' && outcome.status !== 'already_finished') {
    return {
      won: false,
      waiting: outcome.reason === 'game_waiting' ? true : undefined,
      error: internalErrorMessage(context, `${rpc} rejected the call: ${outcome.reason ?? outcome.status}`),
    }
  }
  if (outcome.games_flipped) {
    const bookkeeping = await recoverFinishBookkeeping(supabase, gameId)
    if (bookkeeping.error) internalErrorMessage(context, bookkeeping.error)
  }
  return outcome.status === 'finished' ? { won: true } : { won: false, already: true }
}

/** Run the post-finish bookkeeping a round still owes (under its lease) and report its outcome (`error` = a database failure). */
export async function recoverOwedBookkeeping(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ state: string; error?: string }> {
  return recoverFinishBookkeeping(supabase, gameId)
}

/**
 * Call a start function (`start_uno_game` / `start_scrabble_game`). The start's guard of the previous round's post-finish bookkeeping
 * lives IN the function (decided on the locked games row, before anything is written): it answers `bookkeeping_pending` while the
 * marker is owed. The owed bookkeeping is run here (under its lease) and the start is attempted once more, so a start that merely
 * came first is not refused for good; if it is still owed the caller reports a retryable error.
 */
export async function callStartRpc(
  supabase: SupabaseClient,
  rpc: 'start_uno_game' | 'start_scrabble_game',
  args: Record<string, unknown>,
  gameId: string
): Promise<{ data: unknown; error: { message: string } | null }> {
  const first = await supabase.rpc(rpc, args)
  if ((first.data as { status?: string } | null)?.status !== 'bookkeeping_pending') return first
  const recovered = await recoverFinishBookkeeping(supabase, gameId)
  // A database failure is not a retryable conflict: hand it back so the start route answers 500 (and logs it).
  if (recovered.state === 'error')
    return { data: null, error: { message: recovered.error ?? 'bookkeeping recovery failed' } }
  return supabase.rpc(rpc, args)
}

/**
 * After a finishing LEAVE committed: whether the leaver's seat still exists. The seat is deleted together with the finish marker by
 * the post-finish bookkeeping; if that recovery failed (or a live runner holds it) the seat stays for the next attempt, and the
 * leaver must still be unsubscribed from pushes (the delete cascade that would have done it has not happened). A failed read is
 * answered `true` (unsubscribing a seat that is already gone is harmless).
 */
export async function leaverSeatStillHeld(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('players')
    .select('id')
    .eq('id', playerId)
    .eq('game_id', gameId)
    .maybeSingle()
  return error ? true : data != null
}

export const BOOKKEEPING_PENDING_ERROR = 'The previous round is still being finalised — please try again in a moment.'

/**
 * The guard the paths that can DESTROY or RESET a finished UNO / Scrabble round (Play Again and its lobby reset, the session
 * clearers) run first. A START does not use it: the start functions decide the same thing on the locked games row (a read here
 * and a write later could be overtaken by a start that ran and finished a whole round in between). The round's post-finish bookkeeping (room points, the trophy
 * snapshot, a finishing leaver's seat) reads the round's rows by game id, and a leaver's seat is deleted only together with the
 * marker, so none of these may run while `games.finish_bookkeeping` is owed:
 *  - nothing owed: `{}` (the caller proceeds);
 *  - owed: the bookkeeping is run here (under its lease) and the marker is read again; once it settled `{}`;
 *  - still owed (a live runner holds the lease, or a step failed and awaits the next attempt): `{ error, conflict: true }`, a
 *    retryable 409 answered with NOTHING touched;
 *  - a database failure (a read or the recovery): `{ error }` without `conflict` (500).
 */
export async function refuseWhileBookkeepingOwed(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ error?: string; conflict?: boolean }> {
  const read = () => supabase.from('games').select('finish_bookkeeping').eq('id', gameId).maybeSingle()
  const first = await read()
  if (first.error) return { error: internalErrorMessage('finish-session', first.error) }
  if (!first.data?.finish_bookkeeping) return {}
  const recovered = await recoverOwedBookkeeping(supabase, gameId)
  if (recovered.state === 'error')
    return { error: internalErrorMessage('finish-session', recovered.error ?? 'bookkeeping recovery failed') }
  const second = await read()
  if (second.error) return { error: internalErrorMessage('finish-session', second.error) }
  if (second.data?.finish_bookkeeping) return { error: BOOKKEEPING_PENDING_ERROR, conflict: true }
  return {}
}
