import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Serialises `POST /api/games/[code]/start`.
 *
 * The route checks `status = 'waiting'` and, many awaits later, seeds the session and flips the game
 * to `active`. Two overlapping starts (a double-tap, a client retry) both pass that check, so games
 * that seed with a plain insert ended up with their rounds twice and the rest answered the loser
 * with a 500.
 *
 * `claim_game_start` (supabase/migrations/20261203650000_games_start_claim.sql) takes the games row
 * lock, so the locked row decides: the game must still be `waiting`, and only one start may hold the
 * claim at a time. The claim is released when the attempt ends, whatever the outcome; a claim older
 * than the database's TTL is treated as abandoned so a crashed start cannot wedge a lobby.
 *
 * Accepted limits (see the PR): a start that stalls past the TTL can be overtaken and seed a second
 * time, and the activation write is not fenced to the claim.
 */

/** PostgREST / Postgres codes for "the function is not there yet" (a deploy ahead of the migration). */
const FUNCTION_MISSING = new Set(['PGRST202', '42883'])

export type StartClaim = { ok: true; token: string } | { ok: false }

/**
 * Try to claim the start of a waiting game. `ok: false` means another start holds the claim or the
 * game is no longer waiting. A database error other than "function missing" is thrown (the route
 * answers 500) rather than starting unserialised; "function missing" is the one case that proceeds,
 * so a deploy that lands before the migration cannot block hosts from starting.
 */
export async function claimGameStart(supabase: SupabaseClient, gameId: string): Promise<StartClaim> {
  const token = crypto.randomUUID()
  const { data, error } = await supabase.rpc('claim_game_start', { p_game_id: gameId, p_token: token })
  if (error) {
    if (error.code && FUNCTION_MISSING.has(error.code)) return { ok: true, token }
    throw new Error(`claim_game_start failed: ${error.message}`)
  }
  return data === false ? { ok: false } : { ok: true, token }
}

/** Release the claim this start took. Best effort: an unreleased claim expires on its own. */
export async function releaseGameStart(supabase: SupabaseClient, gameId: string, token: string): Promise<void> {
  try {
    await supabase.rpc('release_game_start', { p_game_id: gameId, p_token: token })
  } catch {
    // expires on its own
  }
}
