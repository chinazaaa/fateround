import type { SupabaseClient } from '@supabase/supabase-js'
import { DB_UPDATING_MESSAGE, internalErrorMessage, isMissingDbFunction } from '@/lib/api-errors'
import { callFinishRpc, roundPayload, type FinishResult, type FinishRound } from '@/lib/finish-session'
import { markGameFinished } from '@/lib/game-finish'
import { SCRABBLE_RACK_SIZE } from '@/lib/scrabble-constants'
import {
  currentTurnPlayerId,
  emptyScrabbleBoard,
  isScrabbleResultsPhase,
  scorePlacement,
  tileScore,
  withPlacedTiles,
} from '@/lib/scrabble-board'
import { isValidScrabbleWord } from '@/lib/scrabble-dictionaries'
import { SCRABBLE_DEFAULT_DICTIONARY } from '@/lib/scrabble-dictionary-meta'
import { tileSetForDictionary } from '@/lib/scrabble-rulesets'
import type { Game, ScrabblePlacedTile, ScrabblePlayerState, ScrabbleSession } from '@/types'
import { SCRABBLE_MAX_PLAYERS, SCRABBLE_MIN_PLAYERS } from '@/lib/player-limits'
export { SCRABBLE_MAX_PLAYERS, SCRABBLE_MIN_PLAYERS }

/** Allowed per-turn timer values in seconds (0 = no timer). */
export const SCRABBLE_TIMER_OPTIONS = [0, 60, 120, 180, 300] as const

/** Clamp a requested per-turn timer to an allowed value; defaults to off. */
export function clampScrabbleTimer(value: unknown): number {
  const n = Number(value)
  return (SCRABBLE_TIMER_OPTIONS as readonly number[]).includes(n) ? n : 0
}

// ── Chess-clock mode (per-player time bank) ───────────────────────────────────
// An alternative to the per-turn timer: each player gets a fixed budget that only
// counts down while it's their turn. A player whose bank hits zero "flags out" —
// they can spectate but their seat is skipped. The game ends when every remaining
// player has flagged out (highest final score wins, standard rack penalty applied).

export type ScrabbleClockMode = 'standard' | 'chess'

/** Per-player time-bank options for chess-clock mode, in seconds (3–30 minutes). */
export const SCRABBLE_CLOCK_OPTIONS = [180, 300, 600, 900, 1200, 1800] as const
export const SCRABBLE_DEFAULT_CLOCK_SECONDS = 600

export function parseScrabbleClockMode(value: unknown): ScrabbleClockMode {
  return value === 'chess' ? 'chess' : 'standard'
}

/** Clamp a requested per-player bank to an allowed value; defaults to 10 minutes. */
export function clampScrabbleClockSeconds(value: unknown): number {
  const n = Number(value)
  return (SCRABBLE_CLOCK_OPTIONS as readonly number[]).includes(n) ? n : SCRABBLE_DEFAULT_CLOCK_SECONDS
}

/** mm:ss for a remaining time bank (rounds up, never negative). */
export function formatScrabbleClock(totalSeconds: number): string {
  const s = Math.max(0, Math.ceil(totalSeconds))
  const m = Math.floor(s / 60)
  return `${m}:${(s % 60).toString().padStart(2, '0')}`
}

// ── Whole-game session timer (so a game can't run for hours) ──────────────────

/** Whole-game length options in seconds. 0 = no limit. */
export const SCRABBLE_GAME_DURATION_OPTIONS = [0, 600, 900, 1800, 3600, 5400, 7200] as const
/** How much time the host can add mid-game (seconds). */
export const SCRABBLE_GAME_TIME_EXTENSION_OPTIONS = [600, 900, 1800] as const
export const SCRABBLE_MAX_GAME_DURATION_SECONDS = 14_400

export function clampScrabbleGameDuration(raw: unknown): number {
  const n = Number(raw ?? 0)
  return (SCRABBLE_GAME_DURATION_OPTIONS as readonly number[]).includes(n) ? n : 0
}

export function clampScrabbleTimeExtension(raw: unknown): number {
  const n = Number(raw ?? 0)
  return (SCRABBLE_GAME_TIME_EXTENSION_OPTIONS as readonly number[]).includes(n) ? n : 0
}

export function formatScrabbleGameDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return 'No limit'
  if (seconds % 3600 === 0) return `${seconds / 3600} hour${seconds / 3600 === 1 ? '' : 's'}`
  return `${Math.round(seconds / 60)} minutes`
}

export function scrabbleGameSessionExpired(
  sessionStartedAt: string | null | undefined,
  durationSeconds: number | null | undefined
): boolean {
  if (!durationSeconds || durationSeconds <= 0) return false
  if (!sessionStartedAt) return false
  const elapsed = (Date.now() - new Date(sessionStartedAt).getTime()) / 1000
  return elapsed >= durationSeconds
}

/** Finalize a scrabble game now: tally final scores (rack penalties applied, as at
 *  a normal game end), pick the winner by score, and finish the session + game in ONE
 *  database transaction (see finish_scrabble_session). Shared by the time-limit auto-end
 *  and the host's early-end so both produce a proper winner and final scores. `reason`
 *  prefixes the status message. */
async function finalizeScrabbleSession(
  supabase: SupabaseClient,
  gameId: string,
  reason: string,
  round?: FinishRound
): Promise<{ error: string | null; skipped?: boolean }> {
  const { session, error: loadError } = await loadSession(supabase, gameId)
  if (loadError) return { error: loadError }
  if (!session) return { error: 'Session not found' }
  // The round this call decided about (read WITH the session it claims): a competing finish is only acknowledged below when
  // the reread still names this same round.
  const claimedRound = await loadRoundIdentity(supabase, gameId)
  if (claimedRound.error) return { error: claimedRound.error }

  let finished: FinishResult
  if (session.phase === 'finished') {
    // Already finished: the function never re-tallies, it only completes the games-row flip (repair path).
    finished = await finishScrabbleRound(supabase, gameId, session, { patch: {}, round })
  } else {
    const { data: statesRaw, error: statesError } = await supabase
      .from('scrabble_player_state')
      .select('*')
      .eq('game_id', gameId)
    // A failed read (or no seated player) must never be finalized: with no players the round would be published
    // with no winner, and a retry sees a finished session and never recalculates.
    if (statesError) return { error: internalErrorMessage('scrabble', statesError) }
    const states = seatedStates(session, (statesRaw ?? []) as ScrabblePlayerState[])
    if (states.length === 0) {
      // No seated player: an error ONLY for this same live round. If the round changed meanwhile (another request finished it and
      // the lobby reopened, its seats left), the decision no longer applies: skipped, not a server error.
      const nowRound = await loadRoundIdentity(supabase, gameId)
      if (nowRound.error) return { error: nowRound.error }
      const { session: after, error: afterError } = await loadSession(supabase, gameId)
      if (afterError) return { error: afterError }
      // the round the caller's DECISION was made about (`round`) must still be the live one: claimedRound was read just now, so
      // it alone would compare a replaced round with itself
      const authorizedRound =
        (round?.sessionsPlayed === undefined || round.sessionsPlayed === nowRound.sessionsPlayed) &&
        (round?.sessionStartedAt === undefined || round.sessionStartedAt === nowRound.startedAt)
      const sameRound =
        authorizedRound &&
        nowRound.sessionsPlayed === claimedRound.sessionsPlayed &&
        nowRound.startedAt === claimedRound.startedAt &&
        after?.phase === 'playing' &&
        after.updated_at === session.updated_at
      if (!sameRound) return { error: null, skipped: true }
      return { error: internalErrorMessage('scrabble', 'no seated players to finalize') }
    }
    const { data: playersRaw } = await supabase.from('players').select('id,name').eq('game_id', gameId)
    const names = new Map((playersRaw ?? []).map((p) => [p.id as string, p.name as string]))

    const settings = await loadScrabbleSettings(supabase, gameId)
    if (settings.error) return { error: settings.error }
    const tileSet = tileSetForDictionary(settings.dictionaryId)
    const result = finalizeScores(states, names, null, tileSet.values)
    finished = await finishScrabbleRound(supabase, gameId, session, {
      patch: {
        winner_player_id: result.winnerPlayerId,
        is_tie: result.isTie,
        status_message: `${reason} ${result.statusMessage}`,
      },
      states: scoreWrites(states, result.finalScores),
      round,
    })
  }
  if (finished.error) return { error: finished.error }
  if (finished.won) return { error: null }
  // This request repaired the finished session and PUBLISHED it (its own games flip, same round: the function compared the round
  // identity first): the host's finish happened, whatever Play Again does next. (Not a successful play / pass / exchange: those read `won`.)
  if (finished.already && finished.published) return { error: null }
  // The finish was decided about another round (a rematch happened): never read the retained finished session of
  // the earlier round as "someone finished it".
  if (finished.roundMismatch) return { error: null, skipped: true }
  // Not this call's own finish (lost claim, or the session was already finished). Success is only reported for a round whose RESULT
  // is published: the session of the SAME round is finished AND its games row is finished (same round identity, same finished_at).
  // A session that is finished while the games row is still active (a leave wrote the session and has not published the game yet,
  // or its publication failed) is not a finished game: skipped (the route answers 409), nothing is claimed. If the round is still
  // running, a play / pass moved the session first; if the round differs (a rematch was started, even finished, meanwhile) or cannot
  // be confirmed, this request did not end its round: skipped.
  const { session: after, error: rereadError } = await loadSession(supabase, gameId)
  if (rereadError) return { error: rereadError }
  if (after?.phase !== 'finished') return { error: null, skipped: true }
  const nowRound = await loadRoundIdentity(supabase, gameId)
  if (nowRound.error) return { error: nowRound.error }
  const same =
    nowRound.sessionsPlayed === claimedRound.sessionsPlayed &&
    nowRound.startedAt === claimedRound.startedAt &&
    nowRound.status === 'finished' &&
    nowRound.finishedAt !== null &&
    (claimedRound.finishedAt === null || claimedRound.finishedAt === nowRound.finishedAt)
  return same ? { error: null } : { error: null, skipped: true }
}

/** The identity of the round currently in the games row (`sessions_played` + `session_started_at`) and its publication
 *  (`status` + `finished_at`). */
async function loadRoundIdentity(
  supabase: SupabaseClient,
  gameId: string
): Promise<{
  error?: string
  sessionsPlayed: number | null
  startedAt: string | null
  status: string | null
  finishedAt: string | null
}> {
  const { data, error } = await supabase
    .from('games')
    .select('sessions_played, session_started_at, status, finished_at')
    .eq('id', gameId)
    .maybeSingle()
  return {
    error: error ? internalErrorMessage('scrabble', error) : undefined,
    sessionsPlayed: (data?.sessions_played as number | null | undefined) ?? null,
    startedAt: (data?.session_started_at as string | null | undefined) ?? null,
    status: (data?.status as string | null | undefined) ?? null,
    finishedAt: (data?.finished_at as string | null | undefined) ?? null,
  }
}

/** End the game now because the session clock ran out. */
async function finishScrabbleByTimeLimit(
  supabase: SupabaseClient,
  gameId: string,
  round: FinishRound
): Promise<{ error: string | null; skipped?: boolean }> {
  return finalizeScrabbleSession(supabase, gameId, "Time's up!", round)
}

/** End the game now because the host chose to end it early. Tallies final scores
 *  and picks a winner, same as a natural game end. */
export async function finishScrabbleGameEarly(
  supabase: SupabaseClient,
  gameId: string,
  // The round the host's request was authorized against (from the authenticated game snapshot).
  round?: FinishRound
): Promise<{ error: string | null; skipped?: boolean }> {
  return finalizeScrabbleSession(supabase, gameId, 'Host ended the game.', round)
}

export async function finishExpiredScrabbleGame(
  supabase: SupabaseClient,
  game: Pick<Game, 'id' | 'status' | 'session_started_at' | 'game_duration_seconds'> & {
    sessions_played?: number | null
  }
): Promise<{ finished: boolean; error?: string }> {
  if (game.status !== 'active') return { finished: false }
  if (!scrabbleGameSessionExpired(game.session_started_at, game.game_duration_seconds)) return { finished: false }
  // The expiry was decided from THIS snapshot: the finish applies only to that round (a rematch after the snapshot
  // is a different round and answers `lost`).
  const { error, skipped } = await finishScrabbleByTimeLimit(supabase, game.id, {
    sessionStartedAt: game.session_started_at ?? null,
    sessionsPlayed: game.sessions_played ?? undefined,
    // An extension changes the limit but not the round: the finish must lose when the limit moved after this decision.
    gameDurationSeconds: game.game_duration_seconds ?? null,
  })
  if (error) return { finished: false, error }
  // `skipped`: a normal play / pass won the claim and the round is still running: not finished, not an error.
  return { finished: !skipped }
}

export async function extendScrabbleGameDuration(
  supabase: SupabaseClient,
  gameId: string,
  extensionSeconds: number
): Promise<{ error?: string; newDurationSeconds?: number }> {
  const seconds = clampScrabbleTimeExtension(extensionSeconds)
  if (seconds <= 0) return { error: 'Invalid extension' }

  const { data: game } = await supabase
    .from('games')
    .select('id, status, game_duration_seconds')
    .eq('id', gameId)
    .maybeSingle()
  if (!game) return { error: 'Game not found' }
  if (game.status !== 'active') return { error: 'Game not active' }

  const current = (game.game_duration_seconds as number | null) ?? 0
  if (current <= 0) return { error: 'This game has no time limit to extend' }

  const next = current + seconds
  if (next > SCRABBLE_MAX_GAME_DURATION_SECONDS) {
    return { error: `Total game time cannot exceed ${formatScrabbleGameDuration(SCRABBLE_MAX_GAME_DURATION_SECONDS)}` }
  }

  const { error: gameError } = await supabase.from('games').update({ game_duration_seconds: next }).eq('id', gameId)
  if (gameError) return { error: internalErrorMessage('scrabble', gameError) }

  // CAS the cosmetic status bump so it can't clobber a session that finished
  // concurrently (and resurrect a stale "game continues" message).
  const { session } = await loadSession(supabase, gameId)
  if (session && session.phase !== 'finished') {
    await persistSession(
      supabase,
      gameId,
      { status_message: `Host added ${formatScrabbleGameDuration(seconds)} — game continues.` },
      session.updated_at
    )
  }

  return { newDurationSeconds: next }
}

// Re-export the client-safe turn helpers so callers can grab everything from one place.
export { currentTurnPlayerId, isScrabbleResultsPhase }

// ---------------------------------------------------------------------------
// Dictionary
// ---------------------------------------------------------------------------

// Word validation now lives in the server-only ./scrabble-dictionaries module so
// each game can pick its own word list. Re-exported here for existing callers.
export { isValidScrabbleWord }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function shuffle<T>(items: T[]): T[] {
  const next = [...items]
  for (let i = next.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[next[i], next[j]] = [next[j], next[i]]
  }
  return next
}

/** A fresh, shuffled tile bag for the given edition's distribution. '?' is a blank. */
function freshBag(distribution: Record<string, number>): string[] {
  const bag: string[] = []
  for (const [letter, count] of Object.entries(distribution)) {
    for (let i = 0; i < count; i += 1) bag.push(letter)
  }
  return shuffle(bag)
}

/** Total point value of the tiles left on a rack ('?' blanks score 0). */
function rackValue(rack: string[], values: Record<string, number>): number {
  return rack.reduce((sum, t) => sum + tileScore(t, t === '?', values), 0)
}

/**
 * A patch that moves the turn on carries the next turn's timing (a standard deadline string, or a chess `turn_started_at`). That
 * timing is NOT sent: the database stamps it when the move commits (`p_start_turn_clock`). Patches that clear the timing
 * (null) or do not mention it are sent as they are.
 */
function splitTurnClock<T extends Record<string, unknown>>(patch: T): { patch: T; startTurnClock: boolean } {
  // the presence of either timing key (even a null deadline of an untimed room) marks a turn HANDOFF, whatever timer value was read
  const startTurnClock = patch.turn_deadline_at !== undefined || patch.turn_started_at !== undefined
  if (!startTurnClock) return { patch, startTurnClock }
  const rest: Record<string, unknown> = { ...patch }
  delete rest.turn_deadline_at
  delete rest.turn_started_at
  return { patch: rest as T, startTurnClock }
}

function computeDeadline(timerSeconds: number, now: number): string | null {
  return timerSeconds > 0 ? new Date(now + timerSeconds * 1000).toISOString() : null
}

async function loadTimerSeconds(supabase: SupabaseClient, gameId: string): Promise<number> {
  const { data } = await supabase.from('games').select('timer_seconds').eq('id', gameId).maybeSingle()
  return data?.timer_seconds ?? 0
}

async function loadDictionaryId(supabase: SupabaseClient, gameId: string): Promise<string> {
  const { data } = await supabase.from('games').select('scrabble_dictionary_id').eq('id', gameId).maybeSingle()
  return data?.scrabble_dictionary_id ?? SCRABBLE_DEFAULT_DICTIONARY
}

async function loadClockConfig(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ mode: ScrabbleClockMode; clockSeconds: number }> {
  const { data } = await supabase
    .from('games')
    .select('scrabble_clock_mode, scrabble_clock_seconds')
    .eq('id', gameId)
    .maybeSingle()
  const mode = parseScrabbleClockMode(data?.scrabble_clock_mode)
  const clockSeconds = mode === 'chess' ? clampScrabbleClockSeconds(data?.scrabble_clock_seconds) : 0
  return { mode, clockSeconds }
}

/**
 * The game's settings in ONE read. A failed read is reported as `error` and callers stop: falling back to defaults would
 * deal / score / time a game with the wrong clock, dictionary or turn timer (a chess-clock lobby dealt as a standard
 * game, tile values from the default edition).
 */
async function loadScrabbleSettings(
  supabase: SupabaseClient,
  gameId: string
): Promise<{
  error?: string
  timerSeconds: number
  dictionaryId: string
  clockMode: ScrabbleClockMode
  clockSeconds: number
}> {
  const { data, error } = await supabase
    .from('games')
    .select('timer_seconds, scrabble_dictionary_id, scrabble_clock_mode, scrabble_clock_seconds')
    .eq('id', gameId)
    .maybeSingle()
  const clockMode = parseScrabbleClockMode(data?.scrabble_clock_mode)
  return {
    error: error ? internalErrorMessage('scrabble', error) : undefined,
    timerSeconds: data?.timer_seconds ?? 0,
    dictionaryId: data?.scrabble_dictionary_id ?? SCRABBLE_DEFAULT_DICTIONARY,
    clockMode,
    clockSeconds: clockMode === 'chess' ? clampScrabbleClockSeconds(data?.scrabble_clock_seconds) : 0,
  }
}

/** Players still on the clock (not flagged out). Everyone in standard mode. */
function activePlayerCount(session: ScrabbleSession, states: ScrabblePlayerState[]): number {
  if (session.clock_mode !== 'chess') return session.turn_order.length
  const out = new Set(states.filter((s) => s.timed_out).map((s) => s.player_id))
  return session.turn_order.filter((id) => !out.has(id)).length
}

/**
 * The seat that plays next. Standard mode: the next seat, wrapping. Chess mode: the
 * next seat that hasn't flagged out (walking forward, and — for solo play — allowed
 * to land back on the current seat), or -1 when every seat has flagged out.
 * Callers pass `states` already reflecting any flag-out applied to the current mover.
 */
function nextTurnIndex(session: ScrabbleSession, states: ScrabblePlayerState[]): number {
  const len = session.turn_order.length
  if (len === 0) return -1
  if (session.clock_mode !== 'chess') return (session.current_turn_index + 1) % len
  const out = new Set(states.filter((s) => s.timed_out).map((s) => s.player_id))
  for (let step = 1; step <= len; step += 1) {
    const idx = (session.current_turn_index + step) % len
    if (!out.has(session.turn_order[idx])) return idx
  }
  return -1
}

/**
 * Deduct the time the current mover spent on this turn from their bank. Returns the
 * `scrabble_player_state` patch to fold into the mover's write (and marks them flagged
 * out if the bank hit zero), or null in standard mode.
 */
function chessClockPatch(
  session: ScrabbleSession,
  moverState: ScrabblePlayerState,
  now: number
): { clock_ms_remaining: number; timed_out: boolean } | null {
  if (session.clock_mode !== 'chess') return null
  const started = session.turn_started_at ? new Date(session.turn_started_at).getTime() : now
  const elapsed = Math.max(0, now - started)
  const remaining = Math.max(0, (moverState.clock_ms_remaining ?? 0) - elapsed)
  return { clock_ms_remaining: remaining, timed_out: moverState.timed_out || remaining <= 0 }
}

async function loadPlayerNames(supabase: SupabaseClient, gameId: string): Promise<Map<string, string>> {
  const { data: playerRows } = await supabase.from('players').select('id, name').eq('game_id', gameId)
  const names = new Map<string, string>()
  for (const p of playerRows ?? []) names.set(p.id, p.name)
  return names
}

async function loadSession(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ session: ScrabbleSession | null; error?: string }> {
  const { data, error } = await supabase.from('scrabble_sessions').select('*').eq('game_id', gameId).maybeSingle()
  if (error) return { session: null, error: internalErrorMessage('scrabble', error) }
  return { session: data as ScrabbleSession | null }
}

/**
 * Optimistic-concurrency session write. The update only lands if the row still
 * carries the `expectedUpdatedAt` we read at load time, so when two requests race
 * (e.g. every client driving the turn timer, or a timeout overlapping a play) only
 * the first wins — the loser gets 0 rows back and the caller aborts before mutating
 * any rack, score, or the tile bag. Reports whether this write won the claim; a database
 * failure is reported as `error`, never as a lost claim.
 */
async function persistSession(
  supabase: SupabaseClient,
  gameId: string,
  patch: Partial<ScrabbleSession>,
  expectedUpdatedAt: string,
  // The move's player-state writes (the mover's rack / score / clock). With them the claim is ONE database
  // transaction (apply_scrabble_move): the new session version and the states it describes become visible
  // together, so a finish or another move can never act on a version whose state writes are still pending, and a
  // lost claim writes nothing.
  stateWrites?: ScrabbleStateWrite[]
): Promise<{ won: boolean; error?: string }> {
  // EVERY move (also a pass or a turn expiry with no state write) goes through the locked function, so the active-game check
  // (a game ended otherwise by Admin End answers `lost`) applies to all of them.
  // The NEXT turn's clock (a standard deadline or a chess turn start) is stamped by the database under its locks, at the moment
  // the move publishes: a time computed here would already be partly spent after a wait for the games lock.
  const split = splitTurnClock(patch)
  const { data, error } = await supabase.rpc('apply_scrabble_move', {
    p_game_id: gameId,
    p_expected_updated_at: expectedUpdatedAt,
    p_session_patch: split.patch,
    p_state_writes: stateWrites ?? [],
    p_start_turn_clock: split.startTurnClock,
  })
  if (error) {
    // The image went live before migration 20261204200000: a retryable "updating" answer, not an internal error.
    if (isMissingDbFunction(error)) {
      internalErrorMessage('scrabble', `apply_scrabble_move is not installed yet: ${error.message}`)
      return { won: false, error: DB_UPDATING_MESSAGE }
    }
    return { won: false, error: internalErrorMessage('scrabble', error) }
  }
  const outcome = data as { status?: string; reason?: string } | null
  const status = outcome?.status
  if (status === 'applied') return { won: true }
  if (status === 'lost') return { won: false }
  // the game or session that supplied the version no longer exists (an admin delete cascades the session; Play Again cleared it), or
  // Play Again reopened the lobby (`waiting`) under a session it left in place: the move lost its claim to a normal race, not a server error
  if (
    status === 'invalid' &&
    (outcome?.reason === 'game_missing' || outcome?.reason === 'session_missing' || outcome?.reason === 'game_waiting')
  )
    return { won: false }
  return {
    won: false,
    error: internalErrorMessage('scrabble', `apply_scrabble_move answered ${status ?? 'nothing'}`),
  }
}

/**
 * Only seats still in the session's turn order count. A leave that has already shrunk turn_order but not yet
 * deleted its state row must not be ranked (a stale high score would win), tallied or written. Chess-clock seats
 * that flagged out stay in turn_order, so they remain ranked.
 */
function seatedStates(session: ScrabbleSession, states: ScrabblePlayerState[]): ScrabblePlayerState[] {
  const seated = new Set(session.turn_order ?? [])
  return states.filter((s) => seated.has(s.player_id))
}

async function loadPlayerStates(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ states: ScrabblePlayerState[]; error?: string }> {
  const { data, error } = await supabase
    .from('scrabble_player_state')
    .select('*')
    .eq('game_id', gameId)
    .order('player_order')
  // A failed read is an error, never an empty game (an empty tally would publish a round with no winner).
  if (error) return { states: [], error: internalErrorMessage('scrabble', error) }
  return { states: (data ?? []) as ScrabblePlayerState[] }
}

function turnMessage(names: Map<string, string>, playerId: string): string {
  return `${names.get(playerId) ?? 'Player'}'s turn`
}

// ---------------------------------------------------------------------------
// Endgame scoring
// ---------------------------------------------------------------------------

interface EndgameResult {
  finalScores: Map<string, number>
  winnerPlayerId: string | null
  isTie: boolean
  statusMessage: string
}

/**
 * Standard end-of-game adjustment: every player loses the value of the tiles left
 * on their rack. When a player went out (emptied their rack), they also gain the
 * sum of everyone else's remaining rack values.
 */
function finalizeScores(
  states: ScrabblePlayerState[],
  names: Map<string, string>,
  wentOutPlayerId: string | null,
  values: Record<string, number>
): EndgameResult {
  const finalScores = new Map<string, number>()
  let totalRacks = 0
  for (const s of states) {
    const value = rackValue(s.rack, values)
    totalRacks += value
    finalScores.set(s.player_id, s.score - value)
  }

  if (wentOutPlayerId) {
    const outState = states.find((s) => s.player_id === wentOutPlayerId)
    const bonus = totalRacks - (outState ? rackValue(outState.rack, values) : 0)
    finalScores.set(wentOutPlayerId, (finalScores.get(wentOutPlayerId) ?? 0) + bonus)
  }

  let best = -Infinity
  for (const score of finalScores.values()) if (score > best) best = score
  const leaders = states.filter((s) => (finalScores.get(s.player_id) ?? 0) === best)
  const isTie = leaders.length > 1
  const winnerPlayerId = isTie ? null : (leaders[0]?.player_id ?? null)

  const statusMessage = isTie
    ? `It's a tie at ${best} points!`
    : `${names.get(winnerPlayerId ?? '') ?? 'Winner'} wins with ${best} points!`

  return { finalScores, winnerPlayerId, isTie, statusMessage }
}

type ScrabbleStateWrite = {
  player_id: string
  score?: number
  rack?: string[]
  clock_ms_remaining?: number | null
  timed_out?: boolean
}

/**
 * The final per-player state writes. Racks are left as-is for the results screen; `mover` merges the mover's own
 * state changes (rack, clock, ...) into that player's entry, the final score winning over the move's score.
 */
function scoreWrites(
  states: ScrabblePlayerState[],
  finalScores: Map<string, number>,
  mover?: { playerId: string; write: Omit<ScrabbleStateWrite, 'player_id'> }
): ScrabbleStateWrite[] {
  return states.map((s) => ({
    player_id: s.player_id,
    ...(mover?.playerId === s.player_id ? mover.write : {}),
    score: finalScores.get(s.player_id) ?? s.score,
  }))
}

/** Everything one finish writes, applied by `finish_scrabble_session` in a single transaction (or not at all). */
async function finishScrabbleRound(
  supabase: SupabaseClient,
  gameId: string,
  session: { updated_at: string },
  o: { patch: Record<string, unknown>; states?: ScrabbleStateWrite[]; round?: FinishRound }
): Promise<FinishResult> {
  const { phase: _phase, updated_at: _updatedAt, turn_deadline_at: _d, turn_started_at: _t, ...patch } = o.patch
  void [_phase, _updatedAt, _d, _t]
  return callFinishRpc(
    supabase,
    'finish_scrabble_session',
    {
      p_game_id: gameId,
      p_expected_updated_at: session.updated_at,
      p_session_patch: patch,
      p_state_writes: o.states ?? [],
      p_round: roundPayload(o.round),
    },
    'scrabble',
    gameId
  )
}

/** Action result for a finish: error -> error, landed -> success, lost CAS (or already finished) -> skipped. */
function finishOutcome(finished: FinishResult): { error?: string; skipped?: boolean } {
  if (finished.error) return { error: finished.error }
  return finished.won ? {} : { skipped: true }
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

export async function initializeScrabbleGame(
  supabase: SupabaseClient,
  gameId: string,
  playerIds: string[]
): Promise<{ error?: string }> {
  if (playerIds.length < SCRABBLE_MIN_PLAYERS || playerIds.length > SCRABBLE_MAX_PLAYERS) {
    return { error: `Need ${SCRABBLE_MIN_PLAYERS}-${SCRABBLE_MAX_PLAYERS} players to start` }
  }

  const { data: existing } = await supabase
    .from('scrabble_sessions')
    .select('id, phase')
    .eq('game_id', gameId)
    .maybeSingle()

  // Never re-deal a game that's already in progress: initialization deletes every
  // player_state row and re-inserts with score 0, so re-running it mid-game wipes
  // everyone's score back to zero. A rematch legitimately re-deals a *finished*
  // session; only a live ('playing') one must be protected. This guards the shared
  // choke point so no caller — regular start or a tournament round re-start — can
  // erase a live game's scores.
  if (existing && (existing as { phase?: string }).phase === 'playing') {
    return { error: 'Game already in progress' }
  }

  const timerSeconds = await loadTimerSeconds(supabase, gameId)
  const { mode: clockMode, clockSeconds } = await loadClockConfig(supabase, gameId)
  const tileSet = tileSetForDictionary(await loadDictionaryId(supabase, gameId))
  const names = await loadPlayerNames(supabase, gameId)

  const turnOrder = shuffle(playerIds)
  const bag = freshBag(tileSet.distribution)

  // Deal 7 tiles to each player up front, shrinking the bag as we go.
  const racks = new Map<string, string[]>()
  for (const pid of turnOrder) racks.set(pid, bag.splice(0, SCRABBLE_RACK_SIZE))

  const now = Date.now()
  const isChess = clockMode === 'chess'
  const sessionRow = {
    turn_order: turnOrder,
    current_turn_index: 0,
    board: emptyScrabbleBoard(),
    bag,
    phase: 'playing' as const,
    consecutive_passes: 0,
    last_move: null,
    winner_player_id: null,
    is_tie: false,
    status_message: turnMessage(names, turnOrder[0]),
    // Chess-clock mode drives timing off each player's bank + turn_started_at, so it
    // leaves the per-turn deadline off; standard mode uses the per-turn deadline.
    turn_deadline_at: isChess ? null : computeDeadline(timerSeconds, now),
    clock_mode: clockMode,
    turn_started_at: isChess ? new Date(now).toISOString() : null,
    updated_at: new Date().toISOString(),
  }

  const { error: sessionError } = existing
    ? await supabase.from('scrabble_sessions').update(sessionRow).eq('game_id', gameId)
    : await supabase.from('scrabble_sessions').insert({ ...sessionRow, game_id: gameId })
  if (sessionError) return { error: internalErrorMessage('scrabble', sessionError) }

  // Re-deal player racks from scratch (handles rematch by clearing prior rows).
  await supabase.from('scrabble_player_state').delete().eq('game_id', gameId)
  const stateRows = turnOrder.map((pid, idx) => ({
    game_id: gameId,
    player_id: pid,
    rack: racks.get(pid) ?? [],
    score: 0,
    player_order: idx,
    clock_ms_remaining: isChess ? clockSeconds * 1000 : null,
    timed_out: false,
  }))
  const { error: stateError } = await supabase.from('scrabble_player_state').insert(stateRows)
  if (stateError) return { error: internalErrorMessage('scrabble', stateError) }

  return {}
}

// ---------------------------------------------------------------------------
// Play a word
// ---------------------------------------------------------------------------

export async function processScrabblePlay(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  tiles: ScrabblePlacedTile[]
): Promise<{ error?: string; skipped?: boolean }> {
  const { session, error: loadError } = await loadSession(supabase, gameId)
  if (loadError) return { error: loadError }
  if (!session) return { error: 'Game not found' }
  if (session.phase === 'finished') return { error: 'Game already finished' }
  if (currentTurnPlayerId(session) !== playerId) return { error: "It's not your turn" }

  const loaded = await loadPlayerStates(supabase, gameId)
  if (loaded.error) return { error: loaded.error }
  const states = seatedStates(session, loaded.states)
  const state = states.find((s) => s.player_id === playerId)
  if (!state) return { error: 'You are not in this game' }

  // Verify the player actually holds the tiles being placed. A blank consumes a
  // '?' from the rack regardless of the chosen letter.
  const remaining = [...state.rack]
  for (const t of tiles) {
    const needed = t.isBlank ? '?' : t.letter.toUpperCase()
    const idx = remaining.indexOf(needed)
    if (idx === -1) return { error: "You don't have the tiles to play that" }
    remaining.splice(idx, 1)
  }

  const settings = await loadScrabbleSettings(supabase, gameId)
  if (settings.error) return { error: settings.error }
  const dictId = settings.dictionaryId
  const tileSet = tileSetForDictionary(dictId)

  // Every placed letter — including the letter chosen for a blank — must belong to
  // the selected edition's alphabet. The rack check above only consumes '?' for a
  // blank, so without this a direct API call could place a letter from outside this
  // edition (e.g. Ñ in an English game).
  const allowedLetters = new Set(tileSet.alphabet)
  for (const t of tiles) {
    const letter = t.letter.toUpperCase()
    if (!allowedLetters.has(letter)) {
      return { error: `"${letter}" is not available in this Word Tiles edition` }
    }
  }

  const placement = scorePlacement(session.board, tiles, tileSet.values)
  if (!placement.valid) return { error: placement.error ?? 'Invalid placement' }

  for (const word of placement.words) {
    if (!isValidScrabbleWord(word, dictId)) return { error: `"${word.toUpperCase()}" is not a valid word` }
  }

  const names = await loadPlayerNames(supabase, gameId)
  const timerSeconds = settings.timerSeconds
  const now = Date.now()

  // Apply the move: place tiles, refill the rack from the bag, award the score.
  const board = withPlacedTiles(session.board, tiles)
  const bag = [...session.bag]
  const drawCount = SCRABBLE_RACK_SIZE - remaining.length
  const drawn = bag.splice(0, drawCount)
  const newRack = [...remaining, ...drawn]
  const newScore = state.score + placement.score

  const lastMove = {
    player_id: playerId,
    kind: 'play' as const,
    words: placement.words,
    score: placement.score,
    tiles: tiles.map((t) => ({ row: t.row, col: t.col })),
  }

  const wrapIndex = (session.current_turn_index + 1) % session.turn_order.length
  const wentOut = bag.length === 0 && newRack.length === 0

  // Mirror the move into the in-memory state so finalizeScores sees the mover's
  // new score/rack — but DON'T write the rack/score or the bag yet. Those land
  // only after the session claim wins, so a request that lost the turn race never
  // mutates a rack, a score, or the shared bag (which would corrupt the 100-tile set).
  state.rack = newRack
  state.score = newScore

  // Chess-clock: deduct the time this turn took; the mover may flag out on this move.
  const clockPatch = chessClockPatch(session, state, now)
  if (clockPatch) {
    state.clock_ms_remaining = clockPatch.clock_ms_remaining
    state.timed_out = clockPatch.timed_out
  }
  const moverStateWrite = { rack: newRack, score: newScore, ...(clockPatch ?? {}) }

  if (wentOut) {
    const result = finalizeScores(states, names, playerId, tileSet.values)

    // The round ends on this play: session, the mover's rack / clock, every final score and the games flip are
    // ONE transaction (finish_scrabble_session).
    const finished = await finishScrabbleRound(supabase, gameId, session, {
      patch: {
        board,
        bag,
        current_turn_index: wrapIndex,
        consecutive_passes: 0,
        last_move: lastMove,
        winner_player_id: result.winnerPlayerId,
        is_tie: result.isTie,
        status_message: result.statusMessage,
      },
      states: scoreWrites(states, result.finalScores, { playerId, write: { rack: newRack, ...(clockPatch ?? {}) } }),
    })
    return finishOutcome(finished)
  }

  // Next seat that can still play (chess mode skips flagged-out players).
  const nextIndex = nextTurnIndex(session, states)

  // Chess mode: the mover just used the last live clock — end the game now.
  if (session.clock_mode === 'chess' && nextIndex === -1) {
    const result = finalizeScores(states, names, null, tileSet.values)
    const finished = await finishScrabbleRound(supabase, gameId, session, {
      patch: {
        board,
        bag,
        consecutive_passes: 0,
        last_move: lastMove,
        winner_player_id: result.winnerPlayerId,
        is_tie: result.isTie,
        status_message: result.statusMessage,
      },
      states: scoreWrites(states, result.finalScores, { playerId, write: { rack: newRack, ...(clockPatch ?? {}) } }),
    })
    return finishOutcome(finished)
  }

  const nextPlayerId = session.turn_order[nextIndex]
  const advance =
    session.clock_mode === 'chess'
      ? { turn_started_at: new Date(now).toISOString(), turn_deadline_at: null }
      : { turn_deadline_at: computeDeadline(timerSeconds, now) }
  const persisted = await persistSession(
    supabase,
    gameId,
    {
      board,
      bag,
      current_turn_index: nextIndex,
      consecutive_passes: 0,
      last_move: lastMove,
      status_message: turnMessage(names, nextPlayerId),
      ...advance,
    },
    session.updated_at,
    [{ player_id: playerId, ...moverStateWrite }]
  )
  if (!persisted.won) return persisted.error ? { error: persisted.error } : { skipped: true }

  return {}
}

// ---------------------------------------------------------------------------
// Scoreless turns: exchange / pass / timeout
// ---------------------------------------------------------------------------

/**
 * Shared persistence for a scoreless turn (pass, exchange, or timeout). Claims the
 * session via CAS keyed on `session.updated_at` and reports whether it won. Callers
 * that also mutate a rack (exchange) MUST gate that write on `won` — a lost claim
 * means another request already took this turn, so the returned bag must not land.
 */
async function advanceScorelessTurn(
  supabase: SupabaseClient,
  gameId: string,
  session: ScrabbleSession,
  states: ScrabblePlayerState[],
  names: Map<string, string>,
  kind: 'exchange' | 'pass',
  movingPlayerId: string,
  bag: string[],
  // The mover's rack after an exchange: part of the move, so it is ranked (a finishing exchange scores the NEW rack)
  // and written together with the finish (or, for a non-finishing move, right after the claim).
  newRack?: string[]
): Promise<{ error?: string; won: boolean; finished?: boolean }> {
  const now = Date.now()
  const isChess = session.clock_mode === 'chess'

  // Chess-clock: deduct the mover's elapsed time; a pass/exchange can flag them out.
  const moverState = states.find((s) => s.player_id === movingPlayerId)
  const clockPatch = moverState ? chessClockPatch(session, moverState, now) : null
  if (clockPatch && moverState) {
    moverState.clock_ms_remaining = clockPatch.clock_ms_remaining
    moverState.timed_out = clockPatch.timed_out
  }
  if (newRack && moverState) moverState.rack = newRack
  const moverWrite: Omit<ScrabbleStateWrite, 'player_id'> = {
    ...(newRack ? { rack: newRack } : {}),
    ...(clockPatch ?? {}),
  }

  const consecutivePasses = session.consecutive_passes + 1
  const lastMove = { player_id: movingPlayerId, kind, words: [], score: 0, tiles: [] }
  const nextIndex = nextTurnIndex(session, states)
  // Stalemate end: everyone passed/exchanged twice around. In chess mode the ring is
  // just the players still on the clock. A -1 next seat means every seat has flagged.
  const passLimit = activePlayerCount(session, states) * 2
  const endGame = nextIndex === -1 || consecutivePasses >= passLimit

  if (endGame) {
    // An empty tally would publish a round with no winner ("Winner wins with -Infinity points!").
    if (states.length === 0) {
      // ...but an OBSOLETE decision (the round was finished and reopened, its seats left, while the states were read) is a lost
      // claim: only an empty tally in the very session this request read is an error
      const { session: after, error: rereadError } = await loadSession(supabase, gameId)
      if (rereadError) return { won: false, error: rereadError }
      if (!after || after.phase !== 'playing' || after.updated_at !== session.updated_at) return { won: false }
      return { won: false, error: internalErrorMessage('scrabble', 'no seated players to finalize') }
    }
    // only a scoreless FINISH needs the settings (dictionary values); a continuing handoff never depends on this read
    const settings = await loadScrabbleSettings(supabase, gameId)
    if (settings.error) return { won: false, error: settings.error }
    const tileSet = tileSetForDictionary(settings.dictionaryId)
    const result = finalizeScores(states, names, null, tileSet.values)

    const finished = await finishScrabbleRound(supabase, gameId, session, {
      patch: {
        bag,
        current_turn_index: nextIndex === -1 ? session.current_turn_index : nextIndex,
        consecutive_passes: consecutivePasses,
        last_move: lastMove,
        winner_player_id: result.winnerPlayerId,
        is_tie: result.isTie,
        status_message: result.statusMessage,
      },
      states: scoreWrites(
        states,
        result.finalScores,
        moverState && Object.keys(moverWrite).length > 0
          ? { playerId: moverState.player_id, write: moverWrite }
          : undefined
      ),
    })
    return { won: finished.won, error: finished.error, finished: finished.won }
  }

  const nextPlayerId = session.turn_order[nextIndex]
  const advance = isChess
    ? { turn_started_at: new Date(now).toISOString(), turn_deadline_at: null }
    : { turn_deadline_at: null } // marks the handoff: the database stamps the deadline under the lock (p_start_turn_clock)
  const persisted = await persistSession(
    supabase,
    gameId,
    {
      bag,
      current_turn_index: nextIndex,
      consecutive_passes: consecutivePasses,
      last_move: lastMove,
      status_message: turnMessage(names, nextPlayerId),
      ...advance,
    },
    session.updated_at,
    // The mover's rack (an exchange) / clock commit with the claim.
    moverState && Object.keys(moverWrite).length > 0 ? [{ player_id: moverState.player_id, ...moverWrite }] : undefined
  )
  return { won: persisted.won, error: persisted.error }
}

export async function processScrabbleExchange(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  tileIndices: number[]
): Promise<{ error?: string; skipped?: boolean }> {
  const { session, error: loadError } = await loadSession(supabase, gameId)
  if (loadError) return { error: loadError }
  if (!session) return { error: 'Game not found' }
  if (session.phase === 'finished') return { error: 'Game already finished' }
  if (currentTurnPlayerId(session) !== playerId) return { error: "It's not your turn" }
  if (session.bag.length < SCRABBLE_RACK_SIZE) return { error: 'Not enough tiles in the bag to exchange' }

  const loaded = await loadPlayerStates(supabase, gameId)
  if (loaded.error) return { error: loaded.error }
  const states = seatedStates(session, loaded.states)
  const state = states.find((s) => s.player_id === playerId)
  if (!state) return { error: 'You are not in this game' }

  const unique = new Set(tileIndices)
  if (unique.size !== tileIndices.length) return { error: 'Duplicate tile selected' }
  for (const i of tileIndices) {
    if (i < 0 || i >= state.rack.length) return { error: 'Invalid tile selected' }
  }

  // Pull the chosen tiles off the rack, return them to the bag, then redraw.
  // The shuffle/redraw is computed up front but the new bag and rack are committed
  // ONLY after the session claim wins below — a lost race must never mutate the
  // shared bag or this rack, which would irreversibly corrupt the 100-tile set.
  const chosen = tileIndices.map((i) => state.rack[i])
  const kept = state.rack.filter((_, i) => !unique.has(i))
  const bag = shuffle([...session.bag, ...chosen])
  const drawn = bag.splice(0, chosen.length)
  const newRack = [...kept, ...drawn]

  const names = await loadPlayerNames(supabase, gameId)
  // Claim the session (commits the new bag via CAS). Only if we won is it safe to
  // write the rack — otherwise another request already took this turn.
  const { error, won } = await advanceScorelessTurn(
    supabase,
    gameId,
    session,
    states,
    names,
    'exchange',
    playerId,
    bag,
    newRack
  )
  if (error) return { error }
  return won ? {} : { skipped: true }
}

export async function processScrabblePass(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string
): Promise<{ error?: string; skipped?: boolean }> {
  const { session, error: loadError } = await loadSession(supabase, gameId)
  if (loadError) return { error: loadError }
  if (!session) return { error: 'Game not found' }
  if (session.phase === 'finished') return { error: 'Game already finished' }
  if (currentTurnPlayerId(session) !== playerId) return { error: "It's not your turn" }

  const loaded = await loadPlayerStates(supabase, gameId)
  if (loaded.error) return { error: loaded.error }
  const states = seatedStates(session, loaded.states)
  const names = await loadPlayerNames(supabase, gameId)
  const { error, won } = await advanceScorelessTurn(supabase, gameId, session, states, names, 'pass', playerId, [
    ...session.bag,
  ])
  if (error) return { error }
  return won ? {} : { skipped: true }
}

/**
 * The player on the clock ran out of time. Standard mode: treat it as a pass. Chess
 * mode: the player "flags out" — they're marked timed_out (spectating from now on) and
 * their seat is skipped; when nobody is left on the clock the game ends. Deadline-gated
 * server-side, so it's safe for any client to fire.
 */
export async function processScrabbleExpireTurn(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ error?: string; skipped?: boolean }> {
  const { session, error: loadError } = await loadSession(supabase, gameId)
  if (loadError) return { error: loadError }
  if (!session) return { error: 'Game not found' }
  if (session.phase === 'finished') return {}

  if (session.clock_mode === 'chess') return processScrabbleChessTimeout(supabase, gameId, session)

  if (!session.turn_deadline_at || new Date(session.turn_deadline_at).getTime() > Date.now()) return {}

  const loaded = await loadPlayerStates(supabase, gameId)
  if (loaded.error) return { error: loaded.error }
  const states = seatedStates(session, loaded.states)
  const names = await loadPlayerNames(supabase, gameId)
  const movingPlayerId = currentTurnPlayerId(session)
  const { error, won } = await advanceScorelessTurn(supabase, gameId, session, states, names, 'pass', movingPlayerId, [
    ...session.bag,
  ])
  if (error) return { error }
  // A lost claim (another action moved the session first) is not an expiry that happened.
  return won ? {} : { skipped: true }
}

/** Chess-clock flag-out: the current player's bank hit zero. Mark them out and hand
 *  the turn to the next player still on the clock — or end the game if none remain. */
async function processScrabbleChessTimeout(
  supabase: SupabaseClient,
  gameId: string,
  session: ScrabbleSession
): Promise<{ error?: string; skipped?: boolean }> {
  const loaded = await loadPlayerStates(supabase, gameId)
  if (loaded.error) return { error: loaded.error }
  const states = seatedStates(session, loaded.states)
  const names = await loadPlayerNames(supabase, gameId)
  const moverId = currentTurnPlayerId(session)
  const moverState = states.find((s) => s.player_id === moverId)
  if (!moverState) {
    // The mover has no state row: if they LEFT after the expiry read their turn (the leave removes the row and advances the
    // session version) the expiry did not apply: skipped. Only a session that is still the one we read is a plain no-op.
    const { session: after, error: rereadError } = await loadSession(supabase, gameId)
    if (rereadError) return { error: rereadError }
    if (!after || after.updated_at !== session.updated_at) return { skipped: true }
    return {}
  }

  // Recompute the bank authoritatively — bail if the client fired early and there's
  // actually time left (guards a premature /expire-turn against the real clock).
  const patch = chessClockPatch(session, moverState, Date.now())
  if (!patch || !patch.timed_out) return {}

  moverState.timed_out = true
  moverState.clock_ms_remaining = 0
  const flaggedName = names.get(moverId) ?? 'A player'
  const now = Date.now()
  const nextIndex = nextTurnIndex(session, states)

  if (nextIndex === -1) {
    // Everyone has flagged out — end the game (standard rack penalty, winner by score).
    const settings = await loadScrabbleSettings(supabase, gameId)
    if (settings.error) return { error: settings.error }
    const tileSet = tileSetForDictionary(settings.dictionaryId)
    const result = finalizeScores(states, names, null, tileSet.values)
    const finished = await finishScrabbleRound(supabase, gameId, session, {
      patch: {
        winner_player_id: result.winnerPlayerId,
        is_tie: result.isTie,
        status_message: `${flaggedName} ran out of time. ${result.statusMessage}`,
      },
      states: scoreWrites(states, result.finalScores, {
        playerId: moverState.player_id,
        write: { clock_ms_remaining: 0, timed_out: true },
      }),
    })
    if (finished.error) return { error: finished.error }
    return finished.won ? {} : { skipped: true }
  }

  const nextPlayerId = session.turn_order[nextIndex]
  const persisted = await persistSession(
    supabase,
    gameId,
    {
      current_turn_index: nextIndex,
      status_message: `${flaggedName} ran out of time. ${turnMessage(names, nextPlayerId)}`,
      turn_started_at: new Date(now).toISOString(),
      turn_deadline_at: null,
    },
    session.updated_at,
    // The flagged-out seat's clock commits with the claim.
    [{ player_id: moverState.player_id, clock_ms_remaining: 0, timed_out: true }]
  )
  if (persisted.error) return { error: persisted.error }
  return persisted.won ? {} : { skipped: true }
}

// ---------------------------------------------------------------------------
// Play again
// ---------------------------------------------------------------------------

/**
 * The round a Play Again reset is bound to: the one whose finished session passed the repair. The route applies its reset only
 * while the games row still names this round (`finished`, same `sessions_played` / `session_started_at`), so a request that waited
 * on the repair's bookkeeping while another Play Again replayed and started the next round cannot reset that round.
 */
export type ScrabbleResetRound = { sessionsPlayed: number | null; startedAt: string | null }

/** Whether the host can reset the room for another round and, when a repair published the round, the round the reset must stay bound to. */
export async function decideScrabblePlayAgain(
  supabase: SupabaseClient,
  gameId: string,
  gameStatus: string
): Promise<{ allowed: boolean; round?: ScrabbleResetRound; error?: string }> {
  if (gameStatus === 'waiting' || gameStatus === 'finished') return { allowed: true }
  if (gameStatus !== 'active') return { allowed: false }

  // The round this decision is about, observed BEFORE the session read: the repair below is bound to it, so a replay check that
  // pauses on round A's finished session can never publish a later round B (another Play Again + Start) when it resumes.
  const observed = await loadRoundIdentity(supabase, gameId)
  if (observed.error) return { allowed: false, error: observed.error }
  const { data: session } = await supabase.from('scrabble_sessions').select('phase').eq('game_id', gameId).maybeSingle()
  if (session?.phase !== 'finished') return { allowed: false }
  // An ACTIVE game whose session is already finished is a round whose result is not published yet (a leave wrote the session and
  // has not flipped the games row). Replaying now would reset the game and skip the publication (and its bookkeeping). Publish it
  // first through the finish function's repair path; a repair that does not publish (error, leave still pending, round changed)
  // refuses the replay, and the host retries. A live (`playing`) session is never touched here.
  const repaired = await finalizeScrabbleSession(supabase, gameId, 'Game over', {
    sessionStartedAt: observed.startedAt,
    sessionsPlayed: observed.sessionsPlayed,
  })
  // a repair FAILURE (the function not installed yet = the retryable "updating" answer, a database error) is returned as `error` so the
  // route answers it as such; only a repair that legitimately did not publish (skipped) is plain ineligibility
  if (repaired.error) return { allowed: false, error: repaired.error }
  if (repaired.skipped) return { allowed: false }
  return { allowed: true, round: { sessionsPlayed: observed.sessionsPlayed, startedAt: observed.startedAt } }
}

/** True when the host can reset the room for another round. */
export async function canScrabblePlayAgain(
  supabase: SupabaseClient,
  gameId: string,
  gameStatus: string
): Promise<boolean> {
  return (await decideScrabblePlayAgain(supabase, gameId, gameStatus)).allowed
}

/** True while the games row still names the round a Play Again reset was bound to (it is finished and nobody replayed it). */
export async function isScrabbleResetRoundCurrent(
  supabase: SupabaseClient,
  gameId: string,
  round: ScrabbleResetRound
): Promise<boolean> {
  const now = await loadRoundIdentity(supabase, gameId)
  return (
    !now.error &&
    now.status === 'finished' &&
    now.sessionsPlayed === round.sessionsPlayed &&
    now.startedAt === round.startedAt
  )
}

/** Play again — keep the finished session so initialize can re-deal on rematch. */
export async function clearScrabbleSessionData(
  _supabase: SupabaseClient,
  _gameId: string
): Promise<{ error?: string }> {
  return {}
}

/**
 * Remove a player from a Scrabble game (they left or were kicked). Without this the
 * player's id stayed in `turn_order`, so the game kept handing them turns — a ghost
 * row with no name and a reset score, and a timer that kept counting on a player who
 * was gone. Drop them from the turn order (fixing current_turn_index), end the game
 * if fewer than two players remain, then delete their state + player row.
 *
 * The session write is a plain (non-CAS) update on purpose: a removal must always
 * land — a lost optimistic-concurrency race would otherwise leave the ghost behind.
 */
export async function removeScrabblePlayer(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  playerName?: string
): Promise<{ error: string | null }> {
  const { data: sessionRaw } = await supabase.from('scrabble_sessions').select('*').eq('game_id', gameId).maybeSingle()
  const session = sessionRaw as ScrabbleSession | null
  const order = session ? [...(session.turn_order ?? [])] : []
  const removedIndex = order.indexOf(playerId)

  // In an active game and actually in the turn order: rewrite the turn order.
  if (session && removedIndex >= 0 && session.phase !== 'finished') {
    const turnOrder = order.filter((id) => id !== playerId)
    let currentTurnIndex = session.current_turn_index
    if (removedIndex < currentTurnIndex) currentTurnIndex -= 1
    else if (removedIndex === currentTurnIndex && turnOrder.length > 0) currentTurnIndex %= turnOrder.length
    if (turnOrder.length === 0) currentTurnIndex = 0

    const removedName = playerName ?? 'A player'
    const { data: statesRaw } = await supabase.from('scrabble_player_state').select('*').eq('game_id', gameId)
    const states = ((statesRaw ?? []) as ScrabblePlayerState[]).filter((s) => s.player_id !== playerId)
    const names = await loadPlayerNames(supabase, gameId)

    const update: Record<string, unknown> = {
      turn_order: turnOrder,
      current_turn_index: currentTurnIndex,
      consecutive_passes: 0,
      updated_at: new Date().toISOString(),
    }

    // Chess mode: a lone player still on the clock may keep playing solo, so only end
    // when nobody is left on the clock (or the room drops below two players entirely).
    const isChess = session.clock_mode === 'chess'
    const activeRemaining = isChess ? states.filter((s) => !s.timed_out).length : turnOrder.length
    const finishing = turnOrder.length < 2 || activeRemaining === 0
    if (finishing) {
      // Not enough players to keep going — the last player standing wins (by current score).
      let winnerPlayerId: string | null = null
      let isTie = false
      if (states.length > 0) {
        const best = Math.max(...states.map((s) => s.score))
        const leaders = states.filter((s) => s.score === best)
        isTie = leaders.length > 1
        winnerPlayerId = isTie ? null : leaders[0].player_id
      }
      const winnerName = winnerPlayerId ? (names.get(winnerPlayerId) ?? 'Winner') : null
      update.phase = 'finished'
      update.winner_player_id = winnerPlayerId
      update.is_tie = isTie
      update.status_message = winnerName
        ? `${removedName} left — ${winnerName} wins!`
        : `${removedName} left — game over.`
      update.turn_deadline_at = null
      update.turn_started_at = null
    } else if (isChess) {
      // Hand the turn to the next seat still on the clock (may be the current seat).
      const out = new Set(states.filter((s) => s.timed_out).map((s) => s.player_id))
      for (let step = 0; step < turnOrder.length; step += 1) {
        const cand = (currentTurnIndex + step) % turnOrder.length
        if (!out.has(turnOrder[cand])) {
          currentTurnIndex = cand
          break
        }
      }
      update.current_turn_index = currentTurnIndex
      const nextPlayerId = turnOrder[currentTurnIndex]
      update.status_message = `${removedName} left. ${turnMessage(names, nextPlayerId)}`
      update.turn_started_at = new Date().toISOString()
      update.turn_deadline_at = null
    } else {
      const timerSeconds = await loadTimerSeconds(supabase, gameId)
      const nextPlayerId = turnOrder[currentTurnIndex]
      update.status_message = `${removedName} left. ${turnMessage(names, nextPlayerId)}`
      update.turn_deadline_at = computeDeadline(timerSeconds, Date.now())
    }

    // The round this leave ends, captured BEFORE the session write: the publication below is bound to it, so a host / timer finish that
    // repairs and publishes this round and a Play Again that starts the next one in the gap cannot have the leave finish that new round.
    let roundStartedAt: string | null | undefined
    if (finishing) {
      const round = await loadRoundIdentity(supabase, gameId)
      if (round.error) return { error: round.error }
      roundStartedAt = round.startedAt
    }

    const { error: sessionError } = await supabase.from('scrabble_sessions').update(update).eq('game_id', gameId)
    if (sessionError) return { error: internalErrorMessage('scrabble', sessionError) }

    await supabase.from('scrabble_player_state').delete().eq('game_id', gameId).eq('player_id', playerId)
    // The leave's finish is a compare-and-set: a host / timer finish that repaired the (now finished) session and published the game
    // in the gap since the session write above has already stamped `finished_at` and owns the bookkeeping; this must not publish the
    // same round a second time.
    if (finishing) {
      await markGameFinished(supabase, gameId, undefined, { onlyIfActive: true, onlySessionStartedAt: roundStartedAt })
    }
    const { error } = await supabase.from('players').delete().eq('id', playerId).eq('game_id', gameId)
    return { error: error?.message ?? null }
  }

  // Lobby, spectator, already-finished, or not in the turn order — just drop their state + row.
  await supabase.from('scrabble_player_state').delete().eq('game_id', gameId).eq('player_id', playerId)
  const { error } = await supabase.from('players').delete().eq('id', playerId).eq('game_id', gameId)
  return { error: error?.message ?? null }
}
