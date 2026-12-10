import type { SupabaseClient } from '@supabase/supabase-js'
import { DB_UPDATING_MESSAGE, internalErrorMessage, isMissingDbFunction } from '@/lib/api-errors'
import { recoverFinishBookkeeping as recoverFinishBookkeepingUnbounded } from '@/lib/game-finish'

/**
 * Outcome of finishing a round through its transactional database function (`finish_uno_session`).
 *
 * - `won`      this call finished the round (session, hands, series points and the games row, atomically).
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

/** How long a committed finish waits for its post-commit bookkeeping (the claim RPC included) before answering. */
export const FINISH_BOOKKEEPING_WAIT_MS = 8000

/**
 * The post-commit bookkeeping attempt with a deadline, so a stalled `claim_finish_bookkeeping` (or a slow step) never holds
 * the already-committed finish's response. On the deadline the run is NOT cancelled and nothing is released early: it keeps
 * going detached (its errors are swallowed here), and if the process dies the durable `finish_bookkeeping` marker and its
 * lease expiry leave it for the sweep, exactly as for any failed attempt. Reported as `retry` (the marker is kept).
 * ACCEPTED LIMIT: after the deadline the detached run is not awaited by the request, so on a runtime that freezes the
 * process once the response is sent it may only finish via the sweep; a lease-fenced, idempotent takeover (H2) covers it.
 */
async function recoverFinishBookkeeping(supabase: SupabaseClient, gameId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const attempt = recoverFinishBookkeepingUnbounded(supabase, gameId).catch((e: unknown) => ({
    state: 'error' as const,
    error: e instanceof Error ? e.message : String(e),
  }))
  const deadline = new Promise<{ state: 'retry'; error?: undefined }>((resolve) => {
    timer = setTimeout(() => resolve({ state: 'retry' }), FINISH_BOOKKEEPING_WAIT_MS)
  })
  try {
    return await Promise.race([attempt, deadline])
  } finally {
    clearTimeout(timer)
  }
}

type FinishRpcOutcome = { status?: string; games_flipped?: boolean; reason?: string; finished_at?: string }

function sameInstant(a: string, b: string): boolean {
  const micros = (v: string) => (/\.(\d+)/.exec(v)?.[1] ?? '').padEnd(6, '0').slice(3, 6)
  return !Number.isNaN(Date.parse(a)) && Date.parse(a) === Date.parse(b) && micros(a) === micros(b)
}

/**
 * False only when the game is provably no longer the finished round this call committed (a rematch reopened or
 * re-finished it): a delayed retry must not read the NEW round's live rows and write them under the old round's
 * `finished_at`; the newer round owns its own bookkeeping. Fail-safe: no finish instant to compare, or a failed
 * read, keeps the run (dev behaviour). Residual window: a replay landing between this check and the fenced write is
 * an accepted limit, closed by the H2 lease / F1 round-generation slices.
 */
async function stillFinishedAt(supabase: SupabaseClient, gameId: string, finishedAt?: string): Promise<boolean> {
  if (!finishedAt) return true
  const { data, error } = await supabase.from('games').select('status, finished_at').eq('id', gameId).maybeSingle()
  if (error || !data) return true
  return data.status === 'finished' && !!data.finished_at && sameInstant(finishedAt, data.finished_at)
}

/**
 * Call a finish function and map its jsonb outcome. When the call flipped the games row, the durable
 * `finish_bookkeeping` marker it wrote in the same transaction is claimed and the post-finish bookkeeping (room
 * points, round facts, tournament work) runs; a failure there is not a failed finish (the marker is swept later).
 */
export async function callFinishRpc(
  supabase: SupabaseClient,
  rpc: 'finish_uno_session',
  args: Record<string, unknown>,
  context: 'uno',
  gameId: string
): Promise<FinishResult> {
  const { data, error } = await supabase.rpc(rpc, args)
  if (error) {
    if (isMissingDbFunction(error, rpc)) {
      internalErrorMessage(context, `${rpc} is not installed yet: ${error.message}`)
      return { won: false, error: DB_UPDATING_MESSAGE }
    }
    return { won: false, error: internalErrorMessage(context, error) }
  }
  const outcome = (data ?? {}) as FinishRpcOutcome
  // `round`: the finish was decided about another round (a rematch); distinct from a stale version.
  if (outcome.status === 'lost')
    return outcome.reason === 'round' ? { won: false, roundMismatch: true } : { won: false }
  // the session that supplied the version is gone (Play Again cleared it) or Play Again reopened the lobby (`waiting`) under
  // a session it left in place: the round was reset, a lost claim (as in persistSession), not a server error
  if (outcome.status === 'invalid' && (outcome.reason === 'session_missing' || outcome.reason === 'game_waiting'))
    return { won: false }
  if (outcome.status !== 'finished' && outcome.status !== 'already_finished') {
    return {
      won: false,
      error: internalErrorMessage(context, `${rpc} rejected the call: ${outcome.reason ?? outcome.status}`),
    }
  }
  if (outcome.games_flipped && (await stillFinishedAt(supabase, gameId, outcome.finished_at))) {
    const bookkeeping = await recoverFinishBookkeeping(supabase, gameId)
    // internalErrorMessage LOGS (console.error) and returns the generic line; the finish itself stays a success and the retained
    // marker is retried by the sweep, so the log is the only trace of a failed attempt: name the game in it.
    if (bookkeeping.error)
      internalErrorMessage(context, `finish bookkeeping for game ${gameId} failed: ${bookkeeping.error}`)
    // a lease-renewal error releases the lease and returns `retry` WITHOUT an error: log that deferral too (the marker stays for the sweep)
    else if (bookkeeping.state === 'retry')
      internalErrorMessage(
        context,
        `finish bookkeeping for game ${gameId} deferred (lease renewal failed or a step needs a retry); the marker is kept for the sweep`
      )
  }
  return outcome.status === 'finished' ? { won: true } : { won: false, already: true }
}
