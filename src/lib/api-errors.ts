/**
 * Turn an unexpected internal/DB failure into a client-safe message.
 *
 * Raw Supabase/Postgres errors can leak schema details — table names, foreign-key
 * constraints, SQL — to anyone hitting the API (e.g. a player saw a
 * `..._describer_player_id_fkey` violation). Log the real error server-side and
 * hand the caller a generic line instead.
 *
 * Use this only for *unexpected* failures. Intentional, user-facing validation
 * messages ("Clue is empty", "It's not your team's turn") are safe and should be
 * returned as-is.
 *
 * `fallback` overrides the generic line when a more specific (but still safe)
 * message fits — e.g. "Failed to fetch from Klipy" for an upstream call.
 */
export const INTERNAL_ERROR_MESSAGE = 'Something went wrong. Please try again.'

export function internalErrorMessage(context: string, error: unknown, fallback = INTERNAL_ERROR_MESSAGE): string {
  console.error(`[${context}]`, error)
  return fallback
}

/**
 * Structured form of {@link internalErrorMessage} for engine functions whose
 * result a route turns into an HTTP status. `internal: true` flags an unexpected
 * failure the route should serialize as 5xx, distinct from a validation error
 * (returned as a plain `{ error }` string) which stays 4xx.
 */
export function internalFailure(context: string, error: unknown, fallback?: string): { error: string; internal: true } {
  return { error: internalErrorMessage(context, error, fallback), internal: true }
}

/**
 * The app is newer than the database: a function the code calls is not installed yet (the image went live before its
 * migration applied, or PostgREST has not reloaded its schema cache). Transient by nature, so the routes answer a
 * retryable 503 with this line instead of a 500 "internal error".
 */
export const DB_UPDATING_MESSAGE = 'The game server is updating. Please try again in a moment.'

/**
 * The RPC `fn` is not installed: PostgREST `PGRST202` (not in the schema cache), or Postgres `42883` whose message names `fn`
 * itself. A deployed RPC can raise `42883` from inside its body (a helper it calls does not resolve); that is a real failure,
 * not an old database, so it stays an internal error.
 */
export function isMissingDbFunction(error: unknown, fn: string): boolean {
  const e = error as { code?: unknown; message?: unknown } | null
  if (e?.code === 'PGRST202') return true
  return e?.code === '42883' && typeof e.message === 'string' && new RegExp(`\\b${fn}\\(`).test(e.message)
}

/** HTTP status for a game-action `error`: a database that is behind the app is a retryable 503, the generic internal message marks a database failure (500), anything else is a validation error (400). */
export function actionErrorStatus(error: string): number {
  if (error === DB_UPDATING_MESSAGE) return 503
  return error === INTERNAL_ERROR_MESSAGE ? 500 : 400
}
