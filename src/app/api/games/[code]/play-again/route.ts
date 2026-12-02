import { NextRequest, NextResponse } from 'next/server'
import { internalErrorMessage } from '@/lib/api-errors'
import { getSupabaseAnon } from '@/lib/supabase-anon'
import { withGameNotification } from '@/lib/push-route'
import { playAgainSchema } from '@/lib/validation'
import {
  parseGameType,
  isAnonymousMessagesGame,
  isSecretMessageGame,
  isCodewordsGame,
  isTriviaGame,
  isTwoTruthsGame,
  isTicTacToeGame,
  isChessGame,
  isCheckersGame,
  isDraughts10Game,
  isAyoGame,
  isDescribeItGame,
  isWordRushGame,
  isScrabbleGame,
  isUnoGame,
  isMahjongGame,
  isICallOnGame,
  isSudokuGame,
  isWordHuntGame,
  isCrosswordGame,
  isWordSearchGame,
  isWhoSaidThis,
  isWordleRoomGame,
  isTrollRunGame,
} from '@/lib/game-types'
import { clearAnonymousRoomSessionData, reopenSecretMessageBoard } from '@/lib/anonymous-messages'
import { clearBingoSessionData } from '@/lib/bingo'
import { clearCodewordsRoundData, CODEWORDS_MIN_CUSTOM_POOL } from '@/lib/codewords'
import { clearMonopolySessionData } from '@/lib/monopoly'
import { clearYahtzeeSessionData } from '@/lib/yahtzee'
import { clearWhotSessionData } from '@/lib/whot'
import { clearCrazyEightsSessionData } from '@/lib/crazy-eights'
import { clearGoFishSessionData } from '@/lib/gofish-server'
import { clearRummySessionData } from '@/lib/rummy'
import { clearUnoSessionData } from '@/lib/uno'
import { BOOKKEEPING_PENDING_ERROR, refuseWhileBookkeepingOwed } from '@/lib/finish-session'
import { clearLudoSessionData } from '@/lib/ludo'
import { clearMahjongSessionData, canMahjongPlayAgain } from '@/lib/mahjong'
import { clearSnakeAndLadderSessionData } from '@/lib/snake-and-ladder'
import { clearTicTacToeSessionData, canTicTacToePlayAgain } from '@/lib/tic-tac-toe'
import { clearChessSessionData, canChessPlayAgain } from '@/lib/chess'
import { clearCheckersSessionData, canCheckersPlayAgain } from '@/lib/checkers'
import { clearDraughts10SessionData, canDraughts10PlayAgain } from '@/lib/draughts10'
import { clearAyoSessionData, canAyoPlayAgain } from '@/lib/ayo'
import { clearDescribeItSessionData, canDescribeItPlayAgain } from '@/lib/describe-it'
import { clearScrabbleSessionData, canScrabblePlayAgain } from '@/lib/scrabble'
import { clearNpatSessionData } from '@/lib/npat'
import { clearLandmineSessionData } from '@/lib/landmine'
import { clearSudokuSessionData } from '@/lib/sudoku'
import { clearCrosswordSessionData } from '@/lib/crossword'
import { clearWordSearchSessionData } from '@/lib/word-search'
import { clearWordScrambleSessionData } from '@/lib/word-scramble'
import { clearWordHuntSessionData } from '@/lib/word-hunt'
import { clearWordleRoomSessionData } from '@/lib/wordle-room'
import { clearTrollRunSessionData } from '@/lib/troll-run'
import { clearMafiaSessionData } from '@/lib/mafia'
import { clearTriviaSessionData } from '@/lib/trivia'
import { clearTwoTruthsSessionData } from '@/lib/two-truths'
import { clearQuiplashSessionData } from '@/lib/quiplash'
import { clearQuickDrawSessionData } from '@/lib/quick-draw'
import { canWordRushPlayAgain } from '@/lib/word-rush'
import { clearWordRushSessionData } from '@/lib/word-rush-server'
import {
  applyCustomQuestionsUpdate,
  applyParticipantListUpdate,
  applyTriviaSettingsUpdate,
  applyWstQuoteSourceUpdate,
  canReplaceHostParticipantList,
  parseHostPoolCustomQuestions,
  parseHostPoolTriviaQuestions,
  parseHostPoolParticipants,
} from '@/lib/host-pool-update'
import { WST_DECK_MIN_ENTRIES, type WstDeckEntry } from '@/lib/who-said-this'
import type { WyrQuestion } from '@/lib/would-you-rather-questions'
import { extractRoundUsage, extractCodewordsBoardUsage, mergePoolUsageState, parsePoolUsage } from '@/lib/pool-usage'
import { isGameGenderBased } from '@/lib/gender-based'
import { resetSpectatorsForLobby } from '@/lib/viewers'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { parseJsonBody } from '@/lib/parse-body'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { GameType } from '@/types'
import { assertHostAny } from '@/lib/game-admin'

const supabase = getSupabaseAnon()

type SessionClearer = (
  supabase: SupabaseClient,
  gameId: string,
  // the round this request claimed (UNO / Scrabble clearers bind their writes to it under the games lock)
  claimed?: { sessionsPlayed: number; status: string }
) => Promise<{ error?: string | null; conflict?: boolean; poolUsage?: Record<string, unknown> }>

/**
 * Game types whose Play Again clears per-game session data via the registry below.
 * Typing the registry as exhaustive over this subset (rather than a `Partial`
 * record over all `GameType`s) makes an accidental omission a compile error.
 */
type ClearableSessionGameType = Extract<
  GameType,
  | 'bingo'
  | 'codewords'
  | 'two_truths'
  | 'quiplash'
  | 'quick_draw'
  | 'monopoly'
  | 'yahtzee'
  | 'whot'
  | 'rummy'
  | 'crazy_eights'
  | 'uno'
  | 'ludo'
  | 'mahjong'
  | 'snake_and_ladder'
  | 'chess'
  | 'checkers'
  | 'checkers_international'
  | 'checkers_nigeria'
  | 'ayo'
  | 'describe_it'
  | 'word_rush'
  | 'scrabble'
  | 'tic_tac_toe'
  | 'i_call_on'
  | 'sudoku'
  | 'word_hunt'
  | 'wordle_room'
  | 'mafia'
  | 'crossword'
  | 'word_search'
  | 'word_scramble'
  | 'landmine'
  | 'troll_run'
  | 'gofish'
>

/**
 * Per-game session-data clearers run on Play Again — only the entry matching the
 * game's type runs (replaces a 15-branch if-chain; exactly one clearer per request).
 * Games needing special handling are excluded and handled separately above:
 * trivia (must run before the `rounds` delete), anonymous_messages (anon client),
 * and secret_message (reopens its board and early-returns).
 */
const SESSION_CLEARERS: Record<ClearableSessionGameType, SessionClearer> = {
  bingo: clearBingoSessionData,
  codewords: clearCodewordsRoundData,
  two_truths: clearTwoTruthsSessionData,
  quiplash: clearQuiplashSessionData,
  quick_draw: clearQuickDrawSessionData,
  monopoly: clearMonopolySessionData,
  yahtzee: clearYahtzeeSessionData,
  whot: clearWhotSessionData,
  rummy: clearRummySessionData,
  crazy_eights: clearCrazyEightsSessionData,
  uno: clearUnoSessionData,
  ludo: clearLudoSessionData,
  mahjong: clearMahjongSessionData,
  snake_and_ladder: clearSnakeAndLadderSessionData,
  chess: clearChessSessionData,
  checkers: clearCheckersSessionData,
  checkers_international: clearDraughts10SessionData,
  checkers_nigeria: clearDraughts10SessionData,
  ayo: clearAyoSessionData,
  describe_it: clearDescribeItSessionData,
  word_rush: clearWordRushSessionData,
  scrabble: clearScrabbleSessionData,
  tic_tac_toe: clearTicTacToeSessionData,
  i_call_on: clearNpatSessionData,
  sudoku: clearSudokuSessionData,
  word_hunt: clearWordHuntSessionData,
  wordle_room: clearWordleRoomSessionData,
  mafia: clearMafiaSessionData,
  crossword: clearCrosswordSessionData,
  word_search: clearWordSearchSessionData,
  word_scramble: clearWordScrambleSessionData,
  // No word_grouping entry: word_grouping_solutions is keyed by round_id (no game_id
  // column) and word_grouping_submissions cascades ON DELETE from rounds. The unconditional
  // `rounds` delete above already cleans both — a custom clearer here 500'd on the missing
  // game_id column and blocked play-again.
  landmine: clearLandmineSessionData,
  troll_run: clearTrollRunSessionData,
  gofish: clearGoFishSessionData,
}

/**
 * The CLAIM of this request on the round it read. Play Again destroys round data (votes, rounds, UNO hands, ...) game-wide, so
 * a delayed duplicate (a double tap, a retry) that read round N must not do ANY of it once round N+1 exists. The claim is one
 * guarded update of `sessions_played` (the round identity), taken BEFORE the first destructive write; a request that loses it
 * answers 409 having touched nothing. If the request then fails, the wrapper below puts the identity back.
 */
type RoundClaim = {
  revert: (() => Promise<void>) | null
  /** the marker this request wrote with its claim: its identity for every later destructive step (set once claimed) */
  token: string | null
}

/** A claim that is older than this was abandoned (the request died after claiming): the next Play Again may take it over. */
const CLAIM_LEASE_MS = 2 * 60 * 1000
const PLAY_AGAIN_IN_PROGRESS_ERROR = 'A Play Again is already in progress — please try again in a moment.'
const claimIsLive = (claimedAt: unknown): boolean => {
  if (typeof claimedAt !== 'string') return false
  const at = Date.parse(claimedAt)
  return Number.isFinite(at) ? Date.now() - at < CLAIM_LEASE_MS : true
}

async function handlePost(req: NextRequest, ctx: { params: Promise<{ code: string }> }) {
  const claim: RoundClaim = { revert: null, token: null }
  try {
    const res = await handlePostInner(req, ctx, claim)
    if (!res.ok && claim.revert) await claim.revert()
    return res
  } catch (error) {
    if (claim.revert) await claim.revert()
    throw error
  }
}

async function handlePostInner(req: NextRequest, { params }: { params: Promise<{ code: string }> }, claim: RoundClaim) {
  const { code } = await params
  const { data: body, error: bodyError } = await parseJsonBody(req, playAgainSchema)
  if (bodyError) return bodyError

  const {
    hostToken,
    hostPlayerId,
    custom_questions: rawCustomQuestions,
    participants: rawParticipants,
    question_source,
    wst_quote_source: rawWstQuoteSource,
    trivia_category,
    timer_seconds,
    rounds_count,
    same_settings: sameSettings,
  } = body
  const gameId = code.toUpperCase()

  // No status gate here: the replay gate below is game-type-aware (`canReturnToLobby` and
  // friends), not a static status list, so this only runs the 404/403 ladder.
  const auth = await assertHostAny(getSupabaseAdmin(), gameId, hostToken)
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const game = auth.game

  const gameType = parseGameType(game.game_type)
  const ticTacToeCanReplay = isTicTacToeGame(gameType)
    ? await canTicTacToePlayAgain(supabase, gameId, game.status)
    : false
  const chessCanReplay = isChessGame(gameType) ? await canChessPlayAgain(supabase, gameId, game.status) : false
  const checkersCanReplay = isCheckersGame(gameType) ? await canCheckersPlayAgain(supabase, gameId, game.status) : false
  const draughts10CanReplay = isDraughts10Game(gameType)
    ? await canDraughts10PlayAgain(supabase, gameId, game.status)
    : false
  const ayoCanReplay = isAyoGame(gameType) ? await canAyoPlayAgain(supabase, gameId, game.status) : false
  const describeItCanReplay = isDescribeItGame(gameType)
    ? await canDescribeItPlayAgain(supabase, gameId, game.status)
    : false
  const wordRushCanReplay = isWordRushGame(gameType) ? canWordRushPlayAgain(game) : false
  const scrabbleCanReplay = isScrabbleGame(gameType) ? await canScrabblePlayAgain(supabase, gameId, game.status) : false
  const mahjongCanReplay = isMahjongGame(gameType) ? await canMahjongPlayAgain(supabase, gameId, game.status) : false
  const canReturnToLobby =
    game.status === 'waiting' ||
    game.status === 'finished' ||
    ticTacToeCanReplay ||
    chessCanReplay ||
    checkersCanReplay ||
    draughts10CanReplay ||
    ayoCanReplay ||
    describeItCanReplay ||
    wordRushCanReplay ||
    scrabbleCanReplay ||
    mahjongCanReplay ||
    (isCodewordsGame(gameType) && game.status === 'active') ||
    (isTwoTruthsGame(gameType) && game.status === 'active') ||
    (isICallOnGame(gameType) && game.status === 'active') ||
    (isSudokuGame(gameType) && game.status === 'active') ||
    (isWordHuntGame(gameType) && game.status === 'active') ||
    (isWordleRoomGame(gameType) && game.status === 'active') ||
    (isCrosswordGame(gameType) && game.status === 'active') ||
    (isWordSearchGame(gameType) && game.status === 'active') ||
    (isTrollRunGame(gameType) && game.status === 'active')
  if (!canReturnToLobby) {
    return NextResponse.json({ error: 'Game must be finished before playing again' }, { status: 400 })
  }

  // Exiting the ready-up ring back to the normal lobby ("Return to lobby" while the ring
  // is armed): the game is already reset (waiting), so just drop the ring flag and KEEP
  // everyone's seats — players who tapped "ready" stay ready instead of being reset to
  // spectators. Only this soft transition applies here; a full reset would re-run
  // resetSpectatorsForLobby and wipe the ready state the host is trying to preserve.
  if (sameSettings !== true && game.status === 'waiting' && game.replay_pending === true) {
    const { data: updated, error: exitError } = await getSupabaseAdmin()
      .from('games')
      .update({ replay_pending: false })
      .eq('id', gameId)
      .select()
      .single()
    if (exitError)
      return NextResponse.json({ error: internalErrorMessage('games/code/play-again', exitError) }, { status: 500 })
    return NextResponse.json({ success: true, game: updated })
  }

  const genderBased = isGameGenderBased(game)

  const [{ data: rounds }, { data: participantsData }, { data: codewordsBoard }] = await Promise.all([
    supabase
      .from('rounds')
      .select('participant_ids, wyr_option_a, wyr_option_b, mlt_question, submitter_player_id, trivia_metadata')
      .eq('game_id', gameId),
    supabase.from('participants').select('id, name, gender').eq('game_id', gameId),
    isCodewordsGame(gameType)
      ? supabase.from('codewords_boards').select('words').eq('game_id', gameId).maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  let poolUsage = mergePoolUsageState(
    parsePoolUsage(game.pool_usage),
    extractRoundUsage(rounds ?? [], participantsData ?? [])
  )
  if (codewordsBoard?.words?.length) {
    poolUsage = mergePoolUsageState(poolUsage, extractCodewordsBoardUsage(codewordsBoard.words))
  }

  const gameUpdate: Record<string, unknown> = {
    status: 'waiting',
    current_round_number: 0,
    session_started_at: null,
    finished_at: null,
    anonymous_messages_trimmed_at: null,
    // "Play again · same settings" reopens the lobby with the ready-up ring; a plain
    // "Return to lobby" reset (sameSettings falsy) lands in the standard lobby.
    replay_pending: sameSettings === true,
    sessions_played: (game.sessions_played ?? 1) + 1,
  }

  if (rawCustomQuestions !== undefined && isCodewordsGame(gameType)) {
    const nextWords = parseHostPoolCustomQuestions(rawCustomQuestions, gameType) as string[] | null
    if (!nextWords || !Array.isArray(nextWords) || nextWords.length < CODEWORDS_MIN_CUSTOM_POOL) {
      return NextResponse.json(
        { error: `Need at least ${CODEWORDS_MIN_CUSTOM_POOL} valid words in your library` },
        { status: 400 }
      )
    }
    const { gameUpdate: wordUpdate, poolUsage: nextPoolUsage } = applyCustomQuestionsUpdate(game, nextWords, poolUsage)
    Object.assign(gameUpdate, wordUpdate)
    poolUsage = nextPoolUsage
  } else if (isWhoSaidThis(gameType) && (rawWstQuoteSource !== undefined || rawCustomQuestions !== undefined)) {
    // Who Said This replay source swap — 'player' reverts to lobby-submitted quotes; a deck
    // source arrives as a deck in custom_questions. Mirrors the lobby-pool route.
    if (rawWstQuoteSource === 'player') {
      Object.assign(gameUpdate, applyWstQuoteSourceUpdate(game, { source: 'player' }).gameUpdate)
    } else {
      const nextDeck = parseHostPoolCustomQuestions(rawCustomQuestions, gameType) as WstDeckEntry[] | null
      if (!nextDeck || nextDeck.length < WST_DECK_MIN_ENTRIES) {
        return NextResponse.json(
          { error: `Upload at least ${WST_DECK_MIN_ENTRIES} questions — a quote, its options, and which is correct` },
          { status: 400 }
        )
      }
      Object.assign(gameUpdate, applyWstQuoteSourceUpdate(game, { source: 'deck', deck: nextDeck }).gameUpdate)
    }
  } else if (rawCustomQuestions !== undefined && !isTriviaGame(gameType)) {
    // WST is handled in its own branch above, so any deck here belongs to a WYR/MLT pool.
    const nextQuestions = parseHostPoolCustomQuestions(rawCustomQuestions, gameType) as WyrQuestion[] | string[] | null
    if (!nextQuestions) {
      return NextResponse.json({ error: 'Upload at least one valid question' }, { status: 400 })
    }
    const { gameUpdate: questionUpdate, poolUsage: nextPoolUsage } = applyCustomQuestionsUpdate(
      game,
      nextQuestions,
      poolUsage
    )
    Object.assign(gameUpdate, questionUpdate)
    poolUsage = nextPoolUsage
  }

  // Non-trivia games can switch back to the built-in pool when replaying.
  if (!isTriviaGame(gameType) && question_source === 'platform') {
    gameUpdate.question_source = 'platform'
    if (rawCustomQuestions === undefined) gameUpdate.custom_questions = null
  }

  if (isTriviaGame(gameType)) {
    let customQuestions = undefined
    if (rawCustomQuestions !== undefined) {
      const nextQuestions = parseHostPoolTriviaQuestions(rawCustomQuestions)
      if (!nextQuestions) {
        return NextResponse.json({ error: 'Upload at least one valid question' }, { status: 400 })
      }
      const effectiveRounds = rounds_count ?? game.rounds_count
      if (nextQuestions.length < effectiveRounds) {
        return NextResponse.json(
          { error: `Need at least ${effectiveRounds} questions for ${effectiveRounds} rounds` },
          { status: 400 }
        )
      }
      customQuestions = nextQuestions
    }

    const { gameUpdate: triviaUpdate, poolUsage: nextPoolUsage } = applyTriviaSettingsUpdate(
      game,
      {
        question_source,
        trivia_category,
        timer_seconds,
        rounds_count,
        custom_questions: customQuestions,
      },
      poolUsage
    )
    Object.assign(gameUpdate, triviaUpdate)
    poolUsage = nextPoolUsage
  }

  // Take the claim on the round this request read (once), before the first destructive write, for EVERY game type. A round whose
  // post-finish bookkeeping is still owed (UNO, Scrabble, Word Rush: `games.finish_bookkeeping`) is not reset: the bookkeeping
  // reads the round's rows. It is run first and, while it is still owed, the request is answered retryably with everything intact;
  // the DECISION is the claim itself (see below), so a finish that lands after that read cannot be overtaken.
  const claimRound = async (): Promise<NextResponse | null> => {
    if (claim.revert) return null
    // The owed bookkeeping is run first (so a request that merely came first is not refused for good). This read is only a
    // courtesy: the DECISION is the claim below, whose update refuses a row that still carries the marker.
    // A Play Again that has claimed this round and not finished resetting it holds the game: a request that reads the game after that
    // claim sees the NEXT counter on a still-`finished` row and must not stack a second claim on it. A lease the owner abandoned
    // (it died after claiming) is cleared by a guarded update that names the very marker read, then the claim proceeds.
    const observedMarker = game.play_again_claimed_at ?? null
    if (observedMarker) {
      if (claimIsLive(observedMarker))
        return NextResponse.json({ error: PLAY_AGAIN_IN_PROGRESS_ERROR }, { status: 409 })
      const { error: expireError } = await getSupabaseAdmin()
        .from('games')
        .update({ play_again_claimed_at: null })
        .eq('id', gameId)
        .eq('play_again_claimed_at', observedMarker)
      if (expireError)
        return NextResponse.json({ error: internalErrorMessage('games/code/play-again', expireError) }, { status: 500 })
    }
    const owed = await refuseWhileBookkeepingOwed(getSupabaseAdmin(), gameId)
    if (owed.error) return NextResponse.json({ error: owed.error }, { status: owed.conflict ? 409 : 500 })
    const next = (game.sessions_played ?? 1) + 1
    const token = new Date().toISOString()
    let claimQuery = getSupabaseAdmin()
      .from('games')
      .update({ sessions_played: next, play_again_claimed_at: token })
      .eq('id', gameId)
      // ONE claim at a time, decided on the locked row: an owner that is still resetting holds the marker
      .is('play_again_claimed_at', null)
    // The claim names the WHOLE state the request read: the round counter AND the status / start time a start changes (a start
    // activates a waiting game without touching the counter, so the counter alone would not notice it).
    claimQuery =
      game.sessions_played == null
        ? claimQuery.is('sessions_played', null)
        : claimQuery.eq('sessions_played', game.sessions_played)
    claimQuery = claimQuery.eq('status', game.status)
    // The marker is part of the claim itself: ONE guarded update decides, at commit time on the locked row, that no post-finish
    // bookkeeping is owed. A finish (plus its bookkeeping marker) that landed after the read above makes this update match
    // nothing, so NOTHING destructive below can run against a round whose bookkeeping reads that round's rows.
    claimQuery = claimQuery.is('finish_bookkeeping', null)
    claimQuery =
      game.session_started_at == null
        ? claimQuery.is('session_started_at', null)
        : claimQuery.eq('session_started_at', game.session_started_at)
    const { data: won, error: claimError } = await claimQuery.select('id').maybeSingle()
    if (claimError)
      return NextResponse.json({ error: internalErrorMessage('games/code/play-again', claimError) }, { status: 500 })
    if (!won) {
      // told apart from a plain lost race so the caller is told to wait for the bookkeeping rather than to retry blindly
      const { data: now, error: nowError } = await getSupabaseAdmin()
        .from('games')
        .select('finish_bookkeeping, play_again_claimed_at')
        .eq('id', gameId)
        .maybeSingle()
      // a failed diagnostic read is a database error (500), never a guessed lost race
      if (nowError)
        return NextResponse.json({ error: internalErrorMessage('games/code/play-again', nowError) }, { status: 500 })
      if (now?.finish_bookkeeping) return NextResponse.json({ error: BOOKKEEPING_PENDING_ERROR }, { status: 409 })
      if (now?.play_again_claimed_at && claimIsLive(now.play_again_claimed_at))
        return NextResponse.json({ error: PLAY_AGAIN_IN_PROGRESS_ERROR }, { status: 409 })
      return NextResponse.json({ error: 'The game changed — please try again.' }, { status: 409 })
    }
    claim.token = token
    claim.revert = async () => {
      // Restoring the counter is what makes the failed request leave no trace: a transient failure is retried with the SAME
      // guards (the claimed counter and the status the claim read: a start that activated the game meanwhile keeps its counter);
      // a persistent one is logged and never replaces the error the request is already answering.
      let lastError: unknown = null
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const { error } = await getSupabaseAdmin()
            .from('games')
            .update({ sessions_played: game.sessions_played ?? 1, play_again_claimed_at: null })
            .eq('id', gameId)
            .eq('sessions_played', next)
            .eq('status', game.status)
            // only the claim this request took: a takeover of an expired lease keeps its own counter and marker
            .eq('play_again_claimed_at', token)
          if (!error) return
          lastError = error
        } catch (thrown) {
          lastError = thrown
        }
      }
      console.error(`play-again: could not restore sessions_played for game ${gameId}`, lastError)
    }
    return null
  }

  let participantsToReplace: { name: string; gender: string }[] | null = null
  if (rawParticipants !== undefined) {
    if (!canReplaceHostParticipantList(game)) {
      return NextResponse.json({ error: 'This game mode does not support replacing the name list' }, { status: 400 })
    }

    const nextParticipants = parseHostPoolParticipants(rawParticipants, gameType, genderBased)
    if (!nextParticipants) {
      return NextResponse.json({ error: 'Add at least one valid name' }, { status: 400 })
    }

    // the swap itself runs inside the guarded wipe below (one transaction, bound to the claim)
    participantsToReplace = nextParticipants.map((p) => ({ name: p.name, gender: p.gender }))
    poolUsage = applyParticipantListUpdate(game, nextParticipants, poolUsage).poolUsage
  }

  gameUpdate.pool_usage = poolUsage

  const admin = getSupabaseAdmin()

  const lostRound = await claimRound()
  if (lostRound) return lostRound

  // EVERY generic destructive step is one database transaction bound, under the games lock, to the claim this request holds
  // (claimed counter, status and marker): a request that was overtaken, or whose round a start has since replaced, writes nothing.
  const { data: wipe, error: wipeError } = await admin.rpc('play_again_clear_round', {
    p_game_id: gameId,
    p_sessions_played: gameUpdate.sessions_played as number,
    p_status: game.status,
    p_claim_token: claim.token,
    p_replace_participants: participantsToReplace,
  })
  if (wipeError)
    return NextResponse.json({ error: internalErrorMessage('games/code/play-again', wipeError) }, { status: 500 })
  const wipeStatus = (wipe as { status?: string } | null)?.status
  if (wipeStatus === 'bookkeeping_pending')
    return NextResponse.json({ error: BOOKKEEPING_PENDING_ERROR }, { status: 409 })
  if (wipeStatus === 'changed')
    return NextResponse.json({ error: 'The game changed — please try again.' }, { status: 409 })
  if (wipeStatus !== 'cleared')
    return NextResponse.json(
      {
        error: internalErrorMessage(
          'games/code/play-again',
          `play_again_clear_round answered ${wipeStatus ?? 'nothing'}`
        ),
      },
      { status: 500 }
    )

  if (isTriviaGame(gameType)) {
    const { error: clearError } = await clearTriviaSessionData(getSupabaseAdmin(), gameId)
    if (clearError) return NextResponse.json({ error: clearError }, { status: 500 })
  }

  if (isAnonymousMessagesGame(gameType)) {
    const { error: clearError } = await clearAnonymousRoomSessionData(supabase, gameId)
    if (clearError) return NextResponse.json({ error: clearError }, { status: 500 })
  }

  if (isSecretMessageGame(gameType)) {
    const { error: reopenError } = await reopenSecretMessageBoard(supabase, gameId)
    if (reopenError) return NextResponse.json({ error: reopenError }, { status: 500 })
    // this path ends here (no final reset): the claim is released so the next Play Again is not held off by its lease
    const { error: releaseError } = await getSupabaseAdmin()
      .from('games')
      .update({ play_again_claimed_at: null })
      .eq('id', gameId)
      .eq('play_again_claimed_at', claim.token as string)
    if (releaseError)
      return NextResponse.json({ error: internalErrorMessage('games/code/play-again', releaseError) }, { status: 500 })
    const { data: updatedSecret, error: secretFetchError } = await supabase
      .from('games')
      .select()
      .eq('id', gameId)
      .single()
    if (secretFetchError)
      return NextResponse.json(
        { error: internalErrorMessage('games/code/play-again', secretFetchError) },
        { status: 500 }
      )
    return NextResponse.json({ success: true, game: updatedSecret })
  }

  // Per-game session cleanup. Exactly one clearer matches the game type (or none for
  // poll games); the special-cased games above (trivia / anonymous / secret) are not
  // in the registry. Several of these tables are RLS-locked to anon writes — admin client.
  const clearSession = (SESSION_CLEARERS as Partial<Record<GameType, SessionClearer>>)[gameType]
  // A UNO / Scrabble LOBBY (`waiting`) has no round data to clear: the start replaces any old session itself, atomically. Running
  // the clearer here could only ever hit a round that a start activated after this request's claim.
  const lobbyOfAtomicStart = game.status === 'waiting' && (isUnoGame(gameType) || isScrabbleGame(gameType))
  if (clearSession && !lobbyOfAtomicStart) {
    const {
      error: clearError,
      conflict: clearConflict,
      poolUsage: clearedPoolUsage,
    } = await clearSession(getSupabaseAdmin(), gameId, {
      sessionsPlayed: gameUpdate.sessions_played as number,
      status: game.status,
    })
    if (clearConflict) return NextResponse.json({ error: 'The game changed — please try again.' }, { status: 409 })
    if (clearError) return NextResponse.json({ error: clearError }, { status: 500 })
    // Some clearers (e.g. describe_it) carry forward usage state that must survive
    // the final `games` update below — fold it in rather than letting it be clobbered.
    if (clearedPoolUsage) {
      gameUpdate.pool_usage = { ...(gameUpdate.pool_usage as Record<string, unknown>), ...clearedPoolUsage }
    }
  }

  // Service role: `players` is RLS read-only for anon (core-gameplay lockdown), so the
  // anon client silently updates 0 rows here — leaving everyone auto-ready. Use admin.
  const { error: spectatorResetError, conflict: spectatorResetConflict } = await resetSpectatorsForLobby(
    getSupabaseAdmin(),
    gameId,
    hostPlayerId ? [hostPlayerId] : [],
    // UNO / Scrabble: the reset is bound, under the games lock, to the round this request claimed
    isUnoGame(gameType) || isScrabbleGame(gameType)
      ? { sessionsPlayed: gameUpdate.sessions_played as number, status: game.status }
      : undefined
  )
  // the database refuses to turn a spectator into a seat while a round is active (a start won the race): retry
  if (spectatorResetConflict) {
    return NextResponse.json({ error: 'The game changed — please try again.' }, { status: 409 })
  }
  if (spectatorResetError) return NextResponse.json({ error: spectatorResetError }, { status: 500 })

  // The reset applies only to the round this request CLAIMED (see claimRound): `sessions_played` already holds the claimed value.
  const { data: updated, error: gameError } = await getSupabaseAdmin()
    .from('games')
    // the reset also RELEASES the claim marker; it applies only while this request still holds the claim it took
    .update({ ...gameUpdate, play_again_claimed_at: null })
    .eq('id', gameId)
    .eq('sessions_played', gameUpdate.sessions_played as number)
    .eq('status', game.status)
    .eq('play_again_claimed_at', claim.token as string)
    .select()
    .maybeSingle()

  if (gameError)
    return NextResponse.json({ error: internalErrorMessage('games/code/play-again', gameError) }, { status: 500 })
  if (!updated) return NextResponse.json({ error: 'The game changed — please try again.' }, { status: 409 })

  return NextResponse.json({ success: true, game: updated })
}

export const POST = withGameNotification('lobby_reopened', handlePost)
