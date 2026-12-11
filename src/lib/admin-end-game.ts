import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'
import {
  clearAnonymousRoomSessionData,
  finishAnonymousRoomSession,
  finishSecretMessageBoard,
} from '@/lib/anonymous-messages'
import { clearCodewordsChat, finishCodewordsGame } from '@/lib/codewords'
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
}

/**
 * Bulk-finish a game's active rounds and, for Two Truths, fold each finished round's hidden lie and guesses back
 * into `ttl_metadata` (the bulk update bypasses the normal end-of-round path, so an ended game would otherwise
 * render its last round with no lie highlighted). Idempotent. Not bound in time: the rounds' `started_at` is
 * stamped by the application clock and the finish's `finished_at` by the database clock, so a comparison of the two can
 * exclude the finished session's own rounds (they would stay active and unrevealed forever). A host-left caller binds to the
 * session another way (`completeHostLeftCleanup` checks the locked game row still names its finish).
 *
 * The messages are neutral about the game: callers know whether it is still endable and say what to retry.
 */
async function finishGameRounds(
  supabase: SupabaseClient,
  gameId: string,
  gameType: ReturnType<typeof parseGameType>,
  endedAt: string
): Promise<string | null> {
  const { error } = await supabase
    .from('rounds')
    .update({ status: 'finished', ended_at: endedAt })
    .eq('game_id', gameId)
    .eq('status', 'active')
  if (error) return internalErrorMessage('admin-end-game', error)
  if (isTwoTruthsGame(gameType) && !(await revealFinishedTtlRounds(supabase, gameId))) {
    return 'Could not reveal every Two Truths round'
  }
  return null
}

/**
 * The ONE cleanup of a finished host-left session's leftovers: the Two Truths reveal of the rounds the finish closed (the
 * finishing database statement closes the rounds themselves, so this never closes any; it also repairs a round an earlier administrator end closed whose reveal failed), and the per-feature
 * session data that is deleted rather than kept (Codewords chat; Anonymous Messages messages and bans, which the
 * Secret Message Board shares). `finishedAt` is the `finished_at` the finish wrote, which is also the `ended_at` of the rounds it closed (one clock value in one statement); the reveal reads the rounds that ended or started at or before it, so an earlier-ended round, or one a concurrent administrator end closed later than the finish, is repaired and a replay's rounds (which start and end later) are not touched. The chat, messages and
 * bans are wiped whole, as the finish paths on dev do: those tables carry no session column and their writers stamp the
 * application clock, so a time bound would either keep a late write or compare two clocks. A cleanup that straddles a Play Again
 * can therefore reach the replay's rows (accepted limit, fence PR F1). Idempotent. Runs every step and reports the first failure
 * so a retry can finish the rest.
 */
export async function cleanupFinishedSession(
  supabase: SupabaseClient,
  gameId: string,
  gameType: ReturnType<typeof parseGameType>,
  finishedAt: string
): Promise<string | null> {
  // The rounds are NOT closed here: the finishing database statement already closed them in the finish's own transaction,
  // and a second close from the application would run after the finish was published, so a Play Again + Start in between
  // would have the replay's first round closed with the old finish time (the game id is reused, so `game_id` does not
  // fence it). What remains is the Two Truths reveal, fenced to rounds that ended or started at or before that finish (`ended_at <= finished_at or started_at <= finished_at`).
  let roundsError: string | null = null
  if (isTwoTruthsGame(gameType) && !(await revealFinishedTtlRounds(supabase, gameId, finishedAt))) {
    roundsError = 'Could not reveal every Two Truths round'
  }
  let wipeError: string | null = null
  if (isCodewordsGame(gameType)) {
    wipeError = (await clearCodewordsChat(supabase, gameId)).error
  } else if (isAnonymousMessagesGame(gameType) || isSecretMessageGame(gameType)) {
    wipeError = (await clearAnonymousRoomSessionData(supabase, gameId)).error
  }
  return roundsError ?? wipeError
}

/** Two timestamptz renderings of the same instant (millisecond value and any sub-millisecond digits both equal). */
function sameInstant(a: string, b: string): boolean {
  const ms = (v: string) => Date.parse(v)
  const micros = (v: string) => (/\.(\d+)/.exec(v)?.[1] ?? '').padEnd(6, '0').slice(3, 6)
  return !Number.isNaN(ms(a)) && ms(a) === ms(b) && micros(a) === micros(b)
}

/**
 * True while the game is still the finished session that `finishedAt` names (no Play Again has reopened or re-finished it since),
 * false when it is confirmed to be something else, and null when the game could not be read (neither is then established).
 */
export async function isFinishedAt(
  supabase: SupabaseClient,
  gameId: string,
  finishedAt: string
): Promise<boolean | null> {
  const { data, error } = await supabase.from('games').select('status, finished_at').eq('id', gameId).maybeSingle()
  if (error) return null
  return data?.status === 'finished' && !!data.finished_at && sameInstant(finishedAt, data.finished_at)
}

/**
 * Finish the leftovers of a host-left finish (see `end_game_if_host_alone` / `settle_host_leave`). Does nothing unless the game is
 * currently a finished session that was ended by a host leaving, and runs the shared cleanup (the Two Truths reveal of the finish's own rounds, and the
 * per-feature session wipe, bound to the finish the locked game row still names), so a Play Again game under the same id (status no longer
 * `finished`) is never touched, and it never closes a round (a replay's first round is not the finish's to close). Called only by the request that committed (or settled) the finish; nothing re-runs it on a later leave
 * of the retained host seat, except Two Truths' reveal. The rounds themselves are closed by the finishing database statement (same transaction), so this step is
 * an idempotent no-op for them; what a failure can still leave is the per-feature session wipe (Codewords chat, Anonymous Messages), logged and not retried (accepted limit, as on dev).
 */
export async function completeHostLeftCleanup(
  supabase: SupabaseClient,
  gameId: string,
  expectedFinishedAt: string | null
): Promise<{ finished: boolean; error: string | null }> {
  const { data: game, error } = await supabase
    .from('games')
    .select('status, game_type, result_reason, finished_at')
    .eq('id', gameId)
    .maybeSingle()
  if (error) return { finished: false, error: internalErrorMessage('admin-end-game', error) }
  if (game?.status !== 'finished') return { finished: false, error: null }
  if (game.result_reason !== 'host_ended' || !game.finished_at) return { finished: true, error: null }
  // The locked row decides, not the caller's earlier read: only the finish this caller observed or committed is its to
  // clean up. A Play Again followed by another host-ended finish in between is another session's, and the stale caller
  // must not close its rounds or wipe its chat (the new finish's own request cleans up after it). No observed identity
  // means nothing proves the finish is this caller's, so nothing is touched.
  if (!expectedFinishedAt || !sameInstant(expectedFinishedAt, game.finished_at)) return { finished: true, error: null }
  return {
    finished: true,
    error: await cleanupFinishedSession(supabase, gameId, parseGameType(game.game_type), game.finished_at),
  }
}

export async function adminEndGame(
  supabase: SupabaseClient,
  game: AdminGameToEnd,
  { onlyIfActive = false }: AdminEndGameOptions = {}
): Promise<FinishGameResult> {
  if (game.status !== 'active' && game.status !== 'waiting') {
    return { error: 'Only waiting or active games can be ended', won: false }
  }

  const gameId = game.id
  const now = new Date().toISOString()

  const gameType = parseGameType(game.game_type)
  // Rounds first: a failure here (or a Two Truths reveal that could not be written) leaves the game endable,
  // whereas finishing the game makes this function reject every retry and the round keeps no lie_index forever.
  const roundsError = await finishGameRounds(supabase, gameId, gameType, now)
  if (roundsError) return { error: `${roundsError} — game left endable; retry.`, won: false }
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
