import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'

/**
 * Delete a game's per-game session rows from `tables` (matched by `game_id`), in the
 * given order, and optionally reset any spectators back to active players.
 *
 * Replaces ~12 near-identical `clear*SessionData` bodies and unifies their return type
 * (some returned `{ error?: string }`, others `{ error: string | null }` — both are
 * falsy-checked by callers, so this is behaviour-preserving). EVERY table delete is attempted even when an earlier one failed (a failed
 * message delete must not leave the bans of a finished room behind, which no retry reaches), and the first error is returned, or
 * `{ error: null }` on success. The spectator reset only runs after every delete succeeded.
 */
export async function clearSessionTables(
  supabase: SupabaseClient,
  gameId: string,
  tables: readonly string[],
  opts?: { resetSpectators?: boolean }
): Promise<{ error: string | null }> {
  let firstError: string | null = null
  for (const table of tables) {
    const { error } = await supabase.from(table).delete().eq('game_id', gameId)
    if (error && firstError === null) firstError = internalErrorMessage('session-clear', error)
  }
  if (firstError !== null) return { error: firstError }

  if (opts?.resetSpectators) {
    const { error } = await supabase
      .from('players')
      .update({ spectator: false })
      .eq('game_id', gameId)
      .eq('spectator', true)
      .eq('is_eliminated', false)
    if (error) return { error: internalErrorMessage('session-clear', error) }
  }

  return { error: null }
}
