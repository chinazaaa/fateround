// Server-only Word Rush game logic (Supabase + dictionary). Import from API routes only.

import type { SupabaseClient } from '@supabase/supabase-js'
import { internalFailure } from '@/lib/api-errors'
import { completeHostLeftCleanup } from '@/lib/admin-end-game'
import { markGameFinished, recoverFinishBookkeeping } from '@/lib/game-finish'
import {
  pickRandomLetterPair,
  pairSupportsMinLengthForLetters,
  validLetterPairCount,
  wordRushWordRejectReason,
} from '@/lib/word-rush-dictionary'
import {
  WORD_RUSH_BREAK_SECONDS,
  WORD_RUSH_MIN_PLAYERS,
  WORD_RUSH_MIN_PLAYERS_INDIVIDUAL,
  WORD_RUSH_ROUND_RESULTS_SECONDS,
  balanceWordRushTeams,
  allWordRushIndividualPlayersSubmitted,
  clampWordRushDifficulty,
  clampWordRushManualMinLength,
  clampWordRushMode,
  clampWordRushPromptMode,
  clampWordRushRounds,
  clampWordRushTeams,
  clampWordRushTurnSeconds,
  letterPairKey,
  mergeWordRushUsedPairs,
  normalizeWordRushWord,
  promptSetterForIndividualRound,
  promptSetterForTeamRound,
  readWordRushUsedPairsFromPoolUsage,
  wordRushMinLengthForRound,
  wordRushMinLengthHint,
  wordRushPriorUsedPairsForNewGame,
  WORD_RUSH_POOL_USAGE_KEY,
  teamRoundIndexFromTurn,
  currentTeamRoundNumber,
  wordRushTotalTeamTurns,
  wordRushIndividualGuessPoints,
  wordRushIndividualGuessPointsAt,
  wordRushIndividualAnswerers,
  teamForTurnIndex,
  teamLabel,
  teamRoster,
  wordRushLobbyReady,
  wordRushPlayableTeams,
  nextPlayableTeamTurnIndex,
} from '@/lib/word-rush'
import type {
  WordRushDifficulty,
  WordRushPhase,
  WordRushPromptMode,
  WordRushRoundFinalize,
  WordRushSession,
} from '@/types'

function deadline(secondsFromNow: number): string {
  return new Date(Date.now() + secondsFromNow * 1000).toISOString()
}

async function loadSession(
  supabase: SupabaseClient,
  gameId: string,
  /** The session the caller observed: a DIFFERENT session is returned as read, and its owed round effects are NOT resumed here. */
  expectedSessionId?: string
): Promise<{ session: WordRushSession | null; error?: string; internal?: boolean }> {
  const { data, error } = await supabase.from('word_rush_sessions').select('*').eq('game_id', gameId).maybeSingle()
  if (error) return { session: null, error: 'Could not load session', internal: true }
  const session = data as WordRushSession | null
  // A previous request closed an individual round but did not finish its effects (see
  // endIndividualRound). Every request that loads the session picks the work back up, so a
  // transient failure after the claim can never leave points or the game finish lost.
  if (session?.round_finalize && (!expectedSessionId || session.id === expectedSessionId)) {
    const resumed = await runRoundFinalization(supabase, gameId, session.round_finalize)
    if (!resumed.error) {
      const { data: fresh } = await supabase.from('word_rush_sessions').select('*').eq('game_id', gameId).maybeSingle()
      if (fresh) return { session: fresh as WordRushSession }
    }
  }
  return { session }
}

/** Points for one correct individual guess, summed for the round (the setter's mirror score). */
function tallyIndividualGuesses(
  guesses: Array<{ player_id: string; created_at: string; text: string }> | null,
  setterId: string | null,
  turnDeadlineAt: string | null,
  turnSeconds: number
): { points: number; count: number } {
  let points = 0
  let count = 0
  for (const guess of guesses ?? []) {
    if (guess.player_id === setterId) continue
    count += 1
    points += wordRushIndividualGuessPointsAt(
      turnDeadlineAt,
      turnSeconds,
      new Date(guess.created_at).getTime(),
      normalizeWordRushWord(guess.text).length
    )
  }
  return { points, count }
}

/**
 * The effects of a closed individual round: the setter's mirror points, the "N guessed it" message
 * and, on the last round, the game finish. Written to be resumed: the claim that closed the round
 * stored `round_finalize` in the same UPDATE, every step here is idempotent, and the marker is only
 * cleared once all of them have been applied. Answer admission is closed once the claim has landed,
 * so the answers read here are the final set (no fallback to the pre-claim read is needed).
 * On any failure the marker stays and the next request that loads the session resumes.
 */
async function runRoundFinalization(
  supabase: SupabaseClient,
  gameId: string,
  pending: WordRushRoundFinalize
): Promise<{ error?: string; internal?: boolean; gameFinishWon?: boolean }> {
  // The tally feeds only the mirror-point award and the intermission message: a marker that needs neither (an awarded last
  // round, e.g. a team finish) must not depend on the answers being readable before it can finish the game.
  let finalTally = { points: 0, count: 0 }
  if (!pending.awarded || !pending.is_last) {
    const { data: finalGuesses, error: finalError } = await supabase
      .from('word_rush_answers')
      .select('player_id, created_at, text')
      .eq('game_id', gameId)
      .eq('turn_index', pending.turn_index)
      .eq('correct', true)
    if (finalError) return internalFailure('word-rush:finalize-round:answers', finalError)
    finalTally = tallyIndividualGuesses(finalGuesses, pending.setter_id, pending.turn_deadline_at, pending.turn_seconds)
  }

  // 1. Mirror points: applied once, atomically with the `awarded` flag in the marker.
  if (!pending.awarded) {
    const { data: outcome, error: awardError } = await supabase.rpc('word_rush_finalize_award', {
      p_game_id: gameId,
      p_session_id: pending.session_id,
      p_turn_index: pending.turn_index,
      p_player_id: pending.setter_id,
      p_delta: finalTally.points,
    })
    if (awardError) return internalFailure('word-rush:finalize-round:award', awardError)
    // Another request already completed the whole finalization and cleared the marker.
    if (outcome === 'not_pending') return {}
  }

  // 2. The intermission message carries the final count (the claim only knew the pre-claim read).
  if (!pending.is_last) {
    const { error: messageError } = await supabase
      .from('word_rush_sessions')
      .update({ status_message: `Round ${pending.round} complete — ${finalTally.count} guessed it` })
      .eq('game_id', gameId)
      .eq('id', pending.session_id)
      .eq('turn_index', pending.turn_index + 1)
      .eq('phase', 'intermission')
    if (messageError) return internalFailure('word-rush:finalize-round:message', messageError)
  }

  // 3. Last round: finish the game, then its post-finish bookkeeping (room points, trophy snapshot).
  // That bookkeeping reads this session's rows and Play Again deletes them, so the flip records a
  // durable `games.finish_bookkeeping` marker in the same statement and the bookkeeping runs under a
  // lease (see recoverFinishBookkeeping); every other way this game can finish (admin, idle reaper)
  // does the same. A resumed attempt that lost the flip recovers whatever its predecessor left owed.
  let gameFinishWon = false
  if (pending.is_last) {
    // Bound to this session: a finalizer that outlives Play Again must not finish the new game.
    const finished = await markGameFinished(supabase, gameId, undefined, {
      roundGuard: {
        rpc: 'word_rush_finish_game_for_session',
        params: { p_session_id: pending.session_id },
      },
      trackBookkeeping: true,
    })
    if (finished.error) return internalFailure('word-rush:finalize-round:finish', finished.error)
    // Only the request that flipped the GAME row owns the finish; an independent finish that landed first made this a loss.
    gameFinishWon = finished.won
    const bookkeeping = finished.won ? finished.bookkeeping : (await recoverFinishBookkeeping(supabase, gameId)).state
    // Only a runner that saw the bookkeeping through may clear the marker (which lets Play Again reset).
    if (bookkeeping !== 'none' && bookkeeping !== 'done') {
      // The flip is committed even when its bookkeeping is held / still owed: keep reporting the ownership.
      return { error: 'Game finish is still in progress', gameFinishWon }
    }
  }

  // 4. Everything applied: clear the marker (only for this round).
  const { error: clearError } = await supabase
    .from('word_rush_sessions')
    .update({ round_finalize: null })
    .eq('game_id', gameId)
    .eq('id', pending.session_id)
    .eq('round_finalize->>turn_index', String(pending.turn_index))
  // The game finish this call won is committed even when clearing the marker fails: keep reporting the ownership.
  if (clearError) return { ...internalFailure('word-rush:finalize-round:clear', clearError), gameFinishWon }
  return { gameFinishWon }
}

async function loadTeamRows(
  supabase: SupabaseClient,
  gameId: string,
  /** The leavers a caller already OBSERVED on its session read: used as they are (the caller then binds its write to them). */
  observedLeavers?: string[]
) {
  // The recorded leavers are read BEFORE the seats: a leave that commits between the two reads (it records the leaver, and
  // the completed seat deletion clears the record in the same transaction) can then never leave a departed player in the
  // result. A player who has LEFT keeps their seat until the leave is completed (see leaveWordRushPlayer) and is not a member
  // of their team any more, whether or not the seat still exists.
  let leavers = observedLeavers
  if (!leavers) {
    const { data: sessionRow, error: leaversError } = await supabase
      .from('word_rush_sessions')
      .select('leavers')
      .eq('game_id', gameId)
      .maybeSingle()
    if (leaversError) throw leaversError
    leavers = ((sessionRow as { leavers?: string[] | null } | null)?.leavers ?? []) as string[]
  }
  const left = new Set(leavers)
  const { data, error } = await supabase
    .from('word_rush_players')
    .select('player_id,team,score,players!inner(spectator)')
    .eq('game_id', gameId)
    .not('players.spectator', 'is', true)
    .order('created_at')
  if (error) throw error
  return (data ?? [])
    .filter((r) => !left.has((r as { player_id: string }).player_id))
    .map((r) => ({
      player_id: (r as { player_id: string }).player_id,
      team: (r as { team: number }).team,
      score: (r as { score?: number | null }).score,
    }))
}

async function playerName(supabase: SupabaseClient, gameId: string, playerId: string | null): Promise<string> {
  if (!playerId) return 'Someone'
  const { data } = await supabase.from('players').select('name').eq('game_id', gameId).eq('id', playerId).maybeSingle()
  return data?.name ?? 'Someone'
}

function nextAutoPrompt(
  usedPairs: string[],
  minWordLength: number
): { start: string; end: string; key: string } | null {
  const pair = pickRandomLetterPair(usedPairs, minWordLength)
  if (!pair) return null
  return { ...pair, key: letterPairKey(pair.start, pair.end) }
}

function buildTeamTurnStart(opts: {
  turnIndex: number
  numTeams: number
  totalRounds: number
  turnSeconds: number
  promptMode: WordRushPromptMode
  difficulty: WordRushDifficulty
  promptSetterId: string | null
  usedPairs: string[]
}): Partial<WordRushSession> {
  const activeTeam = teamForTurnIndex(opts.turnIndex, opts.numTeams)
  const currentRound = currentTeamRoundNumber(opts.turnIndex, opts.numTeams)
  const minWordLength = wordRushMinLengthForRound(currentRound, opts.difficulty)
  const minHint = wordRushMinLengthHint(minWordLength)
  const auto = opts.promptMode === 'automatic' ? nextAutoPrompt(opts.usedPairs, minWordLength) : null
  const awaiting = opts.promptMode === 'manual' && !auto
  return {
    phase: awaiting ? 'awaiting_prompt' : 'playing',
    turn_index: opts.turnIndex,
    current_round: currentRound,
    active_team: activeTeam,
    difficulty: opts.difficulty,
    min_word_length: minWordLength,
    prompt_setter_player_id: opts.promptSetterId,
    start_letter: auto?.start ?? null,
    end_letter: auto?.end ?? null,
    prompt_index: 0,
    turn_deadline_at: deadline(opts.turnSeconds),
    intermission_deadline_at: null,
    status_message: awaiting
      ? `Round ${currentRound} — ${teamLabel(activeTeam)} enter the first letter pair${minHint}`
      : `Round ${currentRound} — ${teamLabel(activeTeam)} — Starts with ${auto!.start.toUpperCase()}, Ends with ${auto!.end.toUpperCase()}${minHint}`,
    used_pairs: auto ? [...opts.usedPairs, auto.key] : opts.usedPairs,
  }
}

function buildIndividualRoundStart(opts: {
  roundIndex: number
  totalRounds: number
  turnSeconds: number
  promptMode: WordRushPromptMode
  difficulty: WordRushDifficulty
  promptSetterId: string | null
  usedPairs: string[]
}): Partial<WordRushSession> {
  const currentRound = opts.roundIndex + 1
  const minWordLength = wordRushMinLengthForRound(currentRound, opts.difficulty)
  const minHint = wordRushMinLengthHint(minWordLength)
  const auto = opts.promptMode === 'automatic' ? nextAutoPrompt(opts.usedPairs, minWordLength) : null
  const awaiting = opts.promptMode === 'manual' && !auto
  return {
    phase: awaiting ? 'awaiting_prompt' : 'playing',
    turn_index: opts.roundIndex,
    current_round: currentRound,
    active_team: 0,
    difficulty: opts.difficulty,
    min_word_length: minWordLength,
    prompt_setter_player_id: opts.promptSetterId,
    start_letter: auto?.start ?? null,
    end_letter: auto?.end ?? null,
    prompt_index: 0,
    turn_deadline_at: deadline(opts.turnSeconds),
    intermission_deadline_at: null,
    status_message: awaiting
      ? `Round ${currentRound} — enter the letter pair${minHint}`
      : `Round ${currentRound} — Starts with ${auto!.start.toUpperCase()}, Ends with ${auto!.end.toUpperCase()}${minHint}`,
    used_pairs: auto ? [...opts.usedPairs, auto.key] : opts.usedPairs,
  }
}

export async function initializeWordRushGame(
  supabase: SupabaseClient,
  gameId: string,
  playerIds: string[]
): Promise<{ error?: string; internal?: boolean }> {
  const { data: game, error: gameError } = await supabase
    .from('games')
    .select(
      'word_rush_mode, word_rush_prompt_mode, word_rush_difficulty, word_rush_num_teams, rounds_count, timer_seconds, pool_usage'
    )
    .eq('id', gameId)
    .maybeSingle()
  if (gameError || !game) return internalFailure('word-rush:initialize:game', gameError)

  const mode = clampWordRushMode(game.word_rush_mode)
  const promptMode = clampWordRushPromptMode(game.word_rush_prompt_mode)
  const difficulty = clampWordRushDifficulty(game.word_rush_difficulty)
  const numTeams = clampWordRushTeams(game.word_rush_num_teams)
  const totalRounds = clampWordRushRounds(game.rounds_count)
  const turnSeconds = clampWordRushTurnSeconds(game.timer_seconds)
  const initialUsedPairs =
    promptMode === 'automatic'
      ? wordRushPriorUsedPairsForNewGame(readWordRushUsedPairsFromPoolUsage(game.pool_usage), validLetterPairCount())
      : []

  const roster: string[] = playerIds

  if (mode === 'individual') {
    if (playerIds.length < WORD_RUSH_MIN_PLAYERS_INDIVIDUAL) {
      return { error: `Need at least ${WORD_RUSH_MIN_PLAYERS_INDIVIDUAL} players to start` }
    }
    const rows = playerIds.map((player_id) => ({ game_id: gameId, player_id, team: 1, score: 0 }))
    const { error: seedError } = await supabase
      .from('word_rush_players')
      .upsert(rows, { onConflict: 'game_id,player_id' })
    if (seedError) return internalFailure('word-rush:initialize:seed', seedError)
  } else {
    if (playerIds.length < WORD_RUSH_MIN_PLAYERS) {
      return { error: `Need at least ${WORD_RUSH_MIN_PLAYERS} players to start` }
    }
    let existingRows: Awaited<ReturnType<typeof loadTeamRows>>
    try {
      existingRows = await loadTeamRows(supabase, gameId)
    } catch (err) {
      return internalFailure('word-rush:initialize:teams', err)
    }
    const assignment = balanceWordRushTeams(playerIds, existingRows, numTeams)
    const existingIds = new Set(existingRows.map((r) => r.player_id))
    const newRows = [...assignment.entries()]
      .filter(([player_id]) => !existingIds.has(player_id))
      .map(([player_id, team]) => ({ game_id: gameId, player_id, team, score: 0 }))
    if (newRows.length > 0) {
      const { error: assignError } = await supabase
        .from('word_rush_players')
        .upsert(newRows, { onConflict: 'game_id,player_id' })
      if (assignError) return internalFailure('word-rush:initialize:assign', assignError)
    }
    let teamRows = existingRows
    if (newRows.length > 0) {
      try {
        teamRows = await loadTeamRows(supabase, gameId)
      } catch (err) {
        return internalFailure('word-rush:initialize:teams', err)
      }
    }
    const ready = wordRushLobbyReady(teamRows, numTeams, mode)
    if (!ready.ok) return { error: ready.error }
  }

  const promptSetterId =
    mode === 'individual' && promptMode === 'manual' ? promptSetterForIndividualRound(roster, 0) : null

  let teamPromptSetter: string | null = null
  if (mode === 'team' && promptMode === 'manual') {
    try {
      teamPromptSetter = promptSetterForTeamRound(teamRoster(await loadTeamRows(supabase, gameId)).get(1) ?? [], 0)
    } catch (err) {
      return internalFailure('word-rush:initialize:teams', err)
    }
  }

  const startPartial =
    mode === 'individual'
      ? buildIndividualRoundStart({
          roundIndex: 0,
          totalRounds,
          turnSeconds,
          promptMode,
          difficulty,
          promptSetterId,
          usedPairs: initialUsedPairs,
        })
      : buildTeamTurnStart({
          turnIndex: 0,
          numTeams,
          totalRounds,
          turnSeconds,
          promptMode,
          difficulty,
          promptSetterId: teamPromptSetter,
          usedPairs: initialUsedPairs,
        })

  const row = {
    mode,
    prompt_mode: promptMode,
    num_teams: numTeams,
    total_rounds: totalRounds,
    turn_seconds: turnSeconds,
    roster,
    status: 'active' as const,
    ...startPartial,
    updated_at: new Date().toISOString(),
  }

  const { data: existing } = await supabase.from('word_rush_sessions').select('id').eq('game_id', gameId).maybeSingle()
  const { error } = existing
    ? await supabase.from('word_rush_sessions').update(row).eq('game_id', gameId)
    : await supabase.from('word_rush_sessions').insert({ ...row, game_id: gameId })
  if (error) return internalFailure('word-rush:initialize:session', error)
  return {}
}

export async function processWordRushPrompt(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  startLetter: string,
  endLetter: string,
  requestedMinWordLength?: number
): Promise<{ error?: string; internal?: boolean }> {
  const { session, error, internal } = await loadSession(supabase, gameId)
  if (error) return { error, internal }
  if (!session || session.status === 'finished') return { error: 'Game not active' }
  if (session.phase !== 'awaiting_prompt') return { error: 'Not waiting for a prompt right now' }
  if (session.prompt_setter_player_id !== playerId) return { error: 'Only the prompt setter can enter letters' }

  const start = startLetter.trim().toLowerCase()
  const end = endLetter.trim().toLowerCase()
  if (!/^[a-z]$/.test(start) || !/^[a-z]$/.test(end)) {
    return { error: 'Enter a single letter for start and end' }
  }
  if (start === end) return { error: 'Start and end letters must be different' }

  const floor = wordRushMinLengthForRound(session.current_round, session.difficulty)
  const minWordLength = clampWordRushManualMinLength(requestedMinWordLength, floor)
  if (!pairSupportsMinLengthForLetters(start, end, minWordLength)) {
    return {
      error: `No dictionary words of ${minWordLength}+ letters for ${start.toUpperCase()}…${end.toUpperCase()}`,
    }
  }

  const key = letterPairKey(start, end)
  const minHint = wordRushMinLengthHint(minWordLength)
  const { data: claimed } = await supabase
    .from('word_rush_sessions')
    .update({
      phase: 'playing',
      start_letter: start,
      end_letter: end,
      min_word_length: minWordLength,
      used_pairs: [...session.used_pairs, key],
      status_message: `Starts with ${start.toUpperCase()}, Ends with ${end.toUpperCase()}${minHint}`,
      updated_at: new Date().toISOString(),
    })
    .eq('game_id', gameId)
    // Bound to the session this call inspected: a replacement session (Play Again reuses the game id and can reuse the
    // turn index) must match no row.
    .eq('id', session.id)
    // ...and to the setter this call checked: a setter change (the setter left and another was assigned) keeps the phase and
    // the turn, so without this a request from the removed setter could still store the letters.
    .eq('prompt_setter_player_id', playerId)
    .eq('phase', 'awaiting_prompt')
    .eq('turn_index', session.turn_index)
    .select('id')

  if (!claimed?.length) {
    // (bound to the session this call inspected: a replacement session's owed effects are not resumed by a stale request)
    const { session: now } = await loadSession(supabase, gameId, session.id)
    if (
      now &&
      now.id === session.id &&
      now.turn_index === session.turn_index &&
      now.phase === 'awaiting_prompt' &&
      now.prompt_setter_player_id !== playerId
    ) {
      return { error: 'Only the prompt setter can enter letters' }
    }
    return { error: 'Prompt already set' }
  }
  return {}
}

export async function processWordRushSubmit(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  text: string
): Promise<{ error?: string; correct?: boolean; points?: number; message?: string; internal?: boolean }> {
  const { session, error, internal } = await loadSession(supabase, gameId)
  if (error) return { error, internal }
  if (!session || session.status === 'finished') return { error: 'Game not active' }
  if (session.phase === 'intermission') {
    return {
      error:
        session.mode === 'individual'
          ? 'This round has ended — wait for the next one'
          : 'This run has ended — wait for the next team',
    }
  }
  if (session.phase !== 'playing') return { error: 'Not accepting answers right now' }
  if (!session.start_letter || !session.end_letter) return { error: 'No active prompt' }

  let teamRows: Awaited<ReturnType<typeof loadTeamRows>>
  try {
    teamRows = await loadTeamRows(supabase, gameId)
  } catch (err) {
    // Nothing was written: a retryable internal failure (the endpoint's JSON error), never an unhandled throw.
    return internalFailure('word-rush:submit:teams', err)
  }
  const mine = teamRows.find((r) => r.player_id === playerId)
  if (!mine) return { error: 'You are not in this game' }

  if (session.mode === 'team') {
    if (mine.team !== session.active_team) return { error: "It's not your team's turn" }
    if (session.prompt_setter_player_id === playerId && session.prompt_mode === 'manual') {
      return { error: 'Prompt setter enters letters, not answers' }
    }
  } else {
    if (session.prompt_mode === 'manual' && session.prompt_setter_player_id === playerId) {
      return { error: 'You are setting the prompt this round' }
    }
    const { data: existing } = await supabase
      .from('word_rush_answers')
      .select('id, correct')
      .eq('game_id', gameId)
      .eq('turn_index', session.turn_index)
      .eq('player_id', playerId)
      .maybeSingle()
    if (existing?.correct) return { error: 'You already got this round right' }
  }

  const guess = text.trim()
  if (!guess) return { error: 'Answer is empty' }

  const normalized = normalizeWordRushWord(guess)
  const minWordLength = session.min_word_length ?? wordRushMinLengthForRound(session.current_round, session.difficulty)
  const rejectReason = wordRushWordRejectReason(guess, session.start_letter, session.end_letter, minWordLength)
  if (rejectReason) return { correct: false, message: rejectReason }

  if (session.mode === 'individual') {
    const points = wordRushIndividualGuessPoints(session.turn_deadline_at, session.turn_seconds, normalized.length)

    // One transaction: re-checks the round is still open (it may have closed since the read
    // above), writes the answer and adds the score. Parallel identical submits all pass the
    // pre-check; exactly one is recorded and scored. If scoring fails the answer rolls back so
    // the player can retry instead of being stuck with a correct answer and no points.
    const { data: outcome, error: recordError } = await supabase.rpc('word_rush_record_individual_answer', {
      p_game_id: gameId,
      p_player_id: playerId,
      p_turn_index: session.turn_index,
      p_prompt_index: session.prompt_index,
      p_round: session.current_round,
      p_team: mine.team,
      p_start_letter: session.start_letter,
      p_end_letter: session.end_letter,
      p_text: guess.slice(0, 80),
      p_points: points,
      // Bound to the session this call inspected (a replay can reuse the turn and prompt indexes).
      p_session_id: session.id,
    })
    if (recordError) {
      return internalFailure('word-rush individual answer', recordError, 'Could not record your answer')
    }
    if (outcome === 'round_closed') return { error: 'This round has ended — wait for the next one' }
    if (outcome === 'left') return { error: 'You are not in this game' }
    if (outcome === 'already_correct') return { error: 'You already got this round right' }
    if (outcome !== 'recorded') {
      return internalFailure(
        'word-rush individual answer',
        new Error(`unexpected outcome ${String(outcome)}`),
        'Could not record your answer'
      )
    }

    const { data: roundAnswers } = await supabase
      .from('word_rush_answers')
      .select('player_id, turn_index, correct')
      .eq('game_id', gameId)
      .eq('turn_index', session.turn_index)

    if (
      allWordRushIndividualPlayersSubmitted(
        session,
        (roundAnswers ?? []) as Array<{ player_id: string; turn_index: number; correct: boolean }>
      )
    ) {
      const endResult = await endIndividualRound(supabase, gameId, session)
      if (endResult.error) return endResult
    }

    return { correct: true, points }
  }

  const name = await playerName(supabase, gameId, playerId)
  const auto = session.prompt_mode === 'automatic' ? nextAutoPrompt(session.used_pairs, session.min_word_length) : null
  const nextPhase: WordRushPhase = session.prompt_mode === 'manual' ? 'awaiting_prompt' : 'playing'
  const minHint = wordRushMinLengthHint(session.min_word_length)

  // ONE transaction: claims the current prompt, checks the player has not LEFT (a recorded leave refuses the answer), and inserts
  // the answer. A refused answer never advances the prompt and a failed insert rolls the claim back.
  const { data: outcome, error: recordError } = await supabase.rpc('word_rush_record_team_answer', {
    p_game_id: gameId,
    p_session_id: session.id,
    p_player_id: playerId,
    p_turn_index: session.turn_index,
    p_prompt_index: session.prompt_index,
    p_round: session.current_round,
    p_team: mine.team,
    p_start_letter: session.start_letter,
    p_end_letter: session.end_letter,
    p_text: guess.slice(0, 80),
    p_next_phase: nextPhase,
    p_next_start_letter: auto?.start ?? null,
    p_next_end_letter: auto?.end ?? null,
    p_next_used_pairs: auto ? [...session.used_pairs, auto.key] : session.used_pairs,
    p_status_message: `${name} got it! ${auto ? `Starts with ${auto.start.toUpperCase()}, Ends with ${auto.end.toUpperCase()}${minHint}` : 'Next letters…'}`,
  })
  if (recordError) return internalFailure('word-rush team answer', recordError, 'Could not record your answer')
  if (outcome === 'round_closed') return { error: 'This run has ended — wait for the next team' }
  if (outcome === 'prompt_taken') return { error: 'Your team already solved this pair — check the new letters' }
  if (outcome === 'left') return { error: 'You are not in this game' }
  if (outcome === 'session_changed') return { error: 'This run has ended — wait for the next team' }
  if (outcome !== 'recorded') {
    return internalFailure(
      'word-rush team answer',
      new Error(`unexpected outcome ${String(outcome)}`),
      'Could not record your answer'
    )
  }

  return { correct: true }
}

async function endTeamTurn(
  supabase: SupabaseClient,
  gameId: string,
  session: WordRushSession,
  retry = false
): Promise<{ error?: string; internal?: boolean; finished?: boolean }> {
  const totalTeamTurns = wordRushTotalTeamTurns(session.num_teams, session.total_rounds)

  const { count } = await supabase
    .from('word_rush_answers')
    .select('id', { count: 'exact', head: true })
    .eq('game_id', gameId)
    .eq('team', session.active_team)
    .eq('team_turn_index', session.turn_index)
    .eq('correct', true)

  const teamScore = count ?? 0
  const finishedRound = session.current_round
  let teamRows: Awaited<ReturnType<typeof loadTeamRows>>
  try {
    // The team membership is computed from the leavers THIS session read observed, and the advance below only applies while they
    // are still exactly those: a leave recorded (or a seat deleted) meanwhile changes them, the write matches nothing, and the
    // transition is recomputed once from the current session.
    teamRows = await loadTeamRows(supabase, gameId, session.leavers ?? [])
  } catch (err) {
    return internalFailure('word-rush:end-team-turn:teams', err)
  }

  // Skip any team that can no longer field a turn; once at most one team can
  // still play, the game is decided.
  const playable = new Set(wordRushPlayableTeams(teamRoster(teamRows), session.num_teams, session.prompt_mode))
  const nextTurn =
    playable.size <= 1
      ? totalTeamTurns
      : nextPlayableTeamTurnIndex(session.turn_index + 1, session.num_teams, session.total_rounds, playable)

  if (nextTurn >= totalTeamTurns) {
    const message = playable.size <= 1 ? 'Not enough teams left to continue' : 'All rounds complete!'
    return finishWordRushGame(supabase, gameId, session, message)
  }

  const nextTeam = teamForTurnIndex(nextTurn, session.num_teams)
  const nextRound = currentTeamRoundNumber(nextTurn, session.num_teams)
  const roundIndex = teamRoundIndexFromTurn(nextTurn, session.num_teams)
  const promptSetter =
    session.prompt_mode === 'manual'
      ? promptSetterForTeamRound(teamRoster(teamRows).get(nextTeam) ?? [], roundIndex)
      : null

  const nextStart = buildTeamTurnStart({
    turnIndex: nextTurn,
    numTeams: session.num_teams,
    totalRounds: session.total_rounds,
    turnSeconds: session.turn_seconds,
    promptMode: session.prompt_mode,
    difficulty: session.difficulty,
    promptSetterId: promptSetter,
    usedPairs: session.used_pairs,
  })

  const statusMessage =
    nextRound > finishedRound
      ? `Round ${finishedRound} complete — ${teamLabel(session.active_team)} scored ${teamScore}. Round ${nextRound} — ${teamLabel(nextTeam)} is up`
      : `${teamLabel(session.active_team)} scored ${teamScore}! ${teamLabel(nextTeam)} is up next`

  const { data: advanced, error } = await supabase
    .from('word_rush_sessions')
    .update({
      ...nextStart,
      status_message: statusMessage,
      intermission_deadline_at: deadline(WORD_RUSH_BREAK_SECONDS),
      phase: 'intermission',
      updated_at: new Date().toISOString(),
    })
    .eq('game_id', gameId)
    // Bound to the session this call inspected: a replacement session (Play Again reuses the game id and can reuse the
    // turn index) must match no row.
    .eq('id', session.id)
    .eq('turn_index', session.turn_index)
    // ...and never over a session that has been finished meanwhile (a leave's reconciliation claimed the finish).
    .neq('status', 'finished')
    // ...and only while the leavers are the ones the membership was computed from.
    .filter('leavers', 'eq', `{${(session.leavers ?? []).join(',')}}`)
    .select('id')
  if (error) return internalFailure('word-rush:end-team-turn', error)
  if (!advanced?.length && !retry) {
    const { session: now } = await loadSession(supabase, gameId, session.id)
    if (
      now &&
      now.id === session.id &&
      now.turn_index === session.turn_index &&
      now.status !== 'finished' &&
      (now.phase === 'playing' || now.phase === 'awaiting_prompt')
    ) {
      return endTeamTurn(supabase, gameId, now, true)
    }
  }
  return {}
}

async function endIndividualRound(
  supabase: SupabaseClient,
  gameId: string,
  session: WordRushSession,
  retry = false
): Promise<{ error?: string; internal?: boolean; finished?: boolean }> {
  const { data: correctGuesses, error: guessesError } = await supabase
    .from('word_rush_answers')
    .select('player_id, created_at, text')
    .eq('game_id', gameId)
    .eq('turn_index', session.turn_index)
    .eq('correct', true)
  if (guessesError) return internalFailure('word-rush:end-individual-round:guesses', guessesError)

  const setterId = session.prompt_setter_player_id
  const guessedCount = tallyIndividualGuesses(
    correctGuesses,
    setterId,
    session.turn_deadline_at,
    session.turn_seconds
  ).count

  const nextRound = session.turn_index + 1
  const isLastRound = nextRound >= session.total_rounds
  const nextSetter =
    isLastRound || session.prompt_mode !== 'manual' ? null : promptSetterForIndividualRound(session.roster, nextRound)

  const nextStart = isLastRound
    ? null
    : buildIndividualRoundStart({
        roundIndex: nextRound,
        totalRounds: session.total_rounds,
        turnSeconds: session.turn_seconds,
        promptMode: session.prompt_mode,
        difficulty: session.difficulty,
        promptSetterId: nextSetter,
        usedPairs: session.used_pairs,
      })

  const statusMessage = isLastRound
    ? 'All rounds complete!'
    : `Round ${session.current_round} complete — ${guessedCount} guessed it`

  // What the round's effects need once this row has moved on to the next round. Written in the same
  // UPDATE as the claim so "round closed" and "effects owed" can never be out of step.
  const pending: WordRushRoundFinalize = {
    session_id: session.id,
    turn_index: session.turn_index,
    round: session.current_round,
    setter_id: setterId,
    is_last: isLastRound,
    turn_deadline_at: session.turn_deadline_at,
    turn_seconds: session.turn_seconds,
    awarded: false,
  }

  const { data: claimed, error } = await supabase
    .from('word_rush_sessions')
    .update({
      ...(isLastRound
        ? {
            phase: 'finished' as const,
            status: 'finished' as const,
            status_message: statusMessage,
            turn_deadline_at: null,
            intermission_deadline_at: null,
          }
        : {
            ...nextStart,
            phase: 'intermission' as const,
            intermission_deadline_at: deadline(WORD_RUSH_ROUND_RESULTS_SECONDS),
            status_message: statusMessage,
          }),
      round_finalize: pending,
      updated_at: new Date().toISOString(),
    })
    .eq('game_id', gameId)
    .eq('id', session.id)
    .eq('turn_index', session.turn_index)
    .in('phase', ['playing', 'awaiting_prompt'])
    // ...and to the setter whose prompt this close observed: the marker records THAT setter for the mirror points, so a setter
    // who changed meanwhile (the setter left and another opened the prompt) must not be credited to the old one.
    .filter('prompt_setter_player_id', setterId === null ? 'is' : 'eq', setterId === null ? null : setterId)
    // Never overwrite a previous round's still-owed effects (loadSession resumes them first).
    .is('round_finalize', null)
    .select('id')

  if (error) return internalFailure('word-rush:end-individual-round', error)
  if (!claimed?.length) {
    // Lost: either another request closed the round (nothing left to do) or the setter changed under this close: re-decide
    // ONCE from the current session, so the marker names the setter who really set the prompt.
    if (!retry) {
      const { session: now } = await loadSession(supabase, gameId, session.id)
      if (
        now &&
        now.id === session.id &&
        now.turn_index === session.turn_index &&
        now.status !== 'finished' &&
        (now.phase === 'playing' || now.phase === 'awaiting_prompt') &&
        now.prompt_setter_player_id !== session.prompt_setter_player_id
      ) {
        return endIndividualRound(supabase, gameId, now, true)
      }
    }
    return {}
  }

  // Answer admission checks the phase under a row lock, so once the claim has landed no new answer
  // can be admitted: finalization reads the final answer set. It is safe to fail from here on — the
  // marker stays and the next request that loads the session resumes it (see loadSession). The
  // round itself has ended, so report success to this caller.
  const finalized = await runRoundFinalization(supabase, gameId, pending)
  // `finished`: THIS call closed the last round AND its finalization won the game-row transition, so the game finish is
  // its own (an independent finish that landed first, or a finalization that must be resumed, is not).
  return { finished: isLastRound && finalized.gameFinishWon === true }
}

/**
 * Resume the effects of a round that was closed but not finalized, for one game. Safe to call at any
 * time and from anyone: it only completes work the marker says is owed, every step is idempotent, and
 * it does nothing when no marker is set. Unlike loadSession's silent resume this reports the outcome,
 * and it does not look at games.status (the marker can outlive the game finish if clearing it failed).
 */
export async function resumeWordRushFinalization(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ resumed: boolean; error?: string; internal?: boolean }> {
  const { data, error } = await supabase
    .from('word_rush_sessions')
    .select('round_finalize')
    .eq('game_id', gameId)
    .maybeSingle()
  if (error) return { resumed: false, ...internalFailure('word-rush:resume-finalization:load', error) }
  const pending = (data as { round_finalize?: WordRushRoundFinalize | null } | null)?.round_finalize
  if (!pending) return { resumed: false }
  const result = await runRoundFinalization(supabase, gameId, pending)
  if (result.error) return { resumed: false, ...result }
  return { resumed: true }
}

/**
 * Server-side backstop: resume every game's pending finalization, with no client involved. Needed
 * because after the last round the session is `finished`, so the clients' timers stop and nothing
 * else would load the session again. Bounded per call; the next tick takes the rest.
 */
export async function resumeAllWordRushFinalizations(
  supabase: SupabaseClient,
  limit = 20
): Promise<{ resumed: number; failed: number }> {
  // Players who left and whose seat deletion is still owed (their leave was recorded, the process died, or the finished
  // game's bookkeeping was still running): completed here as well, with no client involved.
  const leaves = await completeAllWordRushLeaves(supabase, limit)
  const { data, error } = await supabase
    .from('word_rush_sessions')
    .select('game_id, round_finalize')
    .not('round_finalize', 'is', null)
    .limit(limit)
  if (error) {
    internalFailure('word-rush:resume-all-finalizations', error)
    return { resumed: leaves.completed, failed: leaves.failed + 1 }
  }
  let resumed = 0
  let failed = 0
  for (const row of (data ?? []) as Array<{ game_id: string; round_finalize: WordRushRoundFinalize | null }>) {
    if (!row.round_finalize) continue
    const result = await runRoundFinalization(supabase, row.game_id, row.round_finalize)
    if (result.error) failed += 1
    else resumed += 1
  }
  return { resumed: resumed + leaves.completed, failed: failed + leaves.failed }
}

/**
 * Complete the recorded leaves of every game that has any. A seat the database keeps on purpose (a finish with a result: the
 * leave record is dropped there, so it is not swept again) or cannot delete yet (an ambiguous participant, round effects or
 * bookkeeping still owed) must not hide the games behind it, so the sweep looks at a window several times wider than the
 * work it does per tick, oldest first, and counts only what it actually completed (a deleted seat) or failed (an error);
 * a seat that is merely blocked is neither.
 */
async function completeAllWordRushLeaves(
  supabase: SupabaseClient,
  limit: number
): Promise<{ completed: number; failed: number }> {
  const { data, error } = await supabase
    .from('word_rush_sessions')
    .select('game_id')
    .neq('leavers', '{}')
    .order('updated_at', { ascending: true })
    .limit(limit * 5)
  if (error) {
    internalFailure('word-rush:complete-all-leaves', error)
    return { completed: 0, failed: 1 }
  }
  let completed = 0
  let failed = 0
  for (const row of (data ?? []) as Array<{ game_id: string }>) {
    const result = await completeWordRushLeaves(supabase, row.game_id)
    // Independent: deletions that committed before a later error still count as completed work.
    if (Object.values(result.statuses).some((st) => st === 'deleted')) completed += 1
    if (result.error) failed += 1
  }
  return { completed, failed }
}

async function finishWordRushGame(
  supabase: SupabaseClient,
  gameId: string,
  session: WordRushSession,
  message: string
): Promise<{ error?: string; internal?: boolean; finished?: boolean }> {
  // The session finish and the owed game flip are made durable TOGETHER: the claim writes a marker (no points are owed here,
  // so it is already `awarded`) that the round-finalization machinery resumes whenever anyone loads the session or the
  // cron backstop runs. A game flip that fails (or a process that dies) after the session is finished therefore never
  // leaves the game `active` forever.
  const pending: WordRushRoundFinalize = {
    session_id: session.id,
    turn_index: session.turn_index,
    round: session.current_round,
    setter_id: null,
    is_last: true,
    turn_deadline_at: null,
    turn_seconds: session.turn_seconds,
    awarded: true,
  }
  const { data: claimed, error } = await supabase
    .from('word_rush_sessions')
    .update({
      phase: 'finished',
      status: 'finished',
      status_message: message,
      turn_deadline_at: null,
      intermission_deadline_at: null,
      round_finalize: pending,
      updated_at: new Date().toISOString(),
    })
    .eq('game_id', gameId)
    // The session the caller inspected: a stale call matches nothing (a replacement session is never marked finished).
    .eq('id', session.id)
    .neq('status', 'finished')
    // Never overwrite a previous round's still-owed effects (loadSession resumes them first).
    .is('round_finalize', null)
    .select('id')
  if (error) return internalFailure('word-rush:finish', error)
  if (!claimed?.length) return {}
  // Bound to the session this claim won (a stale call must never finish a replacement session started on the same game id);
  // the finish function also writes the bookkeeping marker and records the leaver's owed seat deletion itself.
  const finalized = await runRoundFinalization(supabase, gameId, pending)
  if (finalized.error) {
    // Resumable: the marker is durable. Reported to the caller as "not (yet) finished by this call".
    console.error(`word-rush:finish: game finish for ${gameId} is pending and will be resumed`, finalized.error)
  }
  return { finished: finalized.gameFinishWon === true }
}

export async function finishWordRushGameEarly(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ error?: string; internal?: boolean }> {
  const { session, error, internal } = await loadSession(supabase, gameId)
  if (error) return { error, internal }
  if (!session || session.status === 'finished') return {}

  const { error: updateError } = await supabase
    .from('word_rush_sessions')
    .update({
      phase: 'finished',
      status: 'finished',
      status_message: 'Host ended the game',
      turn_deadline_at: null,
      intermission_deadline_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('game_id', gameId)
    // Bound to the session this call inspected: a replacement session (Play Again reuses the game id and can reuse the
    // turn index) must match no row.
    .eq('id', session.id)
    .neq('status', 'finished')
  if (updateError) return internalFailure('word-rush:finish-early', updateError)
  return {}
}

export async function processWordRushEndRoundEarly(
  supabase: SupabaseClient,
  gameId: string,
  hostToken: string
): Promise<{ error?: string; internal?: boolean }> {
  const { data: game } = await supabase.from('games').select('host_token, status').eq('id', gameId).maybeSingle()
  if (!game) return { error: 'Game not found' }
  if (game.host_token !== hostToken) return { error: 'Invalid host token' }
  if (game.status !== 'active') return { error: 'Game not active' }

  const { session, error, internal } = await loadSession(supabase, gameId)
  if (error) return { error, internal }
  if (!session || session.status === 'finished') return { error: 'Game not active' }
  if (session.phase !== 'playing' && session.phase !== 'awaiting_prompt') {
    return { error: 'Round already ended' }
  }

  // The `finished` marker is for the removal sync only; these callers report just the outcome.
  const ended =
    session.mode === 'team'
      ? await endTeamTurn(supabase, gameId, session)
      : await endIndividualRound(supabase, gameId, session)
  return ended.error ? { error: ended.error, internal: ended.internal } : {}
}

export async function processWordRushExpireTurn(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ error?: string; internal?: boolean }> {
  const { session, error, internal } = await loadSession(supabase, gameId)
  if (error) return { error, internal }
  if (!session || session.status === 'finished') return {}
  if (session.phase !== 'playing' && session.phase !== 'awaiting_prompt') return {}
  if (!session.turn_deadline_at) return {}
  if (new Date(session.turn_deadline_at).getTime() > Date.now()) return {}

  // The `finished` marker is for the removal sync only; these callers report just the outcome.
  const ended =
    session.mode === 'team'
      ? await endTeamTurn(supabase, gameId, session)
      : await endIndividualRound(supabase, gameId, session)
  return ended.error ? { error: ended.error, internal: ended.internal } : {}
}

function individualPlayingStatusMessage(
  session: Pick<WordRushSession, 'current_round' | 'start_letter' | 'end_letter' | 'min_word_length'>
): string {
  const minHint = wordRushMinLengthHint(session.min_word_length)
  if (session.start_letter && session.end_letter) {
    return `Round ${session.current_round} — Starts with ${session.start_letter.toUpperCase()}, Ends with ${session.end_letter.toUpperCase()}${minHint}`
  }
  return `Round ${session.current_round} — enter the letter pair${minHint}`
}

export async function processWordRushAdvance(
  supabase: SupabaseClient,
  gameId: string,
  hostToken?: string
): Promise<{ error?: string; internal?: boolean }> {
  const { session, error, internal } = await loadSession(supabase, gameId)
  if (error) return { error, internal }
  if (!session || session.status === 'finished') return { error: 'Game not active' }
  if (session.phase !== 'intermission') return { error: 'Not in intermission' }

  if (hostToken) {
    const { data: game } = await supabase.from('games').select('host_token').eq('id', gameId).maybeSingle()
    if (game?.host_token !== hostToken) return { error: 'Invalid host token' }
  } else if (session.intermission_deadline_at && new Date(session.intermission_deadline_at).getTime() > Date.now()) {
    return {}
  }

  const nextPhase = session.start_letter ? 'playing' : 'awaiting_prompt'
  const statusMessage =
    session.mode === 'individual'
      ? individualPlayingStatusMessage(session)
      : nextPhase === 'playing' && session.start_letter && session.end_letter
        ? `Round ${session.current_round} — ${teamLabel(session.active_team)} — Starts with ${session.start_letter.toUpperCase()}, Ends with ${session.end_letter.toUpperCase()}${wordRushMinLengthHint(session.min_word_length)}`
        : session.status_message

  // The setter was prepared when the round ended; someone who LEFT during the intermission is no longer eligible (the database
  // only replaces the setter of a round that is already awaiting its prompt). Revalidate against the CURRENT roster / team and
  // pick a replacement for a manual round; automatic prompts have no setter.
  let replacementSetter: { id: string | null } | null = null
  if (nextPhase === 'awaiting_prompt' && session.prompt_mode === 'manual') {
    let members: string[]
    try {
      members =
        session.mode === 'individual'
          ? session.roster
          : (teamRoster(await loadTeamRows(supabase, gameId)).get(session.active_team) ?? [])
    } catch (err) {
      // Nothing was written: a retryable internal failure, answered like every other failed read (never an unhandled throw).
      return internalFailure('word-rush:advance:teams', err)
    }
    if (!session.prompt_setter_player_id || !members.includes(session.prompt_setter_player_id)) {
      replacementSetter = {
        id:
          session.mode === 'individual'
            ? promptSetterForIndividualRound(session.roster, session.turn_index)
            : promptSetterForTeamRound(members, teamRoundIndexFromTurn(session.turn_index, session.num_teams)),
      }
    }
  }

  // A prepared TEAM turn opens only if that team can still field it: players who left during the intermission (leave
  // reconciliation skips a session that is between turns) may have emptied it. Then the team is skipped, or the game finished,
  // by the same rules as any other turn end.
  if (session.mode === 'team') {
    try {
      const rows = await loadTeamRows(supabase, gameId, session.leavers ?? [])
      const playable = new Set(wordRushPlayableTeams(teamRoster(rows), session.num_teams, session.prompt_mode))
      if (!playable.has(session.active_team)) {
        const skipped = await endTeamTurn(supabase, gameId, session)
        return skipped.error ? { error: skipped.error, internal: skipped.internal } : {}
      }
    } catch (err) {
      return internalFailure('word-rush:advance:team-eligibility', err)
    }
  }

  const { error: updateError } = await supabase
    .from('word_rush_sessions')
    .update({
      phase: nextPhase,
      intermission_deadline_at: null,
      status_message: statusMessage,
      ...(replacementSetter ? { prompt_setter_player_id: replacementSetter.id } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq('game_id', gameId)
    // Bound to the session this call inspected: a replacement session (Play Again reuses the game id and can reuse the
    // turn index) must match no row.
    .eq('id', session.id)
    // ...and to the turn it inspected: a round that opened and closed in between is another intermission.
    .eq('turn_index', session.turn_index)
    .eq('phase', 'intermission')
  if (updateError) return internalFailure('word-rush:advance', updateError)
  return {}
}

/**
 * Whether a Word Rush round can no longer be played with the players who are left, and if so ends it. Derived ONLY from the
 * current session (roster, answers, teams), never from who left: a round ends iff it cannot continue, so any runner that
 * finds the session in this state reaches the same decision and the ending itself is a compare-and-set on the turn, which
 * makes the whole step idempotent and resumable. Returns the error of whatever it could not apply (nothing is lost: the
 * decision is simply derived again next time).
 */
export async function reconcileWordRushRound(
  supabase: SupabaseClient,
  gameId: string,
  /** The session (uuid) the caller captured its leavers from: a replacement session is another runner's to reconcile. */
  expectedSessionId?: string
): Promise<{ error?: string; internal?: boolean; finished?: boolean }> {
  try {
    const { session, error, internal } = await loadSession(supabase, gameId, expectedSessionId)
    if (error) return { error, internal }
    if (!session || session.status === 'finished') return {}
    if (expectedSessionId && session.id !== expectedSessionId) return {}
    if (session.phase !== 'playing' && session.phase !== 'awaiting_prompt') return {}

    if (session.mode === 'individual') {
      const eligible = wordRushIndividualAnswerers(session)
      const { data: roundAnswers, error: answersError } = await supabase
        .from('word_rush_answers')
        .select('player_id, turn_index, correct')
        .eq('game_id', gameId)
        .eq('turn_index', session.turn_index)
      // An unreadable round is not "nobody answered".
      if (answersError) return internalFailure('word-rush:reconcile-round:answers', answersError)
      const answers = (roundAnswers ?? []) as Array<{ player_id: string; turn_index: number; correct: boolean }>
      if (eligible.length === 0 || allWordRushIndividualPlayersSubmitted(session, answers)) {
        return await endIndividualRound(supabase, gameId, session)
      }
      return {}
    }

    let teamRows: Awaited<ReturnType<typeof loadTeamRows>>
    try {
      teamRows = await loadTeamRows(supabase, gameId)
    } catch (err) {
      return internalFailure('word-rush:reconcile-round:teams', err)
    }
    const playable = new Set(wordRushPlayableTeams(teamRoster(teamRows), session.num_teams, session.prompt_mode))
    // The active team can no longer field a turn, or only one team remains: end this turn now (endTeamTurn skips the dead
    // team / finishes the game) rather than letting it run out the clock.
    if (playable.size <= 1 || !playable.has(session.active_team)) {
      return await endTeamTurn(supabase, gameId, session)
    }
    return {}
  } catch (err) {
    return internalFailure('word-rush:reconcile-round', err)
  }
}

/** What the database answered for one player's completion (`word_rush_remove_player`, stage `delete`). */
export type WordRushLeaveStatus =
  | 'deleted'
  | 'finalizing'
  | 'bookkeeping_owed'
  | 'game_finished'
  | 'host_ended'
  | 'participant_ambiguous'
  | 'not_left'
  | 'session_changed'
  | 'game_missing'

/**
 * Complete every recorded leave of a game: the recorded leavers are READ first, then the departures are decided for the round
 * (reconcileWordRushRound), then the seat of each captured player is deleted, as far as the database allows (it keeps a seat
 * while the round's owed effects or the finished game's bookkeeping still read the leaver's rows). A leave that is recorded
 * while this runs is not in the captured list, so no seat is deleted on the strength of a round decision that was made
 * without it: the next runner decides again and takes it. Safe to call at any time, from anyone; it only finishes what the
 * durable leavers list says is owed, and every step is idempotent. Never throws.
 */
export async function completeWordRushLeaves(
  supabase: SupabaseClient,
  gameId: string,
  /** The player whose own request is running this: a host-alone finish of THEIR seat is reported to that request, which owes its work. */
  opts: {
    ownPlayerId?: string
    /** The session the leave was RECORDED in (the leave stage's answer): a different current session is left to its own runner. */
    expectedSessionId?: string
  } = {}
): Promise<{
  error?: string
  internal?: boolean
  /** The current session is not the one the leave was recorded in: nothing was reconciled or deleted. */
  sessionChanged?: true
  statuses: Record<string, WordRushLeaveStatus>
  /** player id -> the `finished_at` of the host-alone finish the delete stage wrote instead of deleting that host's seat */
  hostEnded: Record<string, string>
}> {
  const statuses: Record<string, WordRushLeaveStatus> = {}
  const hostEnded: Record<string, string> = {}
  const { data, error } = await supabase
    .from('word_rush_sessions')
    .select('id, leavers')
    .eq('game_id', gameId)
    .maybeSingle()
  if (error) return { ...internalFailure('word-rush:complete-leaves:read', error), statuses, hostEnded }
  const captured = data as { id?: string; leavers?: string[] | null } | null
  const leavers = [...(captured?.leavers ?? [])]
  // A Play Again replaced the session the leave was recorded in: the new session's round decision and effects are not this
  // request's to run (and its own leavers belong to the runners that recorded them).
  if (opts.expectedSessionId && captured?.id !== opts.expectedSessionId) {
    return { sessionChanged: true, statuses, hostEnded }
  }
  // Nothing recorded in this pass: nothing to decide or delete (reconciling an open round here would be new work, not a leave's).
  if (leavers.length === 0) return { statuses, hostEnded }
  // Everything below is bound to THIS session: the round decision, and (under the database lock) each seat deletion. A replay
  // that replaced it while this runner was paused leaves the new session's record to the runner that reconciles it.
  const sessionId = captured?.id
  const decided = await reconcileWordRushRound(supabase, gameId, sessionId)
  if (decided.error) return { error: decided.error, internal: decided.internal, statuses, hostEnded }
  for (const playerId of leavers) {
    const { data: answer, error: deleteError } = await supabase.rpc('word_rush_remove_player', {
      p_game_id: gameId,
      p_player_id: playerId,
      p_stage: 'delete',
      ...(sessionId ? { p_session_id: sessionId } : {}),
    })
    if (deleteError) return { ...internalFailure('word-rush:complete-leaves:delete', deleteError), statuses, hostEnded }
    const result = answer as { status?: string; settled?: DeferredHostSettle; finished_at?: string } | null
    statuses[playerId] = (result?.status ?? 'game_missing') as WordRushLeaveStatus
    if (result?.settled) await finishDeferredHostSettle(supabase, gameId, result.settled)
    if (result?.status === 'host_ended' && result.finished_at) {
      hostEnded[playerId] = result.finished_at
      // The host's own request reports it (and owes the work); anyone else finishing the leave owes it here.
      if (playerId !== opts.ownPlayerId) {
        await finishDeferredHostSettle(supabase, gameId, {
          status: 'finished',
          finished_now: true,
          finished_at: result.finished_at,
        })
      }
    }
  }
  return { statuses, hostEnded }
}

/** What `settle_host_leave` answered inside the transaction that deleted a departed host's seat. */
type DeferredHostSettle = { status?: string; finished_now?: boolean; finished_at?: string }

/**
 * The handoff of a host whose seat deletion was deferred is settled by the database in the same transaction as the deletion
 * (word_rush_remove_player). When that settlement ENDED the game (nobody was left to take over) the finish owes what every
 * host-left finish owes: the post-finish bookkeeping (its marker is already durable) and the session-bound cleanup. Best-effort:
 * the settlement itself is committed and the marker keeps the bookkeeping recoverable, so nothing here is allowed to throw.
 */
async function finishDeferredHostSettle(supabase: SupabaseClient, gameId: string, settled: DeferredHostSettle) {
  if (settled.status !== 'finished' || !settled.finished_now || !settled.finished_at) return
  try {
    // Bound to the finish the settlement wrote: the claim matches only that finish's marker.
    await recoverFinishBookkeeping(supabase, gameId, settled.finished_at)
    const cleanup = await completeHostLeftCleanup(supabase, gameId, { finishedAt: settled.finished_at })
    if (cleanup.error)
      console.error(`word-rush: cleanup after a deferred host-left finish failed for ${gameId}`, cleanup.error)
  } catch (err) {
    console.error(`word-rush: post-finish work after a deferred host-left finish failed for ${gameId}`, err)
  }
}

export type WordRushLeaveOutcome =
  /**
   * `durableHandoff`: a departing host's handoff was recorded WITH the leave and is settled by the database in the transaction
   * that deletes the seat, so the caller must not settle it itself (now or earlier than that deletion).
   */
  | { status: 'deleted'; durableHandoff?: boolean }
  /** The leave is committed (off the roster, recorded) but the seat stays until what it owes is applied: a runner completes it. */
  | { status: 'pending'; durableHandoff?: boolean }
  | { status: 'game_finished' }
  | { status: 'host_ended'; finishedAt: string }
  | { status: 'participant_ambiguous' }
  /** A host leave of another generation: nothing was changed; the caller retries against the current one. */
  | { status: 'session_changed' }
  /** A lobby-only (host-initiated) removal of a game that has started: nothing was changed. */
  | { status: 'game_started' }
  | { status: 'error'; error: string; internal: boolean }

/**
 * A Word Rush player leaves. The database makes the leave DURABLE in one transaction (roster, prompt setter, the leavers list;
 * word_rush_remove_player, stage `leave`); the application then decides what it means for the round and asks the database to
 * complete the seat deletion (stage `delete`). A crash anywhere in between leaves a recorded leave that any runner finishes
 * (completeWordRushLeaves, called by the cron backstop and by Play Again), so there is nothing to compensate or roll back.
 */
export async function leaveWordRushPlayer(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  opts: {
    hostLeave?: { sessionsPlayed: number | null; sessionStartedAt: string | null; trackBookkeeping: boolean }
    /** A host-initiated removal (the participants endpoint): refused by the database once the game has left the lobby. */
    lobbyOnly?: boolean
  } = {}
): Promise<WordRushLeaveOutcome> {
  const { data, error } = await supabase.rpc('word_rush_remove_player', {
    p_game_id: gameId,
    p_player_id: playerId,
    p_stage: 'leave',
    ...(opts.lobbyOnly ? { p_lobby_only: true } : {}),
    ...(opts.hostLeave
      ? {
          p_host_leave: true,
          p_sessions_played: opts.hostLeave.sessionsPlayed,
          p_track_bookkeeping: opts.hostLeave.trackBookkeeping,
          p_session_started_at: opts.hostLeave.sessionStartedAt,
        }
      : {}),
  })
  if (error) return { status: 'error', ...internalFailure('word-rush:leave', error) }
  const answer = data as { status?: string; finished_at?: string; session_id?: string } | null
  switch (answer?.status) {
    case 'host_ended':
      return answer.finished_at ? { status: 'host_ended', finishedAt: answer.finished_at } : { status: 'game_finished' }
    case 'participant_ambiguous':
      return { status: 'participant_ambiguous' }
    case 'session_changed':
      return { status: 'session_changed' }
    case 'game_started':
      return { status: 'game_started' }
    case 'game_finished':
      return { status: 'game_finished' }
    case 'deleted':
      return { status: 'deleted' }
    case 'bookkeeping_owed':
    case 'finalizing':
      // Already recorded: the seat deletion waits for what the finish still owes.
      return { status: 'pending' }
    case 'left':
      break
    default:
      return { status: 'error', error: 'Could not finish leaving the game — try again', internal: true }
  }
  const completed = await completeWordRushLeaves(supabase, gameId, {
    ownPlayerId: playerId,
    ...(answer.session_id ? { expectedSessionId: answer.session_id } : {}),
  })
  const mine = completed.statuses[playerId]
  const durable = opts.hostLeave ? { durableHandoff: true as const } : {}
  // The caller's OWN definitive outcome comes first: a later seat's failure in the same batch does not undo it.
  if (mine === 'host_ended' && completed.hostEnded[playerId]) {
    return { status: 'host_ended', finishedAt: completed.hostEnded[playerId] }
  }
  if (mine === 'game_finished') return { status: 'game_finished' }
  if (mine === 'deleted') return { status: 'deleted', ...durable }
  if (mine === undefined || mine === 'not_left') {
    // Not in this pass's list: another runner completed the leave meanwhile. That deleted the seat, or the database KEPT it
    // for a finished result (and dropped the leave record): only the seat itself tells them apart.
    const { data: seat, error: seatError } = await supabase
      .from('players')
      .select('id')
      .eq('id', playerId)
      .eq('game_id', gameId)
      .maybeSingle()
    if (seatError) return { status: 'pending', ...durable }
    if (!seat) return { status: 'deleted', ...durable }
    // The session the leave was recorded in is gone and the seat is in the NEW session: nothing of this leave applies there.
    if (completed.sessionChanged) return { status: 'session_changed' }
    // The seat is there: kept for a finished result when the completion ran clean and did not list it; still owed (unresolved)
    // when the completion itself failed.
    return completed.error ? { status: 'pending', ...durable } : { status: 'game_finished' }
  }
  // The leave itself is committed and recorded: the round decision / seat deletion is simply derived again by the next runner.
  return { status: 'pending', ...durable }
}

export async function assignWordRushTeam(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  team: number
): Promise<{ error?: string; internal?: boolean }> {
  const { data: game } = await supabase
    .from('games')
    .select('status, word_rush_num_teams')
    .eq('id', gameId)
    .maybeSingle()
  if (!game || game.status !== 'waiting') return { error: 'Lobby is closed' }
  const numTeams = clampWordRushTeams(game.word_rush_num_teams)
  if (team < 1 || team > numTeams) return { error: 'Invalid team' }

  const { error } = await supabase
    .from('word_rush_players')
    .upsert({ game_id: gameId, player_id: playerId, team, score: 0 }, { onConflict: 'game_id,player_id' })
  if (error) return internalFailure('word-rush:team', error)
  return {}
}

export async function assignWordRushLateJoinTeam(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string
): Promise<{ error?: string }> {
  // A failed membership read (the seats or the recorded leavers) is a structured error: the join route deletes the seat it just
  // inserted when this returns one, and a throw would skip that and the route's JSON error answer.
  let rows: Awaited<ReturnType<typeof loadTeamRows>>
  try {
    rows = await loadTeamRows(supabase, gameId)
  } catch (err) {
    return internalFailure('word-rush:late-join-teams', err)
  }
  if (rows.some((r) => r.player_id === playerId)) return {}

  const { data: game } = await supabase
    .from('games')
    .select('word_rush_mode, word_rush_num_teams')
    .eq('id', gameId)
    .maybeSingle()
  if (!game) return { error: 'Game not found' }

  const mode = clampWordRushMode(game.word_rush_mode)
  if (mode === 'individual') {
    const { error } = await supabase
      .from('word_rush_players')
      .upsert({ game_id: gameId, player_id: playerId, team: 1, score: 0 }, { onConflict: 'game_id,player_id' })
    if (error) return internalFailure('word-rush:late-join-individual', error)
    return {}
  }

  const numTeams = clampWordRushTeams(game.word_rush_num_teams)
  const assignment = balanceWordRushTeams([playerId], rows, numTeams)
  const team = assignment.get(playerId) ?? 1
  const { error } = await supabase
    .from('word_rush_players')
    .upsert({ game_id: gameId, player_id: playerId, team, score: 0 }, { onConflict: 'game_id,player_id' })
  if (error) return internalFailure('word-rush:late-join-team', error)
  return {}
}

export async function persistWordRushTeamAssignment(
  supabase: SupabaseClient,
  gameId: string,
  assignment: Map<string, number>
): Promise<{ error?: string; internal?: boolean }> {
  const rows = [...assignment.entries()].map(([player_id, team]) => ({
    game_id: gameId,
    player_id,
    team,
    score: 0,
  }))
  if (rows.length === 0) return {}
  const { error } = await supabase.from('word_rush_players').upsert(rows, { onConflict: 'game_id,player_id' })
  if (error) return internalFailure('word-rush:teams', error)
  return {}
}

/**
 * Whether the previous Word Rush game's effects are all applied: a closed round's owed effects and the finished game's own
 * bookkeeping (room points, trophy snapshot). Play Again calls this BEFORE its first destructive delete (the rows that
 * bookkeeping reads are among them) and the session clear below checks it again.
 */
export async function ensureWordRushGameFinalized(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ error?: string }> {
  // Never reset while a closed round's effects are still owed: deleting the session drops the
  // marker and the answers the setter's points are computed from, so they could never be awarded.
  // Finish them first; if that fails, refuse the reset so Play Again can simply be retried.
  const owed = await resumeWordRushFinalization(supabase, gameId)
  if (owed.error) return { error: 'The previous game is still being finalized — try again in a moment' }
  // ...nor while the finished game's own bookkeeping is still reading these rows, whichever path finished it. Recover it
  // here; if it is still owed or held by a live runner, refuse the reset so Play Again can simply be retried.
  const bookkeeping = await recoverFinishBookkeeping(supabase, gameId)
  if (bookkeeping.state !== 'none' && bookkeeping.state !== 'done') {
    return { error: 'The previous game is still being finalized — try again in a moment' }
  }
  // ...nor while a player who LEFT still has a seat the finished game's bookkeeping needed: complete the recorded leaves (the
  // database deletes those seats once nothing reads them any more) and refuse while one cannot be completed yet.
  const leaves = await completeWordRushLeaves(supabase, gameId)
  if (leaves.error || Object.values(leaves.statuses).some((st) => st === 'finalizing' || st === 'bookkeeping_owed')) {
    return { error: 'The previous game is still being finalized — try again in a moment' }
  }
  // Completing the leaves may itself have CLOSED the current round (the round decision), which leaves a round_finalize marker whose
  // effects (the setter's points, the game finish) may still be owed if that close could not finish them (its success report to the
  // leaver is unchanged). The reset deletes the session and the marker with it, so it is refused while one remains.
  const closing = await resumeWordRushFinalization(supabase, gameId)
  if (closing.error) return { error: 'The previous game is still being finalized — try again in a moment' }
  // Completing the leaves may also have FINISHED the game (a host-alone `host_ended`) and written a new finish marker: refuse while
  // that bookkeeping is held by a live runner or still owed, so the reset cannot delete rows it is reading.
  const finishedByLeave = await recoverFinishBookkeeping(supabase, gameId)
  if (finishedByLeave.state !== 'none' && finishedByLeave.state !== 'done') {
    return { error: 'The previous game is still being finalized — try again in a moment' }
  }
  // ...and never discard the record of a leave whose seat the database did NOT delete (an ambiguous participant name that
  // appeared after the leave): the reset deletes the session row, and with it the leavers list, which would turn that seat
  // back into a lobby player. `game_finished` is the one intentional exception (the seat is part of a finished result and the
  // database has already dropped its leave record).
  if (Object.values(leaves.statuses).some((st) => st !== 'deleted' && st !== 'game_finished' && st !== 'host_ended')) {
    return { error: 'A player who left still has a seat that could not be removed yet — resolve it or try again' }
  }
  return {}
}

export async function clearWordRushSessionData(
  supabase: SupabaseClient,
  gameId: string
): Promise<{ error?: string; poolUsage?: Record<string, unknown> }> {
  const finalized = await ensureWordRushGameFinalized(supabase, gameId)
  if (finalized.error) return { error: finalized.error }

  const { data: session } = await supabase
    .from('word_rush_sessions')
    .select('used_pairs')
    .eq('game_id', gameId)
    .maybeSingle()
  const usedThisGame = Array.isArray(session?.used_pairs) ? (session!.used_pairs as string[]) : []

  let poolUsage: Record<string, unknown> | undefined
  if (usedThisGame.length > 0) {
    const { data: game } = await supabase.from('games').select('pool_usage').eq('id', gameId).maybeSingle()
    const prior = readWordRushUsedPairsFromPoolUsage(game?.pool_usage)
    poolUsage = { [WORD_RUSH_POOL_USAGE_KEY]: mergeWordRushUsedPairs(prior, usedThisGame) }
  }

  await supabase.from('word_rush_answers').delete().eq('game_id', gameId)
  await supabase.from('word_rush_sessions').delete().eq('game_id', gameId)
  const { error } = await supabase.from('word_rush_players').update({ score: 0 }).eq('game_id', gameId)
  if (error) return { error: 'Could not reset scores' }
  return poolUsage ? { poolUsage } : {}
}
