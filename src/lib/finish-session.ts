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
 * Starts ONE deadline for everything a committed finish does before answering (the finish identity reread and the
 * post-commit bookkeeping attempt, the claim RPC included), so a stalled step never holds the already-committed finish's
 * response. On the deadline nothing is cancelled and nothing is released early: a bookkeeping run keeps going detached (its
 * errors are swallowed), and if the process dies the durable `finish_bookkeeping` marker and its lease expiry leave it for
 * the sweep, exactly as for any failed attempt.
 * ACCEPTED LIMIT: after the deadline the detached run is not awaited by the request, so on a runtime that freezes the
 * process once the response is sent it may only finish via the sweep; a lease-fenced, idempotent takeover (H2) covers it.
 */
function startBudget() {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), FINISH_BOOKKEEPING_WAIT_MS)
  })
  return { expired, stop: () => clearTimeout(timer) }
}

type Bookkeeping = { state: string; error?: string }

async function recoverFinishBookkeeping(
  supabase: SupabaseClient,
  gameId: string,
  expired: Promise<'expired'>
): Promise<Bookkeeping> {
  const attempt: Promise<Bookkeeping> = recoverFinishBookkeepingUnbounded(supabase, gameId).catch((e: unknown) => ({
    state: 'error',
    error: e instanceof Error ? e.message : String(e),
  }))
  const r = await Promise.race([attempt, expired])
  // a response timeout is not a bookkeeping retry: the attempt keeps running detached and may still clear the marker
  return r === 'expired' ? { state: 'timeout' } : r
}

type FinishRpcOutcome = { status?: string; games_flipped?: boolean; reason?: string; finished_at?: string }

function sameInstant(a: string, b: string): boolean {
  const micros = (v: string) => (/\.(\d+)/.exec(v)?.[1] ?? '').padEnd(6, '0').slice(3, 6)
  return !Number.isNaN(Date.parse(a)) && Date.parse(a) === Date.parse(b) && micros(a) === micros(b)
}

/**
 * Whether the game is still the finished round this call committed: `yes` (the reread confirms the finish instant), `no`
 * (a rematch reopened or re-finished it: a delayed retry must not read the NEW round's live rows and write them under the
 * old round's `finished_at`) or `unknown` (the reread failed or found nothing). Only `yes` runs the bookkeeping inline;
 * `no` and `unknown` leave it to the durable marker's sweep (the marker was written in the finish's own transaction and
 * the claim's lease/marker are untouched here, so nothing is stranded). No finish instant to compare keeps the run.
 * Residual window: a replay landing between this check and the fenced write is an accepted limit, closed by the H2 lease /
 * F1 round-generation slices.
 */
async function stillFinishedAt(
  supabase: SupabaseClient,
  gameId: string,
  finishedAt: string | undefined
): Promise<'yes' | 'no' | 'unknown'> {
  if (!finishedAt) return 'yes'
  const { data, error } = await supabase.from('games').select('status, finished_at').eq('id', gameId).maybeSingle()
  if (error || !data) return 'unknown'
  return data.status === 'finished' && !!data.finished_at && sameInstant(finishedAt, data.finished_at) ? 'yes' : 'no'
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
  if (outcome.games_flipped) {
    const budget = startBudget()
    try {
      // one budget covers the identity reread AND the bookkeeping; a reread that stalls, fails or finds nothing means the
      // round cannot be confirmed: acknowledge the committed finish and leave the marker for the sweep
      const confirmed = await Promise.race([
        stillFinishedAt(supabase, gameId, outcome.finished_at).catch(() => 'unknown' as const),
        budget.expired,
      ])
      if (confirmed === 'yes') {
        const bookkeeping = await recoverFinishBookkeeping(supabase, gameId, budget.expired)
        // internalErrorMessage LOGS (console.error) and returns the generic line; the finish itself stays a success and the retained
        // marker is retried by the sweep, so the log is the only trace of a failed attempt: name the game in it.
        if (bookkeeping.error)
          internalErrorMessage(context, `finish bookkeeping for game ${gameId} failed: ${bookkeeping.error}`)
        // a lease-renewal error releases the lease and returns `retry` WITHOUT an error: log that deferral too (the marker stays for the sweep)
        else if (bookkeeping.state === 'timeout')
          internalErrorMessage(
            context,
            `finish bookkeeping for game ${gameId} still running after the ${FINISH_BOOKKEEPING_WAIT_MS}ms response budget; the request stopped waiting (the attempt continues, else the marker is kept for the sweep)`
          )
        else if (bookkeeping.state === 'retry')
          internalErrorMessage(
            context,
            `finish bookkeeping for game ${gameId} deferred (lease renewal failed or a step needs a retry); the marker is kept for the sweep`
          )
      } else if (confirmed === 'expired') {
        internalErrorMessage(
          context,
          `finish bookkeeping for game ${gameId}: the request stopped waiting before the finished round was confirmed; the marker is kept for the sweep`
        )
      } else if (confirmed !== 'no') {
        internalErrorMessage(
          context,
          `finish bookkeeping for game ${gameId} deferred (the finished round could not be confirmed); the marker is kept for the sweep`
        )
      }
    } finally {
      budget.stop()
    }
  }
  return outcome.status === 'finished' ? { won: true } : { won: false, already: true }
}
