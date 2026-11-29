import { internalErrorMessage } from '@/lib/api-errors'
import {
  isAnonymousMessagesGame,
  isBingoGame,
  isCodewordsGame,
  isMonopolyGame,
  isYahtzeeGame,
  isGoFishGame,
  isWhotGame,
  isCrazyEightsGame,
  isRummyGame,
  isUnoGame,
  isLudoGame,
  isMahjongGame,
  isSnakeAndLadderGame,
  isTicTacToeGame,
  isChessGame,
  isCheckersGame,
  isDraughts10Game,
  isAyoGame,
  isScrabbleGame,
  isDescribeItGame,
  isWordRushGame,
  isWordHuntGame,
  isMostLikelyTo,
  isNeverHaveIEver,
  isSecretMessageGame,
  isSudokuGame,
  isCrosswordGame,
  isWordSearchGame,
  isWordScrambleGame,
  isThisOrThat,
  isTriviaGame,
  isTwoTruthsGame,
  isICallOnGame,
  isLandmineGame,
  isWouldYouRather,
  isQuiplashGame,
  isQuickDrawGame,
  isMafiaGame,
  isWordGroupingGame,
  isWordleRoomGame,
  isTrollRunGame,
  parseGameType,
} from '@/lib/game-types'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Game, GameType, Player } from '@/types'
import { lobbyHasOpenPlayerSeat } from '@/lib/game-limits'

export type LateJoinPolicy = 'lobby_only' | 'viewers_only' | 'viewers_and_players'

export function lateJoinPolicyFromGame(game: Pick<Game, 'allow_viewers' | 'allow_late_players'>): LateJoinPolicy {
  if (game.allow_viewers === false) return 'lobby_only'
  if (game.allow_late_players === false) return 'viewers_only'
  return 'viewers_and_players'
}

export function lateJoinPolicyToFields(policy: LateJoinPolicy): {
  allow_viewers: boolean
  allow_late_players: boolean
} {
  switch (policy) {
    case 'lobby_only':
      return { allow_viewers: false, allow_late_players: false }
    case 'viewers_only':
      return { allow_viewers: true, allow_late_players: false }
    case 'viewers_and_players':
      return { allow_viewers: true, allow_late_players: true }
  }
}

/** Board games only support lobby-only or watch-only late join. */
export function clampLateJoinPolicyForGameType(policy: LateJoinPolicy, gameType: GameType): LateJoinPolicy {
  if (!gameAllowsLatePlayerJoin(gameType) && policy === 'viewers_and_players') {
    return 'viewers_only'
  }
  return policy
}

/**
 * The late-join policy a freshly created game of this type should default to.
 *
 * Most games open watch-only to late joiners (the conservative default). Text
 * Charades is a drop-in party word game, so late joiners should be able to jump
 * in and play — the host can still restrict it afterwards.
 */
export function defaultLateJoinPolicyForGameType(gameType: GameType): LateJoinPolicy {
  if (isDescribeItGame(gameType)) return 'viewers_and_players'
  if (isWordRushGame(gameType)) return 'viewers_and_players'
  if (isQuickDrawGame(gameType)) return 'viewers_and_players'
  return 'viewers_only'
}

/** Host can toggle late join policy (excludes secret message). */
export function gameSupportsViewerSetting(gameType: GameType): boolean {
  return !isSecretMessageGame(gameType)
}

/**
 * Board games allow watch-only late join — not mid-game players. The solo-race puzzles
 * (Sudoku / Crossword / Word Search) are the same: a late arrival watches a player's board
 * (and can switch between players), rather than joining the race late. So the only late-join
 * options for these are "viewers only" or "lobby only" — never "viewers + players".
 *
 * The test for this list is not "is it a puzzle" but "can a player who arrives now actually
 * take part". Word Scramble seeds NO per-player state at start — `word_scramble_solves` rows
 * are upserted as each word is solved — so a late arrival simply starts solving with fewer
 * words banked, which is a disadvantage rather than a broken seat. Mafia, Troll Run and the
 * turn games are the opposite: roles, seats and per-round state are all written in one pass at
 * start, so someone arriving later holds a `players` row with nothing behind it.
 */
export function gameAllowsLatePlayerJoin(gameType: GameType): boolean {
  return (
    // Anonymous Messages is a closed circle: the whole session is messages between the people
    // who were in the room when it started, and the anonymity only means anything against a
    // known, fixed roster. Someone arriving mid-session both breaks that and has no thread to
    // arrive into, so they watch or wait for the next lobby — never join as a player.
    !isAnonymousMessagesGame(gameType) &&
    !isMafiaGame(gameType) &&
    !isMonopolyGame(gameType) &&
    !isYahtzeeGame(gameType) &&
    !isWhotGame(gameType) &&
    !isCrazyEightsGame(gameType) &&
    !isRummyGame(gameType) &&
    !isUnoGame(gameType) &&
    // Go Fish deals a fixed hand to each seat at start; a mid-game newcomer would have no cards
    // and no share of the ocean already dealt out. Late joiners can only spectate.
    !isGoFishGame(gameType) &&
    !isLudoGame(gameType) &&
    !isMahjongGame(gameType) &&
    !isSnakeAndLadderGame(gameType) &&
    !isTicTacToeGame(gameType) &&
    !isChessGame(gameType) &&
    !isCheckersGame(gameType) &&
    !isDraughts10Game(gameType) &&
    !isAyoGame(gameType) &&
    !isScrabbleGame(gameType) &&
    !isSudokuGame(gameType) &&
    !isCrosswordGame(gameType) &&
    !isWordSearchGame(gameType) &&
    !isTrollRunGame(gameType)
  )
}

/** Round/lobby games: late joiners pick viewer vs player. */
export function gameOffersLateJoinChoice(gameType: GameType): boolean {
  return (
    isTriviaGame(gameType) ||
    isCodewordsGame(gameType) ||
    isDescribeItGame(gameType) ||
    isWordRushGame(gameType) ||
    isBingoGame(gameType) ||
    isWordHuntGame(gameType) ||
    isWouldYouRather(gameType) ||
    isNeverHaveIEver(gameType) ||
    isThisOrThat(gameType) ||
    isMostLikelyTo(gameType) ||
    isTwoTruthsGame(gameType) ||
    isICallOnGame(gameType) ||
    isLandmineGame(gameType) ||
    isSudokuGame(gameType) ||
    isQuiplashGame(gameType) ||
    isQuickDrawGame(gameType) ||
    isWordGroupingGame(gameType) ||
    isWordleRoomGame(gameType)
  )
}

/** Whether late joiners may enter while the game is active (watch and/or play). */
export function allowLateJoin(
  game: Pick<Game, 'allow_viewers' | 'allow_late_players' | 'codewords_late_join' | 'game_type'>
): boolean {
  const gameType = parseGameType(game.game_type)
  if (!gameSupportsViewerSetting(gameType)) return false
  return game.allow_viewers !== false
}

/** Whether late joiners may join as active players (not just spectators). */
export function allowLatePlayers(
  game: Pick<Game, 'allow_viewers' | 'allow_late_players' | 'codewords_late_join' | 'game_type'>
): boolean {
  if (!allowLateJoin(game)) return false
  const gameType = parseGameType(game.game_type)
  if (!gameAllowsLatePlayerJoin(gameType)) return false
  if (isCodewordsGame(gameType) && game.codewords_late_join === false) return false
  return game.allow_late_players !== false
}

/** @deprecated Use allowLateJoin */
export function allowViewers(
  game: Pick<Game, 'allow_viewers' | 'allow_late_players' | 'codewords_late_join' | 'game_type'>
): boolean {
  return allowLateJoin(game)
}

/** True when the player is watching read-only (not participating). */
export function playerIsViewer(
  player: Pick<Player, 'joined_at' | 'spectator' | 'is_eliminated'>,
  game: Pick<Game, 'status' | 'session_started_at'>
): boolean {
  if (player.is_eliminated) return true
  if (player.spectator === true) return true
  if (player.spectator === false) return false
  if (game.status !== 'active') return false
  if (!game.session_started_at) return false
  return new Date(player.joined_at).getTime() >= new Date(game.session_started_at).getTime()
}

export function playerCanParticipate(
  player: Pick<Player, 'joined_at' | 'spectator' | 'is_eliminated'>,
  game: Pick<Game, 'status' | 'session_started_at'>
): boolean {
  return !playerIsViewer(player, game)
}

/** True when a spectator can switch to an active player mid-game. */
export function canSwitchViewerToPlayer(
  player: Pick<Player, 'joined_at' | 'spectator' | 'is_eliminated'>,
  game: Pick<
    Game,
    | 'status'
    | 'session_started_at'
    | 'allow_viewers'
    | 'allow_late_players'
    | 'codewords_late_join'
    | 'game_type'
    | 'tournament_id'
    | 'max_players'
  >,
  players?: ReadonlyArray<Pick<Player, 'spectator'>>
): boolean {
  if (player.is_eliminated) return false
  // Tournament rosters lock when the first game starts — watchers and eliminated
  // players follow as spectators and can never switch into the game.
  if (game.tournament_id) return false
  if (game.status !== 'active') return false
  if (!playerIsViewer(player, game)) return false
  if (!allowLatePlayers(game)) return false
  if (players && !lobbyHasOpenPlayerSeat(game, players)) return false
  return true
}

export function lateJoinBlockedMessage(gameType: GameType): string {
  if (isCodewordsGame(gameType)) return 'This game has already started.'
  return 'This game has already started. Wait here — you can join when the host opens the lobby again.'
}

export type PreJoinScreen = 'join' | 'game_started_waiting' | 'late_join_choice' | 'game_ended'

/** Screen for someone who has not joined yet (no player row / session). */
export function preJoinScreen(
  game: Pick<Game, 'status' | 'allow_viewers' | 'allow_late_players' | 'codewords_late_join' | 'game_type'>,
  hasPlayer: boolean
): PreJoinScreen | null {
  if (hasPlayer) return null
  if (game.status === 'finished') return 'game_ended'
  if (game.status === 'waiting') return 'join'
  if (game.status === 'active') {
    if (!allowLateJoin(game)) return 'game_started_waiting'
    const gameType = parseGameType(game.game_type)
    if (gameOffersLateJoinChoice(gameType) && allowLateJoin(game)) return 'late_join_choice'
    return 'join'
  }
  return 'join'
}

export function canJoinGame(
  game: Pick<Game, 'status' | 'allow_viewers' | 'allow_late_players' | 'codewords_late_join' | 'game_type'>
): { ok: true } | { ok: false; error: string } {
  const gameType = parseGameType(game.game_type)
  if (game.status === 'finished') {
    return { ok: false, error: 'This game has ended' }
  }
  if (game.status === 'waiting') return { ok: true }
  if (game.status === 'active') {
    if (allowLateJoin(game)) return { ok: true }
    return { ok: false, error: lateJoinBlockedMessage(gameType) }
  }
  return { ok: false, error: 'Cannot join this game' }
}

/** Spectator flag for a new player row during an active game. */
export function spectatorForActiveJoin(
  game: Pick<Game, 'status' | 'allow_viewers' | 'allow_late_players' | 'codewords_late_join' | 'game_type'>,
  joinAsViewer: boolean | undefined
): boolean {
  if (game.status !== 'active') return false
  const gameType = parseGameType(game.game_type)
  if (isAnonymousMessagesGame(gameType)) return true
  if (
    isMonopolyGame(gameType) ||
    isYahtzeeGame(gameType) ||
    isWhotGame(gameType) ||
    isCrazyEightsGame(gameType) ||
    isRummyGame(gameType) ||
    isUnoGame(gameType) ||
    isGoFishGame(gameType)
  )
    return true
  if (!allowLatePlayers(game)) return true
  if (gameOffersLateJoinChoice(gameType)) return joinAsViewer === true
  return joinAsViewer === true
}

/**
 * Mark existing players as spectators when the lobby reopens so they must opt in
 * ("ready up"). Bots are excluded from this reset — they have no client to opt
 * back in from, so demoting them would strand them as spectators through the
 * replay ring and the human-seat guard would block Start. Bots stay seated
 * across Play Again and Return to Lobby transitions; a host who wants them
 * gone uses the DELETE bot endpoint instead.
 */
export async function resetSpectatorsForLobby(
  supabase: SupabaseClient,
  gameId: string,
  exceptPlayerIds: string[] = [],
  // Play Again's claim (the round counter it advanced, the status it read): the reset applies only while the games row still
  // holds exactly this, so a request overtaken by a newer round never touches that round's spectator flags
  claimed?: { sessionsPlayed: number; status: string }
): Promise<{ error: string | null; conflict?: boolean }> {
  // ONE database transaction under the games lock (reset_lobby_spectators): both updates apply, or - when a UNO / Scrabble round
  // is ACTIVE (a start won the race) - NEITHER does, so a start can never be left with its seated players flagged as spectators.
  const { data, error } = await supabase.rpc('reset_lobby_spectators', {
    p_game_id: gameId,
    p_except: exceptPlayerIds,
    ...(claimed ? { p_claimed_sessions_played: claimed.sessionsPlayed, p_claimed_status: claimed.status } : {}),
  })
  if (error) return { error: internalErrorMessage('viewers', error) }
  const status = (data as { status?: string } | null)?.status
  if (status === 'conflict') return { error: 'The game changed — please try again.', conflict: true }
  if (status !== 'reset')
    return { error: internalErrorMessage('viewers', `reset_lobby_spectators answered ${status ?? 'nothing'}`) }
  return { error: null }
}
