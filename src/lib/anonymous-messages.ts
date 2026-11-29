import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'
import type { FinishGameResult } from '@/lib/game-finish'
import { clearSessionTables, wipeFinishedSession } from './session-clear'
import type { Game, Player } from '@/types'
import {
  ANONYMOUS_ROOM_DEFAULT_MAX_PLAYERS,
  ANONYMOUS_ROOM_MAX_PLAYERS,
  ANONYMOUS_ROOM_MIN_PLAYERS,
} from '@/lib/player-limits'
export { ANONYMOUS_ROOM_DEFAULT_MAX_PLAYERS, ANONYMOUS_ROOM_MAX_PLAYERS, ANONYMOUS_ROOM_MIN_PLAYERS }

/** Keep at most this many messages per anonymous room before batch trimming kicks in. */
export const ANONYMOUS_ROOM_MAX_MESSAGES = 1000

/** How many oldest messages to delete per trim pass. */
export const ANONYMOUS_ROOM_TRIM_BATCH = 100

/** Minimum time between trim passes once over the cap. */
export const ANONYMOUS_ROOM_TRIM_INTERVAL_MS = 5 * 60 * 1000

/** Fixed session length for anonymous rooms (15 minutes). */
export const ANONYMOUS_ROOM_SESSION_SECONDS = 15 * 60

/** Lobby size limits for anonymous rooms. */

export function clampAnonymousRoomMaxPlayers(value: number): number {
  return Math.min(ANONYMOUS_ROOM_MAX_PLAYERS, Math.max(ANONYMOUS_ROOM_MIN_PLAYERS, value))
}

export function anonymousRoomMaxPlayers(game: Pick<Game, 'max_players'>): number {
  if (game.max_players == null) return ANONYMOUS_ROOM_DEFAULT_MAX_PLAYERS
  return clampAnonymousRoomMaxPlayers(game.max_players)
}

/** Snapshot length for quoted replies shown in the feed. */
export const ANONYMOUS_REPLY_PREVIEW_MAX = 120

export function truncateReplyPreview(text: string, max = ANONYMOUS_REPLY_PREVIEW_MAX): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max)}…`
}

/** Default mute length when the host bans someone. */
export const ANONYMOUS_ROOM_DEFAULT_BAN_MINUTES = 10

export const ANONYMOUS_ROOM_BAN_MINUTE_OPTIONS = [5, 10, 15, 30] as const

export function isPlayerBanned(bannedUntil: string | null | undefined): boolean {
  if (!bannedUntil) return false
  return new Date(bannedUntil).getTime() > Date.now()
}

export function banSecondsLeft(bannedUntil: string | null | undefined): number {
  if (!bannedUntil) return 0
  return Math.max(0, Math.ceil((new Date(bannedUntil).getTime() - Date.now()) / 1000))
}

export function formatBanCountdown(secondsLeft: number): string {
  const m = Math.floor(secondsLeft / 60)
  const s = secondsLeft % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

// The web app does not wire the `@fateround/shared` alias, so these two stay a copy of
// packages/shared/src/anonymous-messages.ts (used by both mobile helpers). The parity test in
// anonymous-messages-chat.test.ts fails if the copies drift.
/** Players who join after the session starts, or explicitly as watch-only viewers, may not post. */
export function anonymousPlayerCanChat(
  player: Pick<Player, 'joined_at' | 'spectator'>,
  game: Pick<Game, 'status' | 'session_started_at'>
): boolean {
  // An explicit watch-only join is a spectator even in the lobby, so check it first.
  if (player.spectator) return false
  if (game.status === 'waiting') return true
  if (!game.session_started_at) return false
  return new Date(player.joined_at).getTime() < new Date(game.session_started_at).getTime()
}

export function countAnonymousRoomPresence(
  players: Pick<Player, 'joined_at' | 'spectator'>[],
  game: Pick<Game, 'status' | 'session_started_at'>
): { total: number; participants: number; viewers: number } {
  // Waiting rooms hold explicit watch-only viewers too; only other states skip the split.
  if (game.status !== 'active' && game.status !== 'waiting') {
    return { total: players.length, participants: players.length, viewers: 0 }
  }
  let participants = 0
  let viewers = 0
  for (const player of players) {
    if (anonymousPlayerCanChat(player, game)) participants++
    else viewers++
  }
  return { total: players.length, participants, viewers }
}

export function anonymousPlayerCanPost(
  player: Pick<Player, 'joined_at' | 'spectator'>,
  game: Pick<Game, 'status' | 'session_started_at'>,
  bannedUntil?: string | null
): boolean {
  if (isPlayerBanned(bannedUntil)) return false
  return anonymousPlayerCanChat(player, game)
}

export function anonymousSessionExpired(sessionStartedAt: string | null | undefined): boolean {
  if (!sessionStartedAt) return false
  const deadline = new Date(sessionStartedAt).getTime() + ANONYMOUS_ROOM_SESSION_SECONDS * 1000
  return Date.now() >= deadline
}

export function anonymousSessionSecondsLeft(sessionStartedAt: string | null | undefined): number {
  if (!sessionStartedAt) return ANONYMOUS_ROOM_SESSION_SECONDS
  const deadline = new Date(sessionStartedAt).getTime() + ANONYMOUS_ROOM_SESSION_SECONDS * 1000
  return Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
}

export async function trimAnonymousMessagesIfDue(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ trimmed: number }> {
  const { count, error: countError } = await supabase
    .from('anonymous_messages')
    .select('id', { count: 'exact', head: true })
    .eq('game_id', gameId)

  if (countError || !count || count <= ANONYMOUS_ROOM_MAX_MESSAGES) {
    return { trimmed: 0 }
  }

  const { data: game, error: gameError } = await supabase
    .from('games')
    .select('anonymous_messages_trimmed_at')
    .eq('id', gameId)
    .maybeSingle()

  if (gameError) return { trimmed: 0 }

  const lastTrimAt: string | null = game?.anonymous_messages_trimmed_at ?? null
  const lastTrimMs = lastTrimAt ? new Date(lastTrimAt).getTime() : 0

  if (Date.now() - lastTrimMs < ANONYMOUS_ROOM_TRIM_INTERVAL_MS) {
    return { trimmed: 0 }
  }

  // Claim the trim window before deleting: a compare-and-swap on the timestamp we just read.
  // Concurrent callers that passed the checks above all try this update, but only the one
  // that still sees the old value gets a row back and goes on to delete.
  const claimedAt = new Date().toISOString()
  const claimQuery = supabase.from('games').update({ anonymous_messages_trimmed_at: claimedAt }).eq('id', gameId)
  const { data: claimed, error: claimError } = await (
    lastTrimAt
      ? claimQuery.eq('anonymous_messages_trimmed_at', lastTrimAt)
      : claimQuery.is('anonymous_messages_trimmed_at', null)
  ).select('id')

  if (claimError || !claimed?.length) return { trimmed: 0 }

  // If anything below fails, hand the window back so a later call can retry — but only while the
  // row still holds OUR claim. If this trim ran past the interval and another caller has since
  // claimed a newer window, restoring the old value would overwrite theirs.
  // A failed release would leave our claim in place and silence trimming until the interval
  // lapses, so a transient error is retried before giving up (and logged when it persists).
  const releaseClaim = async () => {
    let lastError: unknown = null
    for (let attempt = 0; attempt < 3; attempt++) {
      const { error } = await supabase
        .from('games')
        .update({ anonymous_messages_trimmed_at: lastTrimAt })
        .eq('id', gameId)
        .eq('anonymous_messages_trimmed_at', claimedAt)
      if (!error) return
      lastError = error
    }
    console.error('trimAnonymousMessagesIfDue: could not release the trim claim', gameId, lastError)
  }

  // The threshold is rechecked and the batch deleted in one SQL statement under a row lock, so a
  // message deleted since the count above (e.g. by the host) cannot cause an over-trim.
  const { data: deleted, error: trimError } = await supabase.rpc('trim_anonymous_messages', {
    p_game_id: gameId,
    p_max: ANONYMOUS_ROOM_MAX_MESSAGES,
    p_batch: ANONYMOUS_ROOM_TRIM_BATCH,
  })

  if (trimError || typeof deleted !== 'number') {
    await releaseClaim()
    return { trimmed: 0 }
  }
  if (deleted === 0) {
    await releaseClaim()
    return { trimmed: 0 }
  }

  return { trimmed: deleted }
}

/** Wipe the whole game's messages and bans (Play Again's / a reopen's reset of a game that is being replayed). */
export async function clearAnonymousRoomSessionData(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ error: string | null }> {
  return clearSessionTables(supabase, gameId, ['anonymous_messages', 'anonymous_room_bans'])
}

/**
 * Finish the game row, then wipe the finished session's data. A lost compare-and-set (`won` false) can mean
 * another request already finished it (the wipe is an idempotent retry, so it still runs) or that
 * `onlyIfActive` rejected the flip and the game is still live (its data must survive), so the two are told
 * apart by reading the row. Either way the wipe is bound to the `finished_at` of the finish it follows and decided
 * in the database (see wipeFinishedSession): a stalled request that wakes after Play Again started a new session
 * deletes nothing, and a message accepted just before the finish cannot survive it.
 *
 * A failed clear is reported as `cleanupError`, never as `error`: the game IS finished at this point, and
 * folding the wipe failure into `error` made callers (the idle reaper) treat a completed close as a failure
 * and skip its stamp.
 */
/** The room's status could not be read after its wipe was skipped (a sentinel, never a real games.status). */
const UNKNOWN_STATUS = '__unknown__'

async function finishAndClearSession(
  supabase: SupabaseClient,
  gameId: string,
  onlyIfActive: boolean,
  onlySessionStartedAt?: string | null,
  onlyIfLive = false
): Promise<FinishGameResult> {
  const { markGameFinished } = await import('@/lib/game-finish')
  const {
    error: gameError,
    won,
    finishedAt,
  } = await markGameFinished(supabase, gameId, undefined, {
    onlyIfActive,
    ...(onlySessionStartedAt !== undefined ? { onlySessionStartedAt } : {}),
    ...(onlyIfLive ? { onlyIfLive } : {}),
  })
  if (gameError) return { error: internalErrorMessage('anonymous-messages', gameError), won: false }

  let wipeUpTo = won ? finishedAt : undefined
  if (!won) {
    const { data: current, error: currentError } = await supabase
      .from('games')
      .select('status, finished_at, session_started_at')
      .eq('id', gameId)
      .maybeSingle()
    if (currentError)
      return { error: null, won, cleanupError: internalErrorMessage('anonymous-messages', currentError) }
    if (current?.status !== 'finished' || !current.finished_at) {
      return { error: null, won, cleanupError: null, currentStatus: current?.status ?? null }
    }
    // The caller named the session it saw expire: a finished room that is in a LATER session (replayed and finished
    // again) is not the finish this request lost to, and its wipe is not this request's to run or to report on.
    if (onlySessionStartedAt !== undefined) {
      const ours = onlySessionStartedAt === null ? null : Date.parse(onlySessionStartedAt)
      const theirs = current.session_started_at ? Date.parse(current.session_started_at as string) : null
      if (ours !== theirs) return { error: null, won, cleanupError: null, currentStatus: 'superseded_session' }
    }
    wipeUpTo = current.finished_at as string
  }
  if (!wipeUpTo) return { error: null, won, cleanupError: null }
  const { error: clearError, status: wipeStatus } = await wipeFinishedSession(supabase, gameId, wipeUpTo, 'anonymous')
  if (!clearError && wipeStatus === 'not_current_session') {
    // The finish committed, but the room was reopened before the wipe ran (it deleted nothing): report the room's state
    // as it is now, not as the finish left it.
    const { data: now, error: nowError } = await supabase
      .from('games')
      .select('status, session_started_at')
      .eq('id', gameId)
      .maybeSingle()
    if (nowError) return { error: null, won, cleanupError: null, currentStatus: UNKNOWN_STATUS }
    // ...and a LATER session (another start) is not the one this request saw expire, whatever its status is.
    if (onlySessionStartedAt !== undefined) {
      const ours = onlySessionStartedAt === null ? null : Date.parse(onlySessionStartedAt)
      const theirs = now?.session_started_at ? Date.parse(now.session_started_at as string) : null
      if (ours !== theirs) return { error: null, won, cleanupError: null, currentStatus: 'superseded_session' }
    }
    return { error: null, won, cleanupError: null, currentStatus: now?.status ?? null }
  }
  return { error: null, won, cleanupError: clearError, ...(won ? {} : { currentStatus: 'finished' }) }
}

export async function finishAnonymousRoomSession(
  supabase: SupabaseClient,
  gameId: string,
  {
    onlyIfActive = false,
    onlySessionStartedAt,
    onlyIfLive = false,
  }: {
    onlyIfActive?: boolean
    /** A compare-and-set on a live (waiting or active) game: the admin end, which must not overwrite an earlier finish. */
    onlyIfLive?: boolean
    /** Finish only the session that started at this time (requires onlyIfActive): a restarted room is left alone. */
    onlySessionStartedAt?: string | null
  } = {}
): Promise<FinishGameResult> {
  return finishAndClearSession(supabase, gameId, onlyIfActive, onlySessionStartedAt, onlyIfLive)
}

/** Close a secret message board and wipe inbox data (same retention as anonymous rooms). */
export async function finishSecretMessageBoard(
  supabase: SupabaseClient,
  gameId: string,
  { onlyIfActive = false, onlyIfLive = false }: { onlyIfActive?: boolean; onlyIfLive?: boolean } = {}
): Promise<FinishGameResult> {
  return finishAndClearSession(supabase, gameId, onlyIfActive, undefined, onlyIfLive)
}

/** Clear inbox and reopen a secret message board. */
export async function reopenSecretMessageBoard(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ error: string | null }> {
  const { error: clearError } = await clearAnonymousRoomSessionData(supabase, gameId)
  if (clearError) return { error: clearError }

  const now = new Date().toISOString()
  const { error: gameError } = await supabase
    .from('games')
    .update({
      status: 'active',
      session_started_at: now,
      anonymous_messages_trimmed_at: null,
      // A reopened board is a new session: it carries no finish reason of the previous one (the join guard reads it).
      result_reason: null,
    })
    .eq('id', gameId)

  if (gameError) return { error: internalErrorMessage('anonymous-messages', gameError) }
  return { error: null }
}

export async function finishExpiredAnonymousSession(
  supabase: SupabaseClient,
  game: { id: string; status: string; game_type: string; session_started_at?: string | null }
): Promise<'finished' | 'superseded' | 'error'> {
  // `superseded`: not expired any more (or not ours to finish): the room is not in the state this request saw.
  if (game.status !== 'active') return 'superseded'
  if (!anonymousSessionExpired(game.session_started_at)) return 'superseded'

  // Bound to the session the caller saw expire: a request that stalled while another one finished the expired session
  // and reopened the room must not finish (and wipe) the NEW session. `onlyIfActive` alone cannot tell them apart.
  const { error, cleanupError, won, currentStatus } = await finishAnonymousRoomSession(supabase, game.id, {
    onlyIfActive: true,
    onlySessionStartedAt: game.session_started_at ?? null,
  })
  if (error) return 'error'
  // The session-bound finish lost: another request finished the expired session, and the room may already have been
  // reopened with a NEW session. Only a room that is still finished is reported as finished.
  // The status read after a lost update (or after a skipped wipe) failed: nothing confirms what state the room is in.
  if (!won && currentStatus === undefined) return 'error'
  if (currentStatus !== undefined && currentStatus !== 'finished') {
    return currentStatus === UNKNOWN_STATUS ? 'error' : 'superseded'
  }

  // The room IS finished at this point — only the post-finish message/ban wipe failed,
  // and that cannot un-finish it. Folding it into the return value would report a
  // completed expiry as "not expired", so surface it instead: like every other finish
  // path, a failed cleanup is not retried (nothing revisits a finished game and there
  // is no durable retry queue), so it needs to be loud enough for an operator to
  // re-run the wipe by hand.
  if (cleanupError) {
    console.error(
      `anonymous-messages: cleanup after expired-session finish failed for ${game.id} — not retried`,
      cleanupError
    )
  }

  return 'finished'
}
