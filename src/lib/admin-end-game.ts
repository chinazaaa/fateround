import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'
import { finishAnonymousRoomSession, finishSecretMessageBoard } from '@/lib/anonymous-messages'
import { finishCodewordsGame } from '@/lib/codewords'
import { markGameFinished, type FinishGameResult } from '@/lib/game-finish'
import {
  isAnonymousMessagesGame,
  isCodewordsGame,
  isSecretMessageGame,
  isTwoTruthsGame,
  isWordRushGame,
  parseGameType,
} from '@/lib/game-types'
import { revealFinishedTtlRounds } from '@/lib/two-truths-advance'

export type AdminGameToEnd = {
  id: string
  status: string
  game_type: string
}

export function staleGameCutoffIso(olderThanHours: number): string {
  const cutoff = new Date()
  cutoff.setTime(cutoff.getTime() - olderThanHours * 60 * 60 * 1000)
  return cutoff.toISOString()
}

/**
 * The admin kill-switch: force a waiting or active game to finished.
 *
 * Rounds are bulk-updated to 'finished' WITHOUT going through each game's normal end-of-round
 * path, so anything that path would have written has to be done here too. For Two Truths that is
 * the reveal: `revealFinishedTtlRounds` folds each round's hidden lie and its guesses back into
 * `ttl_metadata`, and this refuses to finish the game if any of that could not be written —
 * because the guard above rejects a game that is already finished, so a failed reveal would be
 * unrecoverable rather than retryable.
 */
export type AdminEndGameOptions = {
  /**
   * Make the active→finished flip a compare-and-set so only one caller runs the
   * award/tournament side effects. Pass it from any path where two requests can
   * pick the same game concurrently — the idle reaper's cron route has no
   * in-flight guard, so an ops curl overlapping a timer fire would otherwise
   * award room points and resolve the tournament match twice for one game.
   * Defaults to false, preserving every existing caller's behaviour.
   */
  onlyIfActive?: boolean
  /**
   * With `onlyIfActive`, also bind the flip to the round the caller read (the plain-update path only): a round that finished and
   * was replayed under the same game id since the read is not ended. `null` matches only a game whose session_started_at is null.
   */
  onlySessionStartedAt?: string | null
}

export async function adminEndGame(
  supabase: SupabaseClient,
  game: AdminGameToEnd,
  { onlyIfActive = false, onlySessionStartedAt }: AdminEndGameOptions = {}
): Promise<FinishGameResult> {
  if (game.status !== 'active' && game.status !== 'waiting') {
    return { error: 'Only waiting or active games can be ended', won: false }
  }

  const gameId = game.id
  const now = new Date().toISOString()

  // A caller that bound the flip to the round it read must not touch THAT round's neighbours either: the rounds update below
  // is not covered by the games-row guard, so a request that resumed after a replay started a new session would finish the new
  // round's active question first and only then lose the flip. Re-read the round and stop before writing anything when it moved.
  // (The check and the update are separate statements, so a replay landing between them is an accepted limit: it needs a
  // Play Again plus a new round inside that gap, and the flip guard below still leaves the new game row untouched.)
  if (onlyIfActive && onlySessionStartedAt !== undefined) {
    const { data: current, error: currentError } = await supabase
      .from('games')
      .select('status, session_started_at')
      .eq('id', gameId)
      .maybeSingle()
    if (currentError) return { error: internalErrorMessage('admin-end-game', currentError), won: false }
    if (!current || current.status !== 'active' || (current.session_started_at ?? null) !== onlySessionStartedAt)
      return { error: null, won: false }
  }

  const { error: roundError } = await supabase
    .from('rounds')
    .update({ status: 'finished', ended_at: now })
    .eq('game_id', gameId)
    .eq('status', 'active')

  if (roundError) return { error: internalErrorMessage('admin-end-game', roundError), won: false }

  const gameType = parseGameType(game.game_type)
  // The bulk round update above finishes rounds without going through the Two Truths reveal,
  // so fold each finished round's lie back into its metadata — otherwise an admin-ended game
  // renders its last round with no lie highlighted.
  if (isTwoTruthsGame(gameType)) {
    // Bail before the game is marked finished if any reveal could not be written. The rounds are
    // already 'finished' at this point, but revealFinishedTtlRounds picks those up again, so a
    // retry recovers — whereas finishing the game makes this function reject every retry and the
    // round keeps no lie_index forever.
    const revealed = await revealFinishedTtlRounds(supabase, gameId)
    if (!revealed) {
      return { error: 'Could not reveal every Two Truths round — game left endable; retry.', won: false }
    }
  }
  if (isAnonymousMessagesGame(gameType)) {
    return finishAnonymousRoomSession(supabase, gameId, { onlyIfActive })
  }
  if (isSecretMessageGame(gameType)) {
    return finishSecretMessageBoard(supabase, gameId, { onlyIfActive })
  }
  if (isCodewordsGame(gameType)) {
    return finishCodewordsGame(supabase, gameId, { onlyIfActive })
  }

  // Word Rush's Play Again deletes the rows the post-finish bookkeeping reads, so its bookkeeping is made
  // durable and recoverable (see markGameFinished's `trackBookkeeping`) on this path too.
  const { error, won } = await markGameFinished(supabase, gameId, now, {
    onlyIfActive,
    ...(onlyIfActive && onlySessionStartedAt !== undefined ? { onlySessionStartedAt } : {}),
    trackBookkeeping: isWordRushGame(gameType),
  })
  if (error) return { error: internalErrorMessage('admin-end-game', error), won: false }

  // Lost the compare-and-set: another request already finished this game, so it is
  // not ours to label. Stamping anyway would write `admin_ended` over a game someone
  // else finished for a different reason (the `is(null)` guard only helps if the
  // winner already got its own stamp in). Not an error — just nothing left to do.
  if (!won) return { error: null, won: false }

  // Tag the abort reason so the trophy/coin award pass knows to skip counter
  // and streak credit for this finish (src/lib/trophies/award.ts — ABORT_REASONS).
  // Best-effort: the game is already finished; a missing tag only weakens the
  // farming gate for this one row, it doesn't corrupt anything.
  const { error: reasonError } = await supabase
    .from('games')
    .update({ result_reason: 'admin_ended' })
    .eq('id', gameId)
    .is('result_reason', null)
  if (reasonError) console.error(`admin-end-game: result_reason update failed for ${gameId}`, reasonError)
  return { error: null, won: true }
}

export async function countStaleOpenGames(
  supabase: SupabaseClient,
  olderThanHours: number
): Promise<{ count: number; error: string | null }> {
  const cutoff = staleGameCutoffIso(olderThanHours)
  const { count, error } = await supabase
    .from('games')
    .select('id', { count: 'exact', head: true })
    .in('status', ['waiting', 'active'])
    .lt('created_at', cutoff)

  if (error) return { count: 0, error: internalErrorMessage('admin-end-game', error) }
  return { count: count ?? 0, error: null }
}

export async function fetchStaleOpenGames(
  supabase: SupabaseClient,
  olderThanHours: number
): Promise<{ games: AdminGameToEnd[]; error: string | null }> {
  const cutoff = staleGameCutoffIso(olderThanHours)
  const games: AdminGameToEnd[] = []
  const pageSize = 1000
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('games')
      .select('id, status, game_type')
      .in('status', ['waiting', 'active'])
      .lt('created_at', cutoff)
      .order('created_at', { ascending: true })
      .range(offset, offset + pageSize - 1)

    if (error) return { games: [], error: internalErrorMessage('admin-end-game', error) }

    const batch = data ?? []
    games.push(...batch)
    if (batch.length < pageSize) break
    offset += pageSize
  }

  return { games, error: null }
}

export async function closeStaleOpenGames(
  supabase: SupabaseClient,
  olderThanHours: number
): Promise<{ closed: number; failed: number; errors: string[] }> {
  const { games, error } = await fetchStaleOpenGames(supabase, olderThanHours)
  if (error) return { closed: 0, failed: 0, errors: [error] }

  let closed = 0
  let failed = 0
  const errors: string[] = []

  for (const game of games) {
    const result = await adminEndGame(supabase, game)
    if (result.error) {
      failed += 1
      if (errors.length < 5) {
        errors.push(`${game.id}: ${result.error}`)
      }
    } else {
      // A failed post-finish cleanup does not un-close the game, so it counts as
      // closed — but it is not retried anywhere (no later pass revisits a finished
      // game), so log it loudly enough for an operator to clean up by hand.
      if (result.cleanupError) {
        console.error(`close-stale: cleanup after finish failed for ${game.id} — not retried`, result.cleanupError)
      }
      closed += 1
    }
  }

  return { closed, failed, errors }
}
