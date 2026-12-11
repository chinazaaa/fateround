import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAnon } from '@/lib/supabase-anon'
import { createPlayerSchema, updatePlayerSchema, deletePlayerSchema } from '@/lib/validation'
import { enforceRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { completeHostLeftCleanup, isFinishedAt } from '@/lib/admin-end-game'
import { runPostFinishBookkeeping } from '@/lib/game-finish'
import { internalErrorMessage } from '@/lib/api-errors'
import { normalizeGender, normalizePlayerGender, type ParticipantGender } from '@/lib/participants'
import { generateResumeToken, normalizeResumeToken } from '@/lib/utils'
import { removeMonopolyPlayer } from '@/lib/monopoly'
import { removeScrabblePlayer } from '@/lib/scrabble'
import { removeWhotPlayer } from '@/lib/whot'
import { removeCrazyEightsPlayer } from '@/lib/crazy-eights'
import { removeRummyPlayer } from '@/lib/rummy'
import { completePendingFinishedLeave } from '@/lib/pending-leave'
import { playerInsertFailure } from '@/lib/player-insert-failure'
import { removeGoFishPlayer } from '@/lib/gofish-server'
import { removeUnoPlayer } from '@/lib/uno'
import { removeLudoPlayer } from '@/lib/ludo'
import { removeMahjongPlayer } from '@/lib/mahjong'
import { removeSnakeAndLadderPlayer } from '@/lib/snake-and-ladder'
import { removeYahtzeePlayer } from '@/lib/yahtzee'
import { removeChessPlayer } from '@/lib/chess'
import { removeCheckersPlayer } from '@/lib/checkers'
import { removeDraughts10Player } from '@/lib/draughts10'
import { removeAyoPlayer } from '@/lib/ayo'
import { maybeNotifyHostPlayerJoined } from '@/lib/push'
import { getProfileFromRequest } from '@/lib/identity-server'
import { removeTicTacToePlayer } from '@/lib/tic-tac-toe'
import { isMonopolyTokenId } from '@/lib/monopoly-tokens'
import { generateAnonymousDisplayName } from '@/lib/anonymous-names'
import { anonymousPlayerCanChat } from '@/lib/anonymous-messages'
import { createBingoCardForPlayer } from '@/lib/bingo'
import {
  assignCodewordsLateJoinOperative,
  codewordsAllowsPlayerChanges,
  reconcileCodewordsTeamAfterRemoval,
  reconcileCodewordsAllTeams,
  removeCodewordsPlayer,
  removePlayerIfGameOpen,
} from '@/lib/codewords'
import { assignDescribeItLateJoinTeam, reconcileDescribeItAfterRemoval } from '@/lib/describe-it'
import { registerQuickDrawLateJoinPlayer } from '@/lib/quick-draw'
import { reconcileQuickDrawGuessAfterRemoval } from '@/lib/quick-draw-guess'
import {
  assignWordRushLateJoinTeam,
  revertWordRushRosterAfterFailedPlayerDelete,
  syncWordRushAfterPlayerRemoved,
} from '@/lib/word-rush-server'
import {
  parseGameType,
  isNameOnlyPlayerJoin,
  isHotSeat,
  isAnonymousMessagesGame,
  isSecretMessageGame,
  isBingoGame,
  isCodewordsGame,
  isMonopolyGame,
  isYahtzeeGame,
  isWhotGame,
  isCrazyEightsGame,
  isRummyGame,
  isUnoGame,
  isGoFishGame,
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
  isQuickDrawGame,
  isSudokuGame,
  isTwoTruthsGame,
  isMafiaGame,
} from '@/lib/game-types'
import { announceMafiaLateJoin } from '@/lib/mafia'
import { fetchGamePlayerLimits, isLobbyLimitGameType, lobbyMaxPlayersFromGame } from '@/lib/game-limits'
import { isGenderFreeImportJoin, isGenderFreeJoinersJoin, isGenderFreeVotersJoin } from '@/lib/gender-based'
import { isImportClaimMode, isJoinersPollMode, isVoterOnlyMode } from '@/lib/participant-mode'
import {
  assertHostGame,
  assertHostWith,
  assertPlayer,
  deleteJoinerPair,
  findJoinerParticipant,
  pollGenderForPlayer,
  syncImportParticipantBallot,
} from '@/lib/game-admin'
import {
  canJoinGame,
  playerIsViewer,
  spectatorForActiveJoin,
  gameOffersLateJoinChoice,
  allowLateJoin,
  allowLatePlayers,
} from '@/lib/viewers'
import type { Game } from '@/types'
import { finishSudokuIfAllPlayersDone } from '@/lib/sudoku-finish'
import { linkPlayerToRoomMember, resolveRoomMemberForGame } from '@/lib/room-points'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { parseJsonBody } from '@/lib/parse-body'
import { playerJoinRejection } from '@/lib/player-join-errors'

const supabase = getSupabaseAnon()

async function assertWaitingGame(gameCode: string) {
  const id = gameCode.toUpperCase()
  const { data: game } = await supabase
    .from('games')
    .select('status, participant_mode, game_type, custom_slots, gender_based, max_players')
    .eq('id', id)
    .maybeSingle()

  if (!game) return { error: 'Game not found', status: 404 as const, game: null, id }
  if (game.status !== 'waiting') {
    return { error: 'Game has already started', status: 400 as const, game: null, id }
  }
  return { error: null, status: 200 as const, game, id }
}

async function assertPlayerSessionGame(gameCode: string) {
  const id = gameCode.toUpperCase()
  const { data: game } = await supabase
    .from('games')
    .select('status, participant_mode, game_type, custom_slots, gender_based, max_players')
    .eq('id', id)
    .maybeSingle()

  if (!game) return { error: 'Game not found', status: 404 as const, game: null, id }

  const gameType = parseGameType(game.game_type)
  if (isCodewordsGame(gameType)) {
    if (!codewordsAllowsPlayerChanges(game.status)) {
      return { error: 'This round has ended', status: 400 as const, game: null, id }
    }
  } else if (game.status !== 'waiting' && game.status !== 'active' && game.status !== 'finished') {
    return { error: 'Game is not open', status: 400 as const, game: null, id }
  }

  return { error: null, status: 200 as const, game, id }
}

function playerJoinResponse(
  player: {
    id: string
    name: string
    gender: string
    identity_gender: string | null
    joined_at: string
    spectator?: boolean
    resume_token?: string | null
  },
  game: Pick<Game, 'status' | 'session_started_at'>,
  extra: Record<string, unknown> = {}
) {
  return {
    playerId: player.id,
    playerName: player.name,
    playerGender: player.gender,
    playerIdentityGender: player.identity_gender,
    resumeToken: player.resume_token ?? null,
    isViewer: playerIsViewer(player, game),
    ...extra,
  }
}

async function jsonPlayerJoin(
  roomMemberId: string | null,
  player: Parameters<typeof playerJoinResponse>[0],
  game: Parameters<typeof playerJoinResponse>[1],
  extra: Record<string, unknown> = {},
  joinerUserId: string | null = null
) {
  await linkPlayerToRoomMember(supabase, player.id, roomMemberId)
  // Attribute the seat to the caller's profile so future joins from another
  // device by the same profile can detect the collision. Best-effort — a
  // failure here mustn't turn a successful join into a 500.
  if (joinerUserId) {
    await getSupabaseAdmin()
      .from('players')
      .update({ user_id: joinerUserId })
      .eq('id', (player as { id: string }).id)
      .then(
        () => undefined,
        () => undefined
      )
  }
  // Discovery Phase A: fire a directed push to the host so they know somebody
  // arrived. The helper self-gates (waiting + is_public + non-host + 60s dedup);
  // wrap in a best-effort to keep the join response fast — a failed push must
  // never turn a successful join into a 500.
  void maybeNotifyHostPlayerJoined(
    String((game as { id?: string }).id ?? (player as { game_id?: string }).game_id ?? '').toUpperCase(),
    String(player.name ?? ''),
    String((player as { id?: string }).id ?? '')
  ).catch(() => {
    // Best-effort — never block a join on a push failure.
  })
  return NextResponse.json(playerJoinResponse(player, game, extra))
}

function lateJoinChoiceError(
  game: Pick<Game, 'status' | 'game_type' | 'allow_viewers' | 'allow_late_players' | 'codewords_late_join'>,
  joinAsViewer: boolean | undefined
): string | null {
  if (game.status !== 'active') return null
  if (!gameOffersLateJoinChoice(parseGameType(game.game_type))) return null
  if (!allowLatePlayers(game)) {
    if (joinAsViewer === false) return 'This game only allows late joiners to watch'
    return null
  }
  if (joinAsViewer === undefined) return 'Choose to join as a viewer or player'
  return null
}

function spectatorOnJoin(game: Game, joinAsViewer: boolean | undefined): boolean {
  // An explicit "watch only" join (e.g. tournament spectators) is always a spectator,
  // even while the game is still in the lobby — spectatorForActiveJoin only spectates
  // active games, which would otherwise make a lobby watcher a real player.
  if (joinAsViewer === true) return true
  return spectatorForActiveJoin(game, joinAsViewer)
}

// Decide what to do when a waiting lobby has no open seats. Returns a NextResponse to
// return immediately, or `null` to admit the joiner as a spectator ("watch instead").
// The watch fallback is only offered when the game allows viewers — a game with viewers
// turned off still turns a full lobby away with a plain "full" error (no `full` flag, so
// the client shows no "watch instead" affordance).
function seatFullGate(game: Game, seatsFull: boolean, joinAsViewer: boolean | undefined, message: string) {
  if (!seatsFull) return null
  const canWatch = allowLateJoin(game)
  if (joinAsViewer === true && canWatch) return null
  return NextResponse.json(canWatch ? { error: message, full: true } : { error: message }, { status: 400 })
}

// The messages each join branch already returns when its own pre-check finds the lobby full / the name taken.
// A `players` insert that the players_enforce_join_rules trigger refuses (a concurrent join won the race)
// is turned into the same response, so the loser of a race sees what a sequential joiner would have.
type JoinMessages = { full: string; nameTaken: string }
const GAME_JOIN_MESSAGES: JoinMessages = { full: 'This game is full', nameTaken: 'That name is already taken' }
const BINGO_JOIN_MESSAGES: JoinMessages = { full: 'This bingo room is full', nameTaken: 'That name is already taken' }
const ROOM_JOIN_MESSAGES: JoinMessages = {
  full: 'This room is full',
  nameTaken: 'That name is already taken in this game',
}

// A refused `players` insert is turned into the response a sequential joiner would have seen. A full-lobby
// refusal here is a race LOSER: the route's own pre-checks (seatFullGate) found a seat, and the DB trigger
// then took it for another join. Whether "watch instead" would still work depends on state that can change
// between this refusal and the viewer retry (host turns viewers off, the game starts or finishes), so it can
// never be promised: a race loser always gets the plain full error, with no `full: true` watch flag.
/** The BEFORE INSERT trigger refused the seat because the room's host just ended it (the confirmed closed-session answer). */
function isClosedSessionRefusal(error: unknown): boolean {
  return !!(error as { message?: string } | null)?.message?.startsWith('game_finished')
}

function joinInsertFailure(error: unknown, context: string, messages: JoinMessages) {
  // The BEFORE INSERT trigger also refuses a seat in a game its host just ended: the same answer as the closed-session check.
  if (isClosedSessionRefusal(error)) return playerInsertFailure(error as { message?: string })
  const rejection = playerJoinRejection(error)
  if (rejection === 'name_taken') return NextResponse.json({ error: messages.nameTaken }, { status: 400 })
  if (rejection === 'lobby_full') return NextResponse.json({ error: messages.full }, { status: 400 })
  return NextResponse.json({ error: internalErrorMessage(context, error) }, { status: 500 })
}

// Rooms that hand out generated names (anonymous room / secret board). The name is picked from a read of
// the roster, so two simultaneous joins can pick the same one; the trigger refuses the second, which
// simply picks again from a fresh roster.
const GENERATED_NAME_ATTEMPTS = 4
async function insertGeneratedNamePlayer(gameId: string, row: Record<string, unknown>) {
  let result
  for (let attempt = 0; attempt < GENERATED_NAME_ATTEMPTS; attempt++) {
    const { data: existingPlayers } = await supabase.from('players').select('name').eq('game_id', gameId)
    const generatedName = generateAnonymousDisplayName((existingPlayers ?? []).map((p) => p.name))
    result = await getSupabaseAdmin()
      .from('players')
      .insert({ ...row, game_id: gameId, name: generatedName })
      .select()
      .single()
    if (playerJoinRejection(result.error) !== 'name_taken') break
  }
  return result!
}

async function nameTaken(gameId: string, name: string, excludePlayerId?: string) {
  let query = supabase.from('players').select('id').eq('game_id', gameId).ilike('name', name)
  if (excludePlayerId) query = query.neq('id', excludePlayerId)
  const { data } = await query.maybeSingle()
  return !!data
}

async function participantClaimed(gameId: string, participantId: string, excludePlayerId?: string) {
  let query = supabase.from('players').select('id').eq('game_id', gameId).eq('participant_id', participantId)
  if (excludePlayerId) query = query.neq('id', excludePlayerId)
  const { data } = await query.maybeSingle()
  return !!data
}

function resolveIdentityGender(
  rawIdentity: unknown,
  voteGender: 'male' | 'female' | 'both',
  fallback?: ParticipantGender | null
): ParticipantGender | null {
  const identity = normalizeGender(String(rawIdentity ?? ''))
  if (identity) return identity
  if (voteGender !== 'both') return voteGender
  return fallback ?? null
}

export async function POST(req: NextRequest) {
  const limited = await enforceRateLimit(req, RATE_LIMITS.join)
  if (limited) return limited

  const { data: body, error: bodyError } = await parseJsonBody(req, createPlayerSchema)
  if (bodyError) return bodyError

  const {
    gameCode,
    playerName,
    gender: rawGender,
    pollGender: rawPollGender,
    identityGender: rawIdentityGender,
    participantId: rawParticipantId,
    joinAsViewer: rawJoinAsViewer,
    monopolyToken: rawMonopolyToken,
    roomMemberCode,
    tournamentToken,
  } = body

  let name = playerName?.trim() ?? ''
  const country = req.headers.get('cf-ipcountry') ?? null
  const gameId = gameCode.toUpperCase()
  const { data: gameRow } = await getSupabaseAdmin().from('games').select('*').eq('id', gameId).maybeSingle()
  if (!gameRow) return NextResponse.json({ error: 'Game not found' }, { status: 404 })

  const roomMember = await resolveRoomMemberForGame(supabase, gameId, roomMemberCode)
  const roomMemberId = roomMember?.id ?? null
  if (!name && roomMember?.display_name) {
    name = roomMember.display_name.trim()
  }

  // Cross-device continuation: if the caller is a signed-in profile that is
  // already hosting this game, or already sitting in it from another device,
  // return a soft 409 so the client can prompt "Continue here / Keep on the
  // other device" instead of silently seating a second copy of the same
  // account. The client retries with continueOnThisDevice: true to bypass —
  // and when they were already a player, we hand back the existing row so
  // they pick up right where they left off instead of starting a new seat.
  const joinerUserId = await getProfileFromRequest(req)
  const continueOnThisDevice = body.continueOnThisDevice === true
  // A host_token that matches the game's own host_token proves the caller IS
  // the host device (SecureStore holds it only on that device). Without this
  // shortcut the host would hit the cross-device 409 when playing along in
  // their own lobby, because host_user_id is set to their own auth uid.
  const suppliedHostToken = body.hostToken?.trim() || null
  const gameHostToken = (gameRow as { host_token?: string | null }).host_token ?? null
  const callerIsHostDevice = !!suppliedHostToken && !!gameHostToken && suppliedHostToken === gameHostToken
  if (joinerUserId) {
    const hostUserId = (gameRow as { host_user_id?: string | null }).host_user_id ?? null
    if (hostUserId && hostUserId === joinerUserId && !continueOnThisDevice && !callerIsHostDevice) {
      return NextResponse.json(
        {
          error: 'You’re already hosting this game on another device.',
          reason: 'already_hosting',
          gameCode: gameId,
        },
        { status: 409 }
      )
    }
    const { data: existingPlayer } = await getSupabaseAdmin()
      .from('players')
      .select('id, name, gender, identity_gender, joined_at, spectator, is_eliminated, resume_token')
      .eq('game_id', gameId)
      .eq('user_id', joinerUserId)
      .maybeSingle()
    if (existingPlayer) {
      if (!continueOnThisDevice) {
        return NextResponse.json(
          {
            error: 'You’re already a player in this game on another device.',
            reason: 'already_joined',
            gameCode: gameId,
            existingPlayerName: (existingPlayer as { name?: string | null }).name ?? null,
          },
          { status: 409 }
        )
      }
      // Continue on this device: rotate the resume token first so the old
      // device's stored token stops authenticating — a "Continue here" must
      // move control, not clone it. Only the freshly-minted token is returned
      // to this device.
      const rotatedResumeToken = generateResumeToken()
      const { data: rotated, error: rotateError } = await getSupabaseAdmin()
        .from('players')
        .update({ resume_token: rotatedResumeToken })
        .eq('id', (existingPlayer as { id: string }).id)
        .select('id, name, gender, identity_gender, joined_at, spectator, is_eliminated, resume_token')
        .single()
      if (rotateError || !rotated) {
        return NextResponse.json({ error: internalErrorMessage('players', rotateError) }, { status: 500 })
      }
      return jsonPlayerJoin(roomMemberId, rotated, gameRow as Game, {}, joinerUserId)
    }
  }

  // Reconnect / refresh reclaim: if this device already holds a seat in this game — proven
  // by its resume_token (saved locally at join) — return THAT row instead of creating a new
  // one. Without this, re-entering an *active* game falls through to the join branches below,
  // where active-game joins default to spectator, silently demoting a real player to a viewer
  // after a network blip. Idempotent and role-preserving; mirrors the tournament reclaim below.
  if (body.resumeToken) {
    const token = normalizeResumeToken(body.resumeToken)
    if (token.length >= 4) {
      const { data: existing } = await getSupabaseAdmin()
        .from('players')
        .select('id, name, gender, identity_gender, joined_at, spectator, is_eliminated, resume_token')
        .eq('game_id', gameId)
        .eq('resume_token', token)
        .maybeSingle()
      if (existing) {
        const reclaimType = parseGameType(gameRow.game_type)
        if (
          isQuickDrawGame(reclaimType) &&
          gameRow.status === 'active' &&
          existing.spectator !== true &&
          existing.is_eliminated !== true
        ) {
          const { error: assignError } = await registerQuickDrawLateJoinPlayer(getSupabaseAdmin(), gameId, existing.id)
          if (assignError) return NextResponse.json({ error: assignError }, { status: 500 })
        }
        return jsonPlayerJoin(roomMemberId, existing, gameRow as Game, {}, joinerUserId)
      }
    }
  }

  // Tournament games have no per-game login: a player is identified by the secret
  // token they got when they joined the tournament (kept in their browser, sent here).
  // Verify it so only the real player can take or reclaim their seat, and so a reload /
  // new tab / reconnect lands them back in it instead of being told their name is taken.
  if (gameRow.tournament_id) {
    const admin = getSupabaseAdmin()
    let verifiedName: string | null = null
    if (tournamentToken) {
      const { data: tokenRow } = await admin
        .from('tournament_player_tokens')
        .select('player_id')
        .eq('tournament_id', gameRow.tournament_id)
        .eq('token', tournamentToken)
        .maybeSingle()
      if (tokenRow) {
        const { data: tp } = await admin
          .from('tournament_players')
          .select('player_name')
          .eq('id', tokenRow.player_id)
          .maybeSingle()
        if (tp) verifiedName = tp.player_name
      }
    }

    if (verifiedName) {
      // Identity proven: force the canonical tournament name (ignore any spoofed name),
      // and resume an existing seat in this room if there is one.
      name = verifiedName
      const { data: existingRows } = await admin
        .from('players')
        .select('id, name, gender, identity_gender, spectator, resume_token, joined_at')
        .eq('game_id', gameId)
        .ilike('name', name)
        .order('joined_at', { ascending: true })
        .limit(1)
      const existing = existingRows?.[0]
      if (existing) return jsonPlayerJoin(roomMemberId, existing, gameRow as Game, {}, joinerUserId)
      // Otherwise fall through to a normal first-time seat under the canonical name.
    } else if (name) {
      // No valid token: refuse to let this join take a name that belongs to a
      // tournament participant — that's the impersonation we're preventing. Watchers
      // use generated names that never match a participant, so they're unaffected.
      const { data: clash } = await admin
        .from('tournament_players')
        .select('id')
        .eq('tournament_id', gameRow.tournament_id)
        .ilike('player_name', name)
        .maybeSingle()
      if (clash) {
        return NextResponse.json(
          { error: 'That name belongs to a tournament player — open the game from your tournament lobby to join.' },
          { status: 403 }
        )
      }
    }
  }

  // A room its host ended takes no new seat, whichever game it is and however the join read the room (before or after the finish):
  // the BEFORE INSERT trigger refuses the same join with the same answer. Reconnects (above) are unaffected, and games that finished for
  // any other reason keep taking late joiners.
  if (gameRow.status === 'finished' && (gameRow as { result_reason?: string | null }).result_reason === 'host_ended') {
    return NextResponse.json({ error: 'This session has ended' }, { status: 409 })
  }

  const rowGameType = parseGameType(gameRow.game_type)
  const lobbyLimits = await fetchGamePlayerLimits(supabase)

  if (isAnonymousMessagesGame(rowGameType)) {
    if (gameRow.status === 'finished') {
      return NextResponse.json({ error: 'This session has ended' }, { status: 400 })
    }
    if (gameRow.status === 'active' && !allowLateJoin(gameRow as Game)) {
      return NextResponse.json(
        { error: 'This session has started — wait for the host to open the lobby again' },
        { status: 400 }
      )
    }
    if (gameRow.status !== 'waiting' && gameRow.status !== 'active') {
      return NextResponse.json({ error: 'Cannot join this session' }, { status: 400 })
    }

    const maxPlayers = lobbyMaxPlayersFromGame('anonymous_messages', gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)

    // An explicit viewer join is inserted as spectator and consumes no participant seat, so a
    // full lobby only turns away joins that would take one.
    if (gameRow.status === 'waiting' && (playerCount ?? 0) >= maxPlayers && rawJoinAsViewer !== true) {
      return NextResponse.json({ error: 'This room is full' }, { status: 400 })
    }

    const { data: player, error } = await insertGeneratedNamePlayer(gameId, {
      country,
      gender: 'both',
      identity_gender: null,
      participant_id: null,
      // An explicit watch-only join stays a spectator even while the room is still in the lobby.
      spectator: rawJoinAsViewer === true || spectatorForActiveJoin(gameRow as Game, true),
    })

    if (error) return await joinInsertFailure(error, 'players', ROOM_JOIN_MESSAGES)

    await linkPlayerToRoomMember(supabase, player.id, roomMemberId)

    const canChat = anonymousPlayerCanChat(player, gameRow)

    return NextResponse.json({
      playerId: player.id,
      playerName: player.name,
      playerGender: player.gender,
      playerIdentityGender: player.identity_gender,
      resumeToken: player.resume_token ?? null,
      canChat,
    })
  }

  if (isSecretMessageGame(rowGameType)) {
    if (gameRow.status !== 'active') {
      return NextResponse.json({ error: 'This board is closed' }, { status: 400 })
    }

    const { data: player, error } = await insertGeneratedNamePlayer(gameId, {
      country,
      gender: 'both',
      identity_gender: null,
      participant_id: null,
      spectator: false,
    })

    if (error) return await joinInsertFailure(error, 'players', ROOM_JOIN_MESSAGES)

    await linkPlayerToRoomMember(supabase, player.id, roomMemberId)

    return NextResponse.json({
      playerId: player.id,
      playerName: player.name,
      playerGender: player.gender,
      playerIdentityGender: player.identity_gender,
      resumeToken: player.resume_token ?? null,
      canChat: true,
    })
  }

  if (isBingoGame(rowGameType)) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }
    const choiceError = lateJoinChoiceError(gameRow as Game, rawJoinAsViewer)
    if (choiceError) return NextResponse.json({ error: choiceError }, { status: 400 })

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const maxPlayers = lobbyMaxPlayersFromGame('bingo', gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)

    const seatsFull = gameRow.status === 'waiting' && (playerCount ?? 0) >= maxPlayers
    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This bingo room is full')
    if (seatFullResp) return seatFullResp

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator = spectatorOnJoin(gameRow as Game, rawJoinAsViewer)

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', BINGO_JOIN_MESSAGES)

    if (!isSpectator && (gameRow.status === 'waiting' || gameRow.status === 'active')) {
      const { error: cardError } = await createBingoCardForPlayer(getSupabaseAdmin(), gameId, player.id)
      if (cardError) return NextResponse.json({ error: cardError }, { status: 500 })
    }

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  if (isMonopolyGame(rowGameType)) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const maxPlayers = lobbyMaxPlayersFromGame('monopoly', gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)

    let seatsFull = gameRow.status === 'waiting' && (playerCount ?? 0) >= maxPlayers

    // ── Bots-in-room: humans never lose a seat to a bot (Monopoly branch) ──
    // Mirrors the Whot eviction below. Lobby only — a Monopoly seat mid-game
    // carries cash + properties + position that we can't safely transfer to a
    // joining human, so mid-game arrivals fall through to spectator seating
    // and can take a real seat at the next replay.
    if (seatsFull && rawJoinAsViewer !== true) {
      const { data: newestBot } = await supabase
        .from('players')
        .select('id')
        .eq('game_id', gameId)
        .eq('is_bot', true)
        .eq('spectator', false)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (newestBot) {
        // LIFO eviction — same behaviour Whot ships. The delete cascades the
        // bot's monopoly_token so the joining human can claim it.
        await getSupabaseAdmin().from('players').delete().eq('id', newestBot.id).eq('game_id', gameId)
        seatsFull = false
      }
    }

    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This game is full')
    if (seatFullResp) return seatFullResp

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator =
      seatsFull ||
      // An EXPLICIT "watch only" join is a spectator even in a waiting lobby. Without this the
      // seat-based games ignored `joinAsViewer` until the game was active, so a deliberate
      // viewer — most visibly the host who chose "Host only" — was treated as a real player
      // and made to satisfy the player-join rules (Monopoly demanded a board token). This is
      // the same clause `spectatorOnJoin` carries; the active-game branch below keeps its
      // hardcoded `true` because these games never admit a mid-game player.
      rawJoinAsViewer === true ||
      (gameRow.status === 'active' ? spectatorForActiveJoin(gameRow as Game, true) : false)

    if (!isSpectator) {
      if (!rawMonopolyToken || !isMonopolyTokenId(rawMonopolyToken)) {
        return NextResponse.json({ error: 'Pick a player token to join' }, { status: 400 })
      }
      const { data: tokenTaken } = await supabase
        .from('players')
        .select('id')
        .eq('game_id', gameId)
        .eq('monopoly_token', rawMonopolyToken)
        .maybeSingle()
      if (tokenTaken) {
        return NextResponse.json({ error: 'That token is already taken — pick another' }, { status: 400 })
      }
    }

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
        monopoly_token: isSpectator ? null : rawMonopolyToken,
      })
      .select()
      .single()

    if (error) {
      if (error.code === '23505') {
        return NextResponse.json({ error: 'That token is already taken — pick another' }, { status: 400 })
      }
      return await joinInsertFailure(error, 'players', GAME_JOIN_MESSAGES)
    }

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  if (isYahtzeeGame(rowGameType)) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const maxPlayers = lobbyMaxPlayersFromGame('yahtzee', gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)

    const seatsFull = gameRow.status === 'waiting' && (playerCount ?? 0) >= maxPlayers
    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This game is full')
    if (seatFullResp) return seatFullResp

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator =
      seatsFull ||
      // An EXPLICIT "watch only" join is a spectator even in a waiting lobby. Without this the
      // seat-based games ignored `joinAsViewer` until the game was active, so a deliberate
      // viewer — most visibly the host who chose "Host only" — was treated as a real player
      // and made to satisfy the player-join rules (Monopoly demanded a board token). This is
      // the same clause `spectatorOnJoin` carries; the active-game branch below keeps its
      // hardcoded `true` because these games never admit a mid-game player.
      rawJoinAsViewer === true ||
      (gameRow.status === 'active' ? spectatorForActiveJoin(gameRow as Game, true) : false)

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', GAME_JOIN_MESSAGES)

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  if (isWhotGame(rowGameType) || isCrazyEightsGame(rowGameType) || isUnoGame(rowGameType)) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const limitKey = isCrazyEightsGame(rowGameType) ? 'crazy_eights' : isUnoGame(rowGameType) ? 'uno' : 'whot'
    const maxPlayers = lobbyMaxPlayersFromGame(limitKey, gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)

    // ── Bots-in-room: humans never lose a seat to a bot ────────────────────
    // If the room is at cap but any of the seats are bots (Whot only for now
    // — see docs/bots-in-room-plan.md), evict the newest bot to make room
    // for the human, in the lobby only. Mid-game bot eviction is a Phase 2
    // improvement: dealing a mid-game hand to a joining human needs engine
    // help we haven't wired for `waiting` → `active` transition yet.
    let seatsFull = gameRow.status === 'waiting' && (playerCount ?? 0) >= maxPlayers
    if (seatsFull && isWhotGame(rowGameType) && rawJoinAsViewer !== true) {
      const { data: newestBot } = await supabase
        .from('players')
        .select('id')
        .eq('game_id', gameId)
        .eq('is_bot', true)
        .eq('spectator', false)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (newestBot) {
        // LIFO — the newest bot cedes first. Comes with a small race window:
        // if two humans arrive simultaneously to a room with N bots, both
        // may see N bots and each try to evict; the delete is idempotent so
        // the second just gets a 0-row result. Worst case one human still
        // hits "room full" and retries — no data corruption.
        await getSupabaseAdmin().from('players').delete().eq('id', newestBot.id).eq('game_id', gameId)
        seatsFull = false
      }
    }

    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This game is full')
    if (seatFullResp) return seatFullResp

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator =
      seatsFull ||
      // An EXPLICIT "watch only" join is a spectator even in a waiting lobby. Without this the
      // seat-based games ignored `joinAsViewer` until the game was active, so a deliberate
      // viewer — most visibly the host who chose "Host only" — was treated as a real player
      // and made to satisfy the player-join rules (Monopoly demanded a board token). This is
      // the same clause `spectatorOnJoin` carries; the active-game branch below keeps its
      // hardcoded `true` because these games never admit a mid-game player.
      rawJoinAsViewer === true ||
      (gameRow.status === 'active' ? spectatorForActiveJoin(gameRow as Game, true) : false)

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', GAME_JOIN_MESSAGES)

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  if (isLudoGame(rowGameType) || isMahjongGame(rowGameType) || isSnakeAndLadderGame(rowGameType)) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const limitKey = isSnakeAndLadderGame(rowGameType)
      ? 'snake_and_ladder'
      : isMahjongGame(rowGameType)
        ? 'mahjong'
        : 'ludo'
    const maxPlayers = lobbyMaxPlayersFromGame(limitKey, gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)

    const seatsFull = gameRow.status === 'waiting' && (playerCount ?? 0) >= maxPlayers
    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This game is full')
    if (seatFullResp) return seatFullResp

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator =
      seatsFull ||
      // An EXPLICIT "watch only" join is a spectator even in a waiting lobby. Without this the
      // seat-based games ignored `joinAsViewer` until the game was active, so a deliberate
      // viewer — most visibly the host who chose "Host only" — was treated as a real player
      // and made to satisfy the player-join rules (Monopoly demanded a board token). This is
      // the same clause `spectatorOnJoin` carries; the active-game branch below keeps its
      // hardcoded `true` because these games never admit a mid-game player.
      rawJoinAsViewer === true ||
      (gameRow.status === 'active' ? spectatorForActiveJoin(gameRow as Game, true) : false)

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', GAME_JOIN_MESSAGES)

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  if (
    isTicTacToeGame(rowGameType) ||
    isChessGame(rowGameType) ||
    isCheckersGame(rowGameType) ||
    isAyoGame(rowGameType) ||
    isScrabbleGame(rowGameType)
  ) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const limitKey = isChessGame(rowGameType)
      ? 'chess'
      : isCheckersGame(rowGameType)
        ? 'checkers'
        : isAyoGame(rowGameType)
          ? 'ayo'
          : isScrabbleGame(rowGameType)
            ? 'scrabble'
            : 'tic_tac_toe'
    const maxPlayers = lobbyMaxPlayersFromGame(limitKey, gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)

    const seatsFull = gameRow.status === 'waiting' && (playerCount ?? 0) >= maxPlayers
    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This game is full')
    if (seatFullResp) return seatFullResp

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator =
      seatsFull ||
      // An EXPLICIT "watch only" join is a spectator even in a waiting lobby. Without this the
      // seat-based games ignored `joinAsViewer` until the game was active, so a deliberate
      // viewer — most visibly the host who chose "Host only" — was treated as a real player
      // and made to satisfy the player-join rules (Monopoly demanded a board token). This is
      // the same clause `spectatorOnJoin` carries; the active-game branch below keeps its
      // hardcoded `true` because these games never admit a mid-game player.
      rawJoinAsViewer === true ||
      (gameRow.status === 'active' ? spectatorForActiveJoin(gameRow as Game, true) : false)

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', GAME_JOIN_MESSAGES)

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  if (isCodewordsGame(rowGameType)) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }
    const choiceError = lateJoinChoiceError(gameRow as Game, rawJoinAsViewer)
    if (choiceError) return NextResponse.json({ error: choiceError }, { status: 400 })

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const maxPlayers = lobbyMaxPlayersFromGame('codewords', gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)

    const seatsFull = gameRow.status === 'waiting' && (playerCount ?? 0) >= maxPlayers
    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This game is full')
    if (seatFullResp) return seatFullResp

    if (gameRow.status === 'active' && (playerCount ?? 0) >= maxPlayers) {
      return NextResponse.json({ error: 'This game is full' }, { status: 400 })
    }

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator = spectatorOnJoin(gameRow as Game, rawJoinAsViewer)

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', GAME_JOIN_MESSAGES)

    if (gameRow.status === 'active' && !isSpectator) {
      const { role, error: assignError } = await assignCodewordsLateJoinOperative(getSupabaseAdmin(), gameId, player.id)
      if (assignError) {
        if (await rollbackLateJoinSeat(gameId, player.id)) {
          return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
        }
        return NextResponse.json({ error: assignError }, { status: 500 })
      }
      return jsonPlayerJoin(roomMemberId, player, gameRow as Game, role ? { codewordsRole: role } : {}, joinerUserId)
    }

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  if (isDescribeItGame(rowGameType)) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }
    const choiceError = lateJoinChoiceError(gameRow as Game, rawJoinAsViewer)
    if (choiceError) return NextResponse.json({ error: choiceError }, { status: 400 })

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const maxPlayers = lobbyMaxPlayersFromGame('describe_it', gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)
    const seatsFull = (playerCount ?? 0) >= maxPlayers
    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This game is full')
    if (seatFullResp) return seatFullResp

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator = spectatorOnJoin(gameRow as Game, rawJoinAsViewer)
    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
      })
      .select()
      .single()
    if (error) return await joinInsertFailure(error, 'describe-it:join', GAME_JOIN_MESSAGES)

    // Late joiner as a player → auto-assign to the smallest team so they can play.
    if (gameRow.status === 'active' && !isSpectator) {
      const { error: assignError } = await assignDescribeItLateJoinTeam(getSupabaseAdmin(), gameId, player.id)
      if (assignError && !(await rollbackLateJoinSeat(gameId, player.id))) {
        return NextResponse.json({ error: assignError }, { status: 500 })
      }
    }

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  if (isWordRushGame(rowGameType)) {
    const joinCheck = canJoinGame(gameRow as Game)
    if (!joinCheck.ok) {
      return NextResponse.json({ error: joinCheck.error }, { status: 400 })
    }
    const choiceError = lateJoinChoiceError(gameRow as Game, rawJoinAsViewer)
    if (choiceError) return NextResponse.json({ error: choiceError }, { status: 400 })

    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    const maxPlayers = lobbyMaxPlayersFromGame('word_rush', gameRow, lobbyLimits)
    const { count: playerCount } = await supabase
      .from('players')
      .select('id', { count: 'exact', head: true })
      .eq('game_id', gameId)
      .eq('spectator', false)
    const seatsFull = (playerCount ?? 0) >= maxPlayers
    const seatFullResp = seatFullGate(gameRow as Game, seatsFull, rawJoinAsViewer, 'This game is full')
    if (seatFullResp) return seatFullResp

    if (await nameTaken(gameId, name)) {
      return NextResponse.json({ error: 'That name is already taken' }, { status: 400 })
    }

    const isSpectator = spectatorOnJoin(gameRow as Game, rawJoinAsViewer)
    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: gameId,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: isSpectator,
      })
      .select()
      .single()
    if (error) return await joinInsertFailure(error, 'word-rush:join', GAME_JOIN_MESSAGES)

    if (gameRow.status === 'active' && !isSpectator) {
      const { error: assignError } = await assignWordRushLateJoinTeam(getSupabaseAdmin(), gameId, player.id)
      if (assignError && !(await rollbackLateJoinSeat(gameId, player.id))) {
        return NextResponse.json({ error: assignError }, { status: 500 })
      }
    }

    return jsonPlayerJoin(roomMemberId, player, gameRow as Game, {}, joinerUserId)
  }

  const joinCheck = canJoinGame(gameRow as Game)
  if (!joinCheck.ok) {
    return NextResponse.json({ error: joinCheck.error }, { status: 400 })
  }
  const game = gameRow
  const id = gameId
  const gameType = parseGameType(game.game_type)
  const choiceError = lateJoinChoiceError(game as Game, rawJoinAsViewer)
  if (choiceError) return NextResponse.json({ error: choiceError }, { status: 400 })
  const joinSpectator = spectatorOnJoin(game as Game, rawJoinAsViewer)

  if (isNameOnlyPlayerJoin(gameType) || (isHotSeat(gameType) && isJoinersPollMode(game as import('@/types').Game))) {
    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }

    if (isLobbyLimitGameType(gameType)) {
      const maxPlayers = lobbyMaxPlayersFromGame(gameType, game!, lobbyLimits)
      const { count: playerCount } = await supabase
        .from('players')
        .select('id', { count: 'exact', head: true })
        .eq('game_id', id)
        .eq('spectator', false)

      const seatsFull = game.status === 'waiting' && (playerCount ?? 0) >= maxPlayers
      const seatFullResp = seatFullGate(game as Game, seatsFull, rawJoinAsViewer, 'This room is full')
      if (seatFullResp) return seatFullResp
    }

    if (await nameTaken(id, name)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: id,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: joinSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', ROOM_JOIN_MESSAGES)

    if (isQuickDrawGame(gameType) && game.status === 'active' && !joinSpectator) {
      const { error: assignError } = await registerQuickDrawLateJoinPlayer(getSupabaseAdmin(), id, player.id)
      if (assignError && !(await rollbackLateJoinSeat(id, player.id))) {
        return NextResponse.json({ error: assignError }, { status: 500 })
      }
    }

    if (isMafiaGame(gameType) && game.status === 'active') {
      await announceMafiaLateJoin(getSupabaseAdmin(), id, player.name)
    }

    return jsonPlayerJoin(roomMemberId, player, game as Game, {}, joinerUserId)
  }

  if (isGenderFreeJoinersJoin(game as import('@/types').Game)) {
    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }
    if (await nameTaken(id, name)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const { data: existingPlayers } = await supabase.from('players').select('id, name').eq('game_id', id)
    const displayOrder = existingPlayers?.length ?? 0

    const { data: participant, error: partError } = await getSupabaseAdmin()
      .from('participants')
      .insert({
        game_id: id,
        name,
        gender: 'female',
        display_order: displayOrder,
      })
      .select()
      .single()

    if (partError) return NextResponse.json({ error: internalErrorMessage('players', partError) }, { status: 500 })

    const { data: player, error: playerError } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: id,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: participant.id,
        spectator: joinSpectator,
      })
      .select()
      .single()

    if (playerError) {
      // A rejection is clean only once the seatless participant is gone: report the cleanup failure instead (and name the orphan).
      const { error: cleanupError } = await getSupabaseAdmin().from('participants').delete().eq('id', participant.id)
      if (cleanupError) {
        console.error(`players: participant ${participant.id} is orphaned after a refused seat insert`, cleanupError)
        // A CONFIRMED closed-session refusal stays the answer (the same join against the finished room is a 409 before any participant
        // exists): the orphan is reported to the operator through the log above, not by turning a known refusal into a retryable 500.
        if (isClosedSessionRefusal(playerError))
          return await joinInsertFailure(playerError, 'players', ROOM_JOIN_MESSAGES)
        return NextResponse.json({ error: internalErrorMessage('players', cleanupError) }, { status: 500 })
      }
      return await joinInsertFailure(playerError, 'players', ROOM_JOIN_MESSAGES)
    }

    return jsonPlayerJoin(roomMemberId, player, game as Game, {}, joinerUserId)
  }

  if (isGenderFreeVotersJoin(game as import('@/types').Game)) {
    if (!name) {
      return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
    }
    if (await nameTaken(id, name)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: id,
        country,
        name,
        gender: 'both',
        identity_gender: null,
        participant_id: null,
        spectator: joinSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', ROOM_JOIN_MESSAGES)

    return jsonPlayerJoin(roomMemberId, player, game as Game, {}, joinerUserId)
  }

  if (isGenderFreeImportJoin(game as import('@/types').Game) && isImportClaimMode(game as import('@/types').Game)) {
    const participantId = String(rawParticipantId ?? '').trim()
    if (!participantId) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }

    const { data: existingPlayers } = await supabase.from('players').select('id, name').eq('game_id', id)

    const { data: participant } = await supabase
      .from('participants')
      .select('id, name')
      .eq('id', participantId)
      .eq('game_id', id)
      .maybeSingle()

    if (!participant) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }

    if (await participantClaimed(id, participantId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const claimName = participant.name
    if (existingPlayers?.some((p) => p.name.toLowerCase() === claimName.toLowerCase())) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: id,
        country,
        name: claimName,
        gender: 'both',
        identity_gender: null,
        participant_id: participantId,
        spectator: joinSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', ROOM_JOIN_MESSAGES)

    return jsonPlayerJoin(roomMemberId, player, game as Game, {}, joinerUserId)
  }

  const gender = normalizePlayerGender(String(rawGender ?? ''))
  if (!gender) {
    return NextResponse.json({ error: 'Please select male, female, or both' }, { status: 400 })
  }

  if (isImportClaimMode(game as import('@/types').Game)) {
    const participantId = String(rawParticipantId ?? '').trim()
    if (!participantId) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }

    const { data: existingPlayers } = await supabase.from('players').select('id, name').eq('game_id', id)

    const { data: participant } = await supabase
      .from('participants')
      .select('id, name, gender')
      .eq('id', participantId)
      .eq('game_id', id)
      .maybeSingle()

    if (!participant) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }

    if (await participantClaimed(id, participantId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const claimName = participant.name
    if (existingPlayers?.some((p) => p.name.toLowerCase() === claimName.toLowerCase())) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const identityGender = resolveIdentityGender(
      rawIdentityGender,
      gender,
      participant.gender === 'male' ? 'male' : 'female'
    )
    if (!identityGender) {
      return NextResponse.json({ error: 'Please select male or female' }, { status: 400 })
    }

    const { data: player, error } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: id,
        country,
        name: claimName,
        gender,
        identity_gender: identityGender,
        participant_id: participantId,
        spectator: joinSpectator,
      })
      .select()
      .single()

    if (error) return await joinInsertFailure(error, 'players', ROOM_JOIN_MESSAGES)

    await syncImportParticipantBallot(supabase, id, participantId, gender, identityGender, rawPollGender ?? undefined)

    return jsonPlayerJoin(roomMemberId, player, game as Game, {}, joinerUserId)
  }

  if (!name) {
    return NextResponse.json({ error: 'playerName is required' }, { status: 400 })
  }

  const { data: existingPlayers } = await supabase.from('players').select('id, name').eq('game_id', id)

  if (existingPlayers?.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
  }

  if (isVoterOnlyMode(game as import('@/types').Game)) {
    const identityGender = resolveIdentityGender(rawIdentityGender, gender, null)
    if (!identityGender) {
      return NextResponse.json({ error: 'Please select male or female' }, { status: 400 })
    }

    const { data: player, error: playerError } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: id,
        country,
        name,
        gender,
        identity_gender: identityGender,
        participant_id: null,
        spectator: joinSpectator,
      })
      .select()
      .single()

    if (playerError) return await joinInsertFailure(playerError, 'players', ROOM_JOIN_MESSAGES)

    return jsonPlayerJoin(roomMemberId, player, game as Game, {}, joinerUserId)
  }

  if (isJoinersPollMode(game as import('@/types').Game)) {
    const identityGender = resolveIdentityGender(rawIdentityGender, gender, null)
    if (!identityGender) {
      return NextResponse.json({ error: 'Please select male or female' }, { status: 400 })
    }
    const pollGender = gender === 'both' ? (normalizeGender(String(rawPollGender ?? '')) ?? identityGender) : gender
    if (!pollGender) {
      return NextResponse.json({ error: 'Please select male or female' }, { status: 400 })
    }
    const displayOrder = existingPlayers?.length ?? 0

    const { data: participant, error: partError } = await getSupabaseAdmin()
      .from('participants')
      .insert({
        game_id: id,
        name,
        gender: pollGender,
        display_order: displayOrder,
      })
      .select()
      .single()

    if (partError) return NextResponse.json({ error: internalErrorMessage('players', partError) }, { status: 500 })

    const { data: player, error: playerError } = await getSupabaseAdmin()
      .from('players')
      .insert({
        game_id: id,
        country,
        name,
        gender,
        identity_gender: identityGender,
        participant_id: participant.id,
        spectator: joinSpectator,
      })
      .select()
      .single()

    if (playerError) {
      // A rejection is clean only once the seatless participant is gone: report the cleanup failure instead (and name the orphan).
      const { error: cleanupError } = await getSupabaseAdmin().from('participants').delete().eq('id', participant.id)
      if (cleanupError) {
        console.error(`players: participant ${participant.id} is orphaned after a refused seat insert`, cleanupError)
        // A CONFIRMED closed-session refusal stays the answer (the same join against the finished room is a 409 before any participant
        // exists): the orphan is reported to the operator through the log above, not by turning a known refusal into a retryable 500.
        if (isClosedSessionRefusal(playerError))
          return await joinInsertFailure(playerError, 'players', ROOM_JOIN_MESSAGES)
        return NextResponse.json({ error: internalErrorMessage('players', cleanupError) }, { status: 500 })
      }
      return await joinInsertFailure(playerError, 'players', ROOM_JOIN_MESSAGES)
    }

    return jsonPlayerJoin(roomMemberId, player, game as Game, {}, joinerUserId)
  }

  return NextResponse.json({ error: 'Invalid game mode' }, { status: 400 })
}

export async function PATCH(req: NextRequest) {
  const { data: body, error: bodyError } = await parseJsonBody(req, updatePlayerSchema)
  if (bodyError) return bodyError

  const {
    gameCode,
    playerId,
    playerName: rawName,
    monopolyToken: rawMonopolyTokenUpdate,
    gender: rawGender,
    pollGender: rawPollGender,
    identityGender: rawIdentityGender,
    participantId: rawParticipantId,
    hostToken,
    resumeToken,
  } = body

  let game: { participant_mode: string } | null
  let id: string

  if (hostToken) {
    const auth = await assertHostGame(getSupabaseAdmin(), gameCode, hostToken)
    if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })
    game = auth.game
    id = auth.id
  } else {
    const session = await assertPlayerSessionGame(gameCode)
    if (session.error) return NextResponse.json({ error: session.error }, { status: session.status })
    // Non-host callers may only edit their OWN player — prove ownership via resume_token.
    const owner = await assertPlayer(getSupabaseAdmin(), gameCode, resumeToken)
    if (owner.error) return NextResponse.json({ error: owner.error }, { status: owner.status })
    if (owner.player.id !== playerId) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 })
    game = session.game
    id = session.id
  }

  const { data: player } = await getSupabaseAdmin()
    .from('players')
    .select('*')
    .eq('id', playerId)
    .eq('game_id', id)
    .maybeSingle()

  if (!player) return NextResponse.json({ error: 'Player not found' }, { status: 404 })

  // Monopoly: swap your board token from the lobby. Isolated single-field update —
  // only fires when a token is sent (name/gender edits never carry one).
  if (rawMonopolyTokenUpdate !== undefined) {
    const token = String(rawMonopolyTokenUpdate)
    if (!isMonopolyTokenId(token)) {
      return NextResponse.json({ error: 'Pick a valid token' }, { status: 400 })
    }
    const { data: gameRow } = await getSupabaseAdmin().from('games').select('status').eq('id', id).maybeSingle()
    if (gameRow?.status !== 'waiting') {
      return NextResponse.json({ error: 'Tokens lock once the game starts' }, { status: 400 })
    }
    if (player.spectator) {
      return NextResponse.json({ error: 'Watchers don’t use a board token' }, { status: 400 })
    }
    const { data: clash } = await getSupabaseAdmin()
      .from('players')
      .select('id')
      .eq('game_id', id)
      .eq('monopoly_token', token)
      .neq('id', playerId)
      .maybeSingle()
    if (clash) {
      return NextResponse.json({ error: 'That token was just taken — pick another' }, { status: 400 })
    }
    const { data: updatedPlayer, error } = await getSupabaseAdmin()
      .from('players')
      .update({ monopoly_token: token })
      .eq('id', playerId)
      .select()
      .single()
    if (error) {
      if (error.code === '23505') {
        return NextResponse.json({ error: 'That token was just taken — pick another' }, { status: 400 })
      }
      return NextResponse.json({ error: internalErrorMessage('players', error) }, { status: 500 })
    }
    return NextResponse.json({
      playerId: updatedPlayer.id,
      playerName: updatedPlayer.name,
      playerGender: updatedPlayer.gender,
    })
  }

  const gameType = parseGameType((game as { game_type?: string }).game_type)

  if (isNameOnlyPlayerJoin(gameType) || (isHotSeat(gameType) && isJoinersPollMode(game as import('@/types').Game))) {
    if (rawName === undefined) {
      return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
    }
    const name = String(rawName).trim()
    if (!name) return NextResponse.json({ error: 'Name cannot be empty' }, { status: 400 })
    if (await nameTaken(id, name, playerId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const { data: updatedPlayer, error } = await getSupabaseAdmin()
      .from('players')
      .update({ name })
      .eq('id', playerId)
      .select()
      .single()

    if (error) return NextResponse.json({ error: internalErrorMessage('players', error) }, { status: 500 })

    return NextResponse.json({
      playerId: updatedPlayer.id,
      playerName: updatedPlayer.name,
      playerGender: updatedPlayer.gender,
    })
  }

  if (isGenderFreeJoinersJoin(game as import('@/types').Game)) {
    if (rawName === undefined) {
      return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
    }
    const name = String(rawName).trim()
    if (!name) return NextResponse.json({ error: 'Name cannot be empty' }, { status: 400 })
    if (await nameTaken(id, name, playerId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const { data: updatedPlayer, error } = await getSupabaseAdmin()
      .from('players')
      .update({ name })
      .eq('id', playerId)
      .select()
      .single()

    if (error) return NextResponse.json({ error: internalErrorMessage('players', error) }, { status: 500 })

    if (player.participant_id) {
      await getSupabaseAdmin().from('participants').update({ name }).eq('id', player.participant_id)
    }

    return NextResponse.json({
      playerId: updatedPlayer.id,
      playerName: updatedPlayer.name,
      playerGender: updatedPlayer.gender,
      playerIdentityGender: updatedPlayer.identity_gender,
    })
  }

  if (isGenderFreeVotersJoin(game as import('@/types').Game)) {
    if (rawName === undefined) {
      return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
    }
    const name = String(rawName).trim()
    if (!name) return NextResponse.json({ error: 'Name cannot be empty' }, { status: 400 })
    if (await nameTaken(id, name, playerId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const { data: updatedPlayer, error } = await getSupabaseAdmin()
      .from('players')
      .update({ name })
      .eq('id', playerId)
      .select()
      .single()

    if (error) return NextResponse.json({ error: internalErrorMessage('players', error) }, { status: 500 })

    return NextResponse.json({
      playerId: updatedPlayer.id,
      playerName: updatedPlayer.name,
      playerGender: updatedPlayer.gender,
      playerIdentityGender: updatedPlayer.identity_gender,
    })
  }

  if (isGenderFreeImportJoin(game as import('@/types').Game) && isImportClaimMode(game as import('@/types').Game)) {
    if (rawParticipantId === undefined) {
      return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
    }

    const participantId = String(rawParticipantId ?? '').trim()
    if (!participantId) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }

    const { data: participant } = await supabase
      .from('participants')
      .select('id, name')
      .eq('id', participantId)
      .eq('game_id', id)
      .maybeSingle()

    if (!participant) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }

    if (await participantClaimed(id, participantId, playerId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    if (await nameTaken(id, participant.name, playerId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }

    const { data: updatedPlayer, error } = await getSupabaseAdmin()
      .from('players')
      .update({
        name: participant.name,
        participant_id: participantId,
        gender: 'both',
        identity_gender: null,
      })
      .eq('id', playerId)
      .select()
      .single()

    if (error) return NextResponse.json({ error: internalErrorMessage('players', error) }, { status: 500 })

    return NextResponse.json({
      playerId: updatedPlayer.id,
      playerName: updatedPlayer.name,
      playerGender: updatedPlayer.gender,
      playerIdentityGender: updatedPlayer.identity_gender,
    })
  }

  const updates: {
    name?: string
    gender?: 'male' | 'female' | 'both'
    identity_gender?: 'male' | 'female'
    participant_id?: string | null
  } = {}

  if (isImportClaimMode(game as import('@/types').Game) && rawParticipantId !== undefined) {
    const participantId = String(rawParticipantId ?? '').trim()
    if (!participantId) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }
    const { data: participant } = await supabase
      .from('participants')
      .select('id, name, gender')
      .eq('id', participantId)
      .eq('game_id', id)
      .maybeSingle()
    if (!participant) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }
    if (await participantClaimed(id, participantId, playerId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }
    if (await nameTaken(id, participant.name, playerId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }
    updates.name = participant.name
    updates.participant_id = participantId
  } else if (rawName !== undefined) {
    const name = String(rawName).trim()
    if (!name) return NextResponse.json({ error: 'Name cannot be empty' }, { status: 400 })
    if (await nameTaken(id, name, playerId)) {
      return NextResponse.json({ error: 'That name is already taken in this game' }, { status: 400 })
    }
    if (isImportClaimMode(game as import('@/types').Game)) {
      return NextResponse.json({ error: 'Select your name from the game list' }, { status: 400 })
    }
    updates.name = name
  }

  let voteGender = player.gender as 'male' | 'female' | 'both'
  if (rawGender !== undefined) {
    const gender = normalizePlayerGender(String(rawGender))
    if (!gender) return NextResponse.json({ error: 'Please select male, female, or both' }, { status: 400 })
    updates.gender = gender
    voteGender = gender
  }

  if (rawIdentityGender !== undefined) {
    const fallbackParticipantGender = updates.participant_id
      ? (await supabase.from('participants').select('gender').eq('id', updates.participant_id).maybeSingle()).data
          ?.gender
      : player.participant_id
        ? (await supabase.from('participants').select('gender').eq('id', player.participant_id).maybeSingle()).data
            ?.gender
        : null
    const identityGender = resolveIdentityGender(
      rawIdentityGender,
      voteGender,
      fallbackParticipantGender === 'male' ? 'male' : fallbackParticipantGender === 'female' ? 'female' : null
    )
    if (!identityGender) {
      return NextResponse.json({ error: 'Please select male or female' }, { status: 400 })
    }
    updates.identity_gender = identityGender
  } else if (updates.gender !== undefined) {
    const fallbackParticipantGender = updates.participant_id
      ? (await supabase.from('participants').select('gender').eq('id', updates.participant_id).maybeSingle()).data
          ?.gender
      : player.participant_id
        ? (await supabase.from('participants').select('gender').eq('id', player.participant_id).maybeSingle()).data
            ?.gender
        : null
    const identityGender = resolveIdentityGender(
      player.identity_gender,
      voteGender,
      fallbackParticipantGender === 'male' ? 'male' : fallbackParticipantGender === 'female' ? 'female' : null
    )
    if (identityGender) updates.identity_gender = identityGender
  }

  const effectiveVotePref = updates.gender ?? voteGender
  if (updates.identity_gender && effectiveVotePref !== 'both') {
    updates.gender = updates.identity_gender
    voteGender = updates.identity_gender
  }

  if (Object.keys(updates).length === 0 && rawPollGender === undefined) {
    return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
  }

  const participant =
    game!.participant_mode === 'joiners' ? await findJoinerParticipant(supabase, id, player.name) : null

  const pollGender = pollGenderForPlayer(
    voteGender,
    rawPollGender,
    participant?.gender ?? (voteGender === 'both' ? 'female' : voteGender),
    normalizeGender(String(updates.identity_gender ?? player.identity_gender ?? ''))
  )

  if (game!.participant_mode === 'joiners' && voteGender === 'both' && !pollGender) {
    return NextResponse.json({ error: 'Please select male or female' }, { status: 400 })
  }

  const { data: updatedPlayer, error } = await getSupabaseAdmin()
    .from('players')
    .update(updates)
    .eq('id', playerId)
    .select()
    .single()

  if (error) return NextResponse.json({ error: internalErrorMessage('players', error) }, { status: 500 })

  if (game!.participant_mode === 'joiners' && participant) {
    const partUpdates: { name?: string; gender?: 'male' | 'female' } = {}
    if (updates.name) partUpdates.name = updates.name
    if (pollGender) partUpdates.gender = pollGender
    else if (updates.gender && updates.gender !== 'both') partUpdates.gender = updates.gender

    if (Object.keys(partUpdates).length > 0) {
      await getSupabaseAdmin().from('participants').update(partUpdates).eq('id', participant.id)
    }
  }

  if (isImportClaimMode(game as import('@/types').Game)) {
    const participantId = updatedPlayer.participant_id ?? player.participant_id
    const identityGender = normalizeGender(String(updatedPlayer.identity_gender ?? ''))
    if (participantId && identityGender) {
      await syncImportParticipantBallot(
        supabase,
        id,
        participantId,
        updatedPlayer.gender as 'male' | 'female' | 'both',
        identityGender,
        rawPollGender
      )
    }
  }

  return NextResponse.json({
    playerId: updatedPlayer.id,
    playerName: updatedPlayer.name,
    playerGender: updatedPlayer.gender,
  })
}

/** What the removal tells the handler: the host handoff to settle, and the resume token that authorized a seat-owner leave. */
type LeaveContext = {
  handoff: HostHandoff | null
  resumeToken?: string | null
  /** The removal's own error when its seat read-backs were unreadable (the answer was 'unknown'); a later successful read decides. */
  unconfirmedRemovalError?: string
}

/**
 * DELETE is a removal followed by ONE database call that settles the host handoff.
 *
 * `settle_host_leave` (migration 20261204100000) locks the game row and, against the CURRENT row and roster, decides
 * everything that used to be a chain of separate statements: whether the leaver's seat is really gone (a retained
 * finisher keeps it and stays host), a nominee who still exists, a different host, a finished game, the oldest
 * eligible successor (with none, the settlement finishes nothing: the seat is already gone, so a finish now would record a result without its host; the room stays live for the reaper). Nothing about the handoff is written before the removal,
 * so a failed or conflicting leave has nothing to roll back, and there is no interleaving left between "read" and
 * "write" for a start, replay, claim or another leave to land in.
 *
 * Recovery limit, stated plainly: once the seat is deleted the leaver's resume token no longer resolves, so a second
 * DELETE cannot re-run this. The host handoff itself does not depend on this call: the seat delete's own transaction (the BEFORE
 * DELETE trigger on players, under the games row lock) NOMINATES an eligible successor if there is one. The trigger does not finish
 * a room: finishing a room with nobody left is the separate host-alone decision made before the delete. If the last eligible
 * successor leaves after that check, a bare host-seat delete can commit with no nominee, and when settlement cannot run the game
 * stays live and hostless (the idle reaper is the backstop). What this call adds is releasing the leaver's host_user_id linkage and the
 * cleanup and bookkeeping of a host-ended finish. If it cannot be reached after the seat was gone, the response says the
 * outcome is unknown (it does not claim a retry works); the idle reaper and the stale-lobby cron remain the backstop for the
 * linkage and the leftovers.
 */
export async function DELETE(req: NextRequest) {
  const ctx: LeaveContext = { handoff: null }
  const res = await removePlayer(req, ctx)
  if (!ctx.handoff) return res
  const settled = await settleHostLeave(ctx.handoff, res.status < 400)
  if (settled === 'ok') {
    // A removal whose response was lost reports a 500 although its transaction (seat delete plus handoff) can have committed (an
    // Uno, Codewords, ... delete that committed and was never acknowledged); the handoff above then settled as an already-complete
    // one. The leaver's resume token no longer resolves once the seat is gone, so read the seat back instead of inviting a retry
    // nothing can honour. Whatever the game type: the seat's absence is what proves the departure.
    if (res.status >= 500) {
      const seatNow = await seatPresence(ctx.handoff.gameId, ctx.handoff.playerId, ctx.resumeToken)
      // Another device continued the retained seat and rotated its token: a repeat with this request's credential cannot work.
      if (seatNow === 'rekeyed') return rekeyedLeaveResponse(false)
      if (seatNow === 'absent') {
        return departedResponse(ctx.handoff.gameId, ctx.handoff.gameType, false)
      }
      // A removal that reports only an error (Codewords' bare removal error, a per-game engine's such as Ludo's) may have committed
      // although its response was lost: an unreadable seat is uncertain, not a failure the leaver can repeat.
      // A Codewords removal that finished the round while the last successor was leaving keeps the host seat and, if its reply was
      // lost, reports a retryable-sounding error: a repeat is refused up front (400 'This round has ended'), so say so.
      if (seatNow === 'present') {
        // The removal's seat read-backs were unreadable (an answer of 'unknown'), but this later read confirms the seat was kept: the
        // removal's own error is the true answer (the leave can be repeated), not the earlier uncertainty.
        if (ctx.unconfirmedRemovalError)
          return NextResponse.json({ error: ctx.unconfirmedRemovalError }, { status: 500 })
        // Settlement succeeded: the answer carries no `handoff: 'unresolved'` marker (that belongs to the branches where it did not).
        const noRetry = await codewordsNoRetryResponse(
          ctx.handoff.gameId,
          ctx.handoff.gameType,
          CODEWORDS_ENDED_REMOVAL_MESSAGE,
          false
        )
        if (noRetry) return noRetry
      }
      if (seatNow === 'unknown') {
        // (The generic removal already words an unreadable seat itself, with the same meaning: keep its answer.)
        const own = (await res
          .clone()
          .json()
          .catch(() => ({}))) as { error?: unknown }
        if (typeof own.error === 'string' && /^Could not confirm/.test(own.error)) return res
        // A known Two Truths reveal failure (the seat is kept by design and a repeat leave re-runs the reveal) is a definite answer: an
        // unreadable seat afterwards must not replace its retry advice with "repeating may not work".
        if (own.error === TWO_TRUTHS_REVEAL_FAILED_MESSAGE) return res
        return NextResponse.json(
          {
            error:
              'Leaving the game may or may not have completed (your seat could not be checked). Repeating the leave may not work.',
          },
          { status: 500 }
        )
      }
    }
    return res
  }
  if (res.status >= 400) {
    // The removal's own failure is what the caller sees. If it had ALREADY deleted the seat (Codewords deletes the seat,
    // then its team reconcile can fail), the handoff is unresolved too, and the response says so alongside the original
    // error; if the seat is still there, the removal error stands alone and the leave can simply be repeated.
    if (settled !== 'unresolved') return res
    // Whether the seat may be gone is known for the paths that track it. Every other per-game removal only reports an
    // error, and a delete whose response was lost can still have committed, so read the seat back: only a seat that is
    // verifiably still there leaves the error standing alone (the leave can be repeated); a missing or unreadable seat
    // means the old resume token cannot retry and the handoff is unresolved.
    // (Also when the seat MAY have been removed: a fresh read settles it either way, and a seat that is still there means the
    // removal was rejected and the leave can simply be repeated.)
    const seatNow = await seatPresence(ctx.handoff.gameId, ctx.handoff.playerId, ctx.resumeToken)
    if (seatNow === 'rekeyed') return rekeyedLeaveResponse(true)
    if (seatNow === 'present') {
      if (res.status >= 500) {
        // The removal's seat read-backs were unreadable, but this final read confirms the seat (and its credential): the removal's own
        // error is the true answer (the leave can be repeated), not the earlier uncertainty; the unsettled handoff stays marked.
        if (ctx.unconfirmedRemovalError) {
          return NextResponse.json({ error: ctx.unconfirmedRemovalError, handoff: 'unresolved' }, { status: 500 })
        }
        const noRetry = await codewordsNoRetryResponse(ctx.handoff.gameId, ctx.handoff.gameType)
        if (noRetry) return noRetry
      }
      return res
    }
    // The seat is CONFIRMED gone after a removal that only reported a server error (a lost response, or a follow-up step that failed):
    // the departure happened, so the leaver is told so, with the unsettled handoff marked. An error answer would leave the web Leave
    // button holding a credential that no longer resolves and not navigating away. (A 4xx is the removal's own refusal: kept below.)
    const original = (await res
      .clone()
      .json()
      .catch(() => ({}))) as Record<string, unknown>
    // Same rule when the handoff is unresolved too: the reveal failure keeps its retry advice (the handoff is marked alongside it).
    if (seatNow === 'unknown' && original.error === TWO_TRUTHS_REVEAL_FAILED_MESSAGE) {
      return NextResponse.json({ ...original, handoff: 'unresolved' }, { status: res.status })
    }
    if (seatNow === 'absent' && res.status >= 500) {
      console.error(
        `players: leave of ${ctx.handoff.playerId} ended with a server error after the seat was deleted; handoff unresolved`
      )
      return departedResponse(ctx.handoff.gameId, ctx.handoff.gameType, true, original.error)
    }
    // The original status and details stay (`removalError` carries the removal's own message); its retry advice goes:
    // the seat may be gone, so the resume token may no longer authenticate a repeat.
    return NextResponse.json(
      {
        ...original,
        error:
          seatNow === 'absent'
            ? 'You left the game, but removing it ended with an error afterwards, and the host handoff outcome is unknown. Repeating the leave may not work.'
            : 'Leaving the game may or may not have completed (the outcome of removing your seat is unknown) and the outcome of the host handoff is unknown. Repeating the leave may not work.',
        removalError: original.error,
        handoff: 'unresolved',
      },
      { status: res.status }
    )
  }
  // The removal reported success but the handoff did not settle. Whether the seat is still there (a finisher's retained
  // seat, which only a read can tell from a deleted one) decides what can be claimed: a "try again" is only honest while
  // the resume token still resolves. Re-check it now, since a reopened (Play Again) and re-left game may have deleted it.
  const presence = await seatPresence(ctx.handoff.gameId, ctx.handoff.playerId, ctx.resumeToken)
  if (presence === 'rekeyed') return rekeyedLeaveResponse(true)
  if (presence === 'present') {
    // The seat is KNOWN to still exist (a retained leave): the resume token still works, so this one really can be
    // repeated, and nothing is claimed about the handoff beyond that. Except Codewords: a finished round is refused up front
    // (assertPlayerSessionGame, 400 'This round has ended') before the seat is even authenticated, so a repeat can never reach
    // the failed linkage clear. No retry is invited there; the seat stays (the idle reaper is the backstop for the linkage).
    // (Only while the round is verifiably closed: a Play Again may have reopened it, and then the repeat does work.)
    const noRetry = await codewordsNoRetryResponse(
      ctx.handoff.gameId,
      ctx.handoff.gameType,
      CODEWORDS_FINISHED_LEAVE_MESSAGE
    )
    if (noRetry) return noRetry
    return NextResponse.json({ error: 'Could not finish leaving the game — try again' }, { status: 500 })
  }
  if (presence === 'unknown') {
    // The seat could not be read back: neither "you left" nor "try again" can be claimed.
    return NextResponse.json(
      {
        error:
          'Leaving the game may or may not have completed (your seat could not be checked) and the outcome of the host handoff is unknown. Repeating the leave may not work.',
        handoff: 'unresolved',
      },
      { status: 500 }
    )
  }
  // The seat is confirmed gone (the removal succeeded and the read-back found nothing): the departure is a success, and the handoff is
  // marked unresolved (the nomination, if any, committed with the delete; the idle reaper is the backstop for the linkage).
  return departedResponse(ctx.handoff.gameId, ctx.handoff.gameType, true)
}

/**
 * The answer for a departure whose seat is confirmed gone. `unresolved` marks a host handoff that could not be settled. Only Codewords has
 * a team to repair: the board read repairs a team left without a spymaster or operatives (repairBrokenCodewordsRoster), and the
 * host's repair action is the existing host-token kick path (see `teamRepair` in the DELETE response of a host kick).
 */
async function departedResponse(
  gameId: string,
  gameType: string | null | undefined,
  unresolved: boolean,
  removalError?: unknown
) {
  return NextResponse.json({
    success: true,
    left: true,
    ...(removalError ? { removalError } : {}),
    ...(isCodewordsGame(parseGameType(gameType)) ? await teamRepairField(gameId) : {}),
    ...(unresolved ? { handoff: 'unresolved' } : {}),
  })
}

/**
 * What a Codewords departure whose team could not be checked tells the host. A waiting lobby has no board: the board endpoint returns
 * early without one and repairs a roster only for an active game, so a reload cannot help there and the host is asked to review the
 * team assignments instead (`'lobby'`). Any other status keeps the board-reload advice (`'pending'`), the path that can repair it.
 */
function codewordsTeamRepairHint(gameStatus: string | null | undefined): 'pending' | 'lobby' | null {
  if (gameStatus === 'waiting') return 'lobby'
  // A finished round has no board to repair (the board endpoint repairs a roster only while the round is active): no guidance at all.
  if (gameStatus === 'finished') return null
  return 'pending'
}

/**
 * The guidance for a departure that is already confirmed, chosen from the room's CURRENT status: a Play Again can have returned the
 * room to its lobby (no board left to reload) between the request's first read and the departure. A status that cannot be read gets
 * the neutral `'unknown'` wording (the departure is never undone or failed over it); a room that no longer exists gets none.
 */
async function currentTeamRepairHint(gameId: string): Promise<'pending' | 'lobby' | 'unknown' | null> {
  const { data, error } = await getSupabaseAdmin().from('games').select('status').eq('id', gameId).maybeSingle()
  if (error) return 'unknown'
  // A successful read that finds no row: the room was deleted, so there is no team to check or review (no guidance at all).
  if (!data) return null
  return codewordsTeamRepairHint((data as { status?: string }).status)
}

/** The `teamRepair` response field for a confirmed Codewords departure: omitted when the round has finished (nothing to repair). */
async function teamRepairField(gameId: string): Promise<{ teamRepair?: 'pending' | 'lobby' | 'unknown' }> {
  const hint = await currentTeamRepairHint(gameId)
  return hint ? { teamRepair: hint } : {}
}

/** The seat is still there, but under a newer credential (another device continued it): this request's token cannot repeat the leave. */
function rekeyedLeaveResponse(handoffUnresolved: boolean) {
  // The credential conflict is reported on its own; the `handoff: 'unresolved'` marker belongs only to a host leave whose settlement failed.
  return NextResponse.json(
    {
      error:
        'You are still in the game, but this device is no longer signed in to your seat (it was continued on another device), so it cannot leave it. Leave from the device that is now using it.',
      ...(handoffUnresolved ? { handoff: 'unresolved' } : {}),
    },
    { status: 409 }
  )
}

/**
 * The ONE status-first rule for Codewords retry advice: a repeat leave is refused up front (`assertPlayerSessionGame`, 400
 * 'This round has ended') once the round is over, and works again if a Play Again reopened it, so no answer may invite or rule out
 * a repeat on the game type alone. Returns the answer that applies when the round is `ended` (`endedMessage`) or its status could
 * not be read (neutral wording), and `null` when the round is open or the game is not Codewords (the retryable answer stands).
 * `handoff` adds the `handoff: 'unresolved'` marker (a host leave); an ordinary leave has no handoff to report.
 */
async function codewordsNoRetryResponse(
  gameId: string,
  gameType: string | null | undefined,
  endedMessage: string = CODEWORDS_ENDED_REMOVAL_MESSAGE,
  handoff = true,
  endedStatus = 500
): Promise<NextResponse | null> {
  if (!isCodewordsGame(parseGameType(gameType))) return null
  const { data, error } = await getSupabaseAdmin().from('games').select('status').eq('id', gameId).maybeSingle()
  const marker = handoff ? { handoff: 'unresolved' } : {}
  // The game could not be read: neither "the round ended" nor "repeat it" is established.
  if (error || !data) {
    return NextResponse.json(
      {
        error:
          'Leaving the game did not complete and the game could not be read, so it is not known whether repeating the leave will work. Reload to see where it stands.',
        ...marker,
      },
      { status: 500 }
    )
  }
  if (codewordsAllowsPlayerChanges(data.status)) return null
  return NextResponse.json({ error: endedMessage, ...marker }, { status: endedStatus })
}

/** Whether a player's seat still exists (`unknown` when it cannot be read). */
async function seatPresence(
  gameId: string,
  playerId: string,
  // The credential the caller presented. With it, `present` means the seat exists AND that credential still resolves to it;
  // a seat that exists under a different token (another device continued it and rotated the token) is `rekeyed`.
  resumeToken?: string | null
): Promise<'present' | 'absent' | 'unknown' | 'rekeyed'> {
  const { data, error } = await getSupabaseAdmin()
    .from('players')
    .select('id, resume_token')
    .eq('id', playerId)
    .eq('game_id', gameId)
    .maybeSingle()
  if (error) return 'unknown'
  if (!data) return 'absent'
  if (resumeToken && (data as { resume_token?: string | null }).resume_token !== resumeToken) return 'rekeyed'
  return 'present'
}

/** The host linkage and session captured BEFORE the leave writes anything (the seat delete nulls host_player_id). */
type HostHandoff = {
  gameId: string
  gameType: string
  playerId: string
  hostUserId: string | null
  /** The session the leave inspected (used to bind the host-left finish and every linkage clear to it). */
  session: { startedAt: string | null; sessionsPlayed: number | null }
}

type SettleOutcome = {
  status: 'game_missing' | 'seat_retained' | 'finished' | 'nominated' | 'settled'
  game_status?: string
  finished_now?: boolean
  finished_at?: string | null
  result_reason?: string | null
  session_changed?: boolean
  /** Another Play Again generation (not merely a Start in the same one). */
  replayed?: boolean
}

const SETTLE_ATTEMPTS = 3

/**
 * Settle the host handoff once the removal has run. Returns 'ok', 'retained_clear_failed' (the seat is retained and
 * the linkage clear failed: repeatable, the seat still exists) or 'unresolved' (the database call could not be
 * reached after the seat was gone). The RPC is idempotent, so retrying the CALL on a transport error is safe.
 */
async function settleHostLeave(
  h: HostHandoff,
  leaveSucceeded: boolean
): Promise<'ok' | 'retained_clear_failed' | 'unresolved'> {
  const admin = getSupabaseAdmin()
  let outcome: SettleOutcome | null = null
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS && !outcome; attempt++) {
    const { data, error } = await admin.rpc('settle_host_leave', {
      p_game_id: h.gameId,
      p_outgoing_player_id: h.playerId,
      p_outgoing_host_user_id: h.hostUserId,
      p_session_started_at: h.session.startedAt,
      p_sessions_played: h.session.sessionsPlayed,
      // Only Word Rush writes the durable marker (its Play Again refuses to reset while it is owed); every other game's
      // bookkeeping runs inline below, as for any other finish.
      p_track_bookkeeping: isWordRushGame(parseGameType(h.gameType)),
    })
    if (!error && data) outcome = data as SettleOutcome
  }
  if (!outcome) {
    console.error(`players: host handoff for ${h.gameId} is unresolved (settle_host_leave unreachable)`)
    return 'unresolved'
  }

  if (outcome.status === 'seat_retained') {
    // The seat was kept (a finisher's row): they never stopped being the host, so nobody is nominated. Only a
    // SUCCESSFUL retained leave of a game that is finished routes them away, and only while the game still
    // references this seat and this session; a failed removal (the seat still exists) clears nothing.
    if (leaveSucceeded && outcome.game_status === 'finished' && h.hostUserId) {
      let clear = admin
        .from('games')
        .update({ host_user_id: null })
        .eq('id', h.gameId)
        // Still finished: a Play Again that reopened the board meanwhile keeps its host link (a reopened session is live).
        .eq('status', 'finished')
        .eq('host_user_id', h.hostUserId)
        .eq('host_player_id', h.playerId)
      clear =
        h.session.sessionsPlayed === null
          ? clear.is('sessions_played', null)
          : clear.eq('sessions_played', h.session.sessionsPlayed)
      // Bound to the finish the settlement observed under its lock: a reopened board that finished AGAIN keeps its generation and
      // host seat, so a delayed leave of the EARLIER finish must not clear the newer board's host link (account reclaim needs it).
      if (outcome.finished_at !== undefined) {
        clear =
          outcome.finished_at === null ? clear.is('finished_at', null) : clear.eq('finished_at', outcome.finished_at)
      }
      // (No session_started_at filter: a Start in the same generation moves it, and settle_host_leave treats that as the
      // same session, keying its linkage on the generation, host user and host player only.)
      const { error } = await clear
      if (error) {
        console.error('players: clearing host_user_id after a retained host leave failed', error)
        return 'retained_clear_failed'
      }
    }
    return 'ok'
  }

  if (outcome.status === 'finished') {
    // A finish the settlement only OBSERVED (it did not commit it) under another Play Again generation is another session's
    // finish (a replay that ended again): this stale leave has no business running its bookkeeping, closing its rounds or
    // wiping its chat, whatever timestamp it carries. A finish the settlement itself committed (after a same-generation
    // Start), or one of the SAME generation seen again after a lost response, is this leave's own.
    const foreign = !outcome.finished_now && (outcome.replayed ?? outcome.session_changed)
    // The finish THIS call committed owes the bookkeeping every finish owes (room points, round facts, tournament work),
    // exactly as `markGameFinished` would have run it. So does a host-ended finish of this generation that the settlement only
    // OBSERVES: one the guarded removal committed in place of deleting the host seat (it finishes the room and keeps the seat when
    // nobody else is eligible). The seat-delete TRIGGER never finishes a room (it only nominates a successor), so no finish comes
    // from it; settlement never commits one either. This call is the only one left to run the bookkeeping of the observed finish. The bookkeeping is idempotent (see runFinishSideEffects), so a
    // finish whose own request already ran it loses nothing. The session-bound cleanup is idempotent and runs for whoever
    // finished it.
    if (!foreign && (outcome.finished_now || outcome.result_reason === 'host_ended') && outcome.finished_at)
      await runHostLeftBookkeeping(admin, h, outcome.finished_at)
    // The session-bound cleanup belongs to the request that committed the finish (another leave that committed it cleans up after
    // it): this one runs it for a finish it committed and for Two Truths, whose reveal is repeatable. settle_host_leave never commits a
    // finish itself, so a failed earlier attempt of this request does not make an observed finish its own.
    const ownFinish = outcome.finished_now || isTwoTruthsGame(parseGameType(h.gameType))
    const cleanup =
      foreign || !ownFinish
        ? { error: null }
        : await completeHostLeftCleanup(admin, h.gameId, outcome.finished_at ?? null)
    // The seat is gone, so a failed cleanup has no later leave to retry it: surface it for an operator.
    if (cleanup.error) console.error(`players: cleanup after host-left finish failed for ${h.gameId}`, cleanup.error)
  }
  return 'ok'
}

/**
 * The post-finish bookkeeping for a finish committed by the database function, run the way `markGameFinished` runs it
 * for any other finish (Word Rush: under its durable lease, the marker having been written by the finishing statement;
 * every other game: the side effects inline, best-effort). Never throws.
 */
async function runHostLeftBookkeeping(
  admin: ReturnType<typeof getSupabaseAdmin>,
  h: Pick<HostHandoff, 'gameId' | 'gameType'>,
  finishedAt: string
) {
  try {
    const tracked = isWordRushGame(parseGameType(h.gameType))
    // An untracked finish rebuilds its facts from the game's CURRENT rows and writes them under this finish's timestamp: once a
    // Play Again has opened a later session under the same id, those rows are that session's, so the bookkeeping is skipped.
    if (!tracked) {
      // A failed read says nothing about the finish (the guarded finish may well be ours): read again, and if it stays unreadable
      // run nothing against an unverified finish and say so. Only a confirmed different finish is skipped silently.
      let verified = await isFinishedAt(admin, h.gameId, finishedAt)
      for (let retry = 0; retry < 2 && verified === null; retry++)
        verified = await isFinishedAt(admin, h.gameId, finishedAt)
      if (verified === null) {
        console.error(
          `players: bookkeeping after the host-left finish skipped for ${h.gameId}: the finish could not be verified (games read failed)`
        )
        return
      }
      if (!verified) return
    }
    await runPostFinishBookkeeping(admin, h.gameId, finishedAt, tracked)
  } catch (err) {
    console.error(`players: post-finish bookkeeping after the host-left finish failed for ${h.gameId}`, err)
  }
}

/**
 * A host who leaves while nobody else is eligible ends the game BEFORE the removal, so the finished game keeps their
 * seat. `end_game_if_host_alone` reads the roster and finishes under FOR UPDATE on the game row (a join holds KEY SHARE
 * on it through its foreign key, so a joiner either is seen or waits), bound to the session the leave inspected, with
 * `host_ended` (and, for Word Rush, its bookkeeping marker) written by the same UPDATE. Returns 'finished' (including a repeat after a
 * lost response), 'continue' (remove the seat and settle the handoff against the current row) or 'error'.
 *
 * The finish's bookkeeping and session-bound cleanup run HERE, once, in the request that finished the game (as `adminEndGame` does on
 * dev). Nothing re-runs them on a later leave of the retained host seat: a delayed re-run could not tell its finish from a replay that
 * opened under the same game id. The finish's rounds are closed by the finishing database statement itself (same transaction), so a failed round update here cannot leave a finished game with an active round; a failed per-feature session wipe is logged for an operator and not retried (accepted limit, as on dev). The exception is Two Truths, whose cleanup is its reveal: the finish is answered with a repeatable error and the repeat leave of the kept host seat re-runs the idempotent, finish-bound cleanup (dev left the game unfinished on a failed reveal). A Two Truths finish committed by the seat removal or the settlement after the seat is gone has no host seat left to repeat from (accepted limit).
 */
async function endGameIfHostAlone(
  h: HostHandoff
): Promise<'finished' | 'closed' | 'continue' | 'stale' | 'reveal_failed' | 'error'> {
  const admin = getSupabaseAdmin()
  // An RPC error can follow a commit, so a later attempt of this request can observe a finish whose cleanup nobody has run.
  let rpcFailed = false
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
    const { data, error } = await admin.rpc('end_game_if_host_alone', {
      p_game_id: h.gameId,
      p_outgoing_player_id: h.playerId,
      p_session_started_at: h.session.startedAt,
      p_sessions_played: h.session.sessionsPlayed,
      p_track_bookkeeping: isWordRushGame(parseGameType(h.gameType)),
    })
    if (error || !data) {
      rpcFailed = true
      continue
    }
    const { status, finished_now, finished_at, generation_matches } = data as {
      status?: string
      finished_now?: boolean
      finished_at?: string
      generation_matches?: boolean
    }
    // A finish OBSERVED under the lock that belongs to ANOTHER Play Again generation (the replay opened and finished while
    // this leave was in flight) is not this leave's: the leave is stale (the same answer the guarded removal gives), so nothing
    // of that session is cleaned up, settled or unsubscribed by a leave that inspected an older one.
    const foreign = generation_matches === false
    const d = data as { game_status?: string; finished_at?: string }
    if (foreign && (status === 'finished' || d.game_status === 'finished')) return 'stale'
    if (status === 'finished') {
      // This call's own finish owes its bookkeeping (a finish seen again after a lost response ran it already) and the cleanup.
      if (finished_now && finished_at) await runHostLeftBookkeeping(admin, h, finished_at)
      // Outside Two Truths the cleanup (a wipe) belongs to the request that committed the finish: a finish this request only
      // OBSERVED (another leave committed it and cleans up after it) is not cleaned up twice, unless an earlier error of this
      // request may be hiding a commit of its own. Two Truths keeps its repeatable reveal.
      if (finished_at && (finished_now || rpcFailed || isTwoTruthsGame(parseGameType(h.gameType)))) {
        const cleanupFailed = await cleanupHostEndedFinish(h, finished_at)
        // Two Truths' cleanup is its reveal (the hidden lie and the guesses), which nothing else re-runs once the game is finished.
        // The host keeps their seat, so the answer is a repeatable failure: the repeat finds the finish and re-runs the idempotent
        // cleanup (the finished-game branch in removePlayer).
        if (cleanupFailed && isTwoTruthsGame(parseGameType(h.gameType))) return 'reveal_failed'
      }
      return 'finished'
    }
    // Finished for another reason (read under the lock): the host's seat belongs to a result and must not be removed.
    return d.game_status === 'finished' ? 'closed' : 'continue'
  }
  return 'error'
}

/**
 * The seat removal found the leaving host alone and FINISHED the game instead of deleting the seat (one locked check in
 * remove_player_if_game_open): this owes the finish what any host-left finish owes (its bookkeeping and the session-bound
 * cleanup), bound to the finish the database just wrote. Never throws; a failed cleanup is logged and not retried.
 */
async function completeHostEndedByRemoval(h: HostHandoff, finishedAt: string): Promise<{ revealFailed: boolean }> {
  await runHostLeftBookkeeping(getSupabaseAdmin(), h, finishedAt)
  const cleanupFailed = await cleanupHostEndedFinish(h, finishedAt)
  // Only Two Truths' reveal has a repeat (the kept host seat re-runs it): the rounds were closed by the finish itself, and a failed session wipe is logged and not retried.
  return { revealFailed: cleanupFailed && isTwoTruthsGame(parseGameType(h.gameType)) }
}

/** The session-bound leftovers of the host-left finish this request committed (idempotent). Returns whether it failed; only Two Truths' reveal is retried (by a repeat leave of the kept host seat). */
async function cleanupHostEndedFinish(h: HostHandoff, finishedAt: string): Promise<boolean> {
  const cleanup = await completeHostLeftCleanup(getSupabaseAdmin(), h.gameId, finishedAt)
  if (cleanup.error) console.error(`players: cleanup after host-left finish failed for ${h.gameId}`, cleanup.error)
  return !!cleanup.error
}

/**
 * Undoes the seat a late join just created when its follow-up step (a role / team assignment) failed. The delete goes through the guarded
 * database function, which takes the games row BEFORE the seat (the order the host-leave functions use): a bare `DELETE` holds the seat and
 * then asks for the games row (the activity trigger), which can cross with a host leave that holds the games row and is locking this seat as
 * the oldest eligible successor (PostgreSQL then aborts one of them). A failure is logged, never silent: the join already answers an error.
 * Returns true when the seat was KEPT (the game has finished meanwhile, or the host made this seat the host's) AND still exists.
 */
async function rollbackLateJoinSeat(gameId: string, playerId: string): Promise<boolean> {
  const removal = await removePlayerIfGameOpen(getSupabaseAdmin(), gameId, playerId)
  if (removal.error)
    console.error(`players: could not remove the seat of a failed late join in ${gameId}`, removal.error)
  // The room finished while the join was assigning: the guarded delete never removes a seat of a finished game, so the seat STAYS (it
  // belongs to the result and Play Again keeps it). The caller then answers the join with that seat, never an error that would hide
  // the credentials of a seat that exists (a retry under the same name would fail the duplicate-name check).
  if (removal.error || !(removal.gameFinished || removal.hostChanged)) return false
  // A refusal is not proof the seat exists: a host may have kicked it between the failed assignment and this call (the database then
  // answers game_finished for a seat that is already gone). Read it before the caller answers with its credentials; a seat that is gone
  // (or a read that fails) is not reported as retained, so the join answers its error and never a token that no longer resolves.
  const { data: seat, error: seatError } = await getSupabaseAdmin()
    .from('players')
    .select('id')
    .eq('id', playerId)
    .eq('game_id', gameId)
    .maybeSingle()
  if (seatError) console.error(`players: could not confirm the retained seat of a late join in ${gameId}`, seatError)
  return !seatError && !!seat
}

/** Word Rush's seat delete, as on dev: no database guard (see the Word Rush note in removePlayer). */
async function removeSeatUnguarded(
  gameId: string,
  player: { id: string; name: string },
  joiners: boolean
): Promise<Awaited<ReturnType<typeof removePlayerIfGameOpen>>> {
  const admin = getSupabaseAdmin()
  if (joiners) {
    const { error } = await deleteJoinerPair(admin, gameId, player)
    return { error: error ? internalErrorMessage('players', { message: error }) : null, gameFinished: false }
  }
  const { error } = await admin.from('players').delete().eq('id', player.id)
  return { error: error ? internalErrorMessage('players', error) : null, gameFinished: false }
}

const CODEWORDS_FINISHED_LEAVE_MESSAGE =
  'The round has ended and your seat was kept, but releasing your host link did not complete. Repeating the leave will not work; reload to see the result.'
const TWO_TRUTHS_REVEAL_FAILED_MESSAGE =
  'The game ended and your seat was kept, but revealing the final round did not complete — try again'
const CODEWORDS_ENDED_REMOVAL_MESSAGE =
  'The round has ended and your seat was kept. Repeating the leave will not work; reload to see the result.'
const STALE_LEAVE_MESSAGE = 'The game was reset while you were leaving — try again'
// The seat became the host's (a claim or a transfer committed) after this leave read the game: nothing was removed, and the repeat leaves as the host.
const HOST_CHANGED_LEAVE_MESSAGE = 'You became the host while you were leaving, so nothing was changed — try again'
// A removal made with the HOST TOKEN carries no host-leave handoff (that is built only for a leave from the host's own seat), so the
// database refuses it when the locked game row says the target IS the host's seat (a plain delete would leave the room without a host
// or nominee). That is a definite, repeatable refusal, not a stale session: the host leaves from their own seat, which hands the room over.
const HOST_SEAT_VIA_TOKEN_MESSAGE =
  "The host's own seat can't be removed this way — leave the game from your own seat so another player can take over, or transfer hosting first"

const KICK_REFUSED_BY_FINISH_MESSAGE =
  'The game finished before the player could be removed, so the player was not removed. The result keeps their seat.'

/** A leave of a finished game keeps the seat (the result stays intact); the leaver just stops being pushed to. */
async function retainedLeaveResponse(gameId: string, playerId: string) {
  await Promise.all([
    getSupabaseAdmin().from('push_subscriptions').delete().eq('game_id', gameId).eq('player_id', playerId),
    getSupabaseAdmin().from('mobile_push_tokens').delete().eq('game_id', gameId).eq('player_id', playerId),
  ]).catch(() => {})
  return NextResponse.json({ success: true, retained: true })
}

/**
 * A leave whose seat was kept because the game finished while the removal ran. Nothing is unsubscribed: the finish observed there can
 * already be an earlier generation (a Play Again may have reopened the game since), and a delete by game and player alone would
 * remove the replayed seat's registrations. (Binding that cleanup to the finish is Play Again leave-race work, a later slice.)
 */
function retainedAfterRemovalResponse(hostKick: boolean) {
  // A HOST removing another player is not a leave: answering success would make the host UI drop the player from its local state while
  // the database kept the seat. Say plainly that nothing was removed. A player's own leave keeps the success answer (they are done).
  if (hostKick) return NextResponse.json({ error: KICK_REFUSED_BY_FINISH_MESSAGE }, { status: 409 })
  return NextResponse.json({ success: true, retained: true })
}

async function removePlayer(req: NextRequest, ctx: LeaveContext) {
  const { data: body, error: bodyError } = await parseJsonBody(req, deletePlayerSchema)
  if (bodyError) return bodyError

  const { gameCode, playerId, hostToken, resumeToken } = body

  let game: { participant_mode: string } | null
  let id: string

  if (hostToken) {
    const code = gameCode.toUpperCase()
    const { data: hostGame } = await getSupabaseAdmin().from('games').select('*').eq('id', code).maybeSingle()
    if (!hostGame) return NextResponse.json({ error: 'Game not found' }, { status: 404 })
    if (hostGame.host_token !== hostToken) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 })

    if (isAnonymousMessagesGame(parseGameType(hostGame.game_type))) {
      if (hostGame.status !== 'waiting' && hostGame.status !== 'active') {
        return NextResponse.json({ error: 'Players can only be removed before the session ends' }, { status: 400 })
      }
      game = hostGame
      id = code
    } else if (isCodewordsGame(parseGameType(hostGame.game_type))) {
      if (!codewordsAllowsPlayerChanges(hostGame.status)) {
        return NextResponse.json(
          { error: 'Players can only be removed while the lobby or game is open' },
          { status: 400 }
        )
      }
      game = hostGame
      id = code
    } else if (isTwoTruthsGame(parseGameType(hostGame.game_type))) {
      if (hostGame.status === 'finished') {
        return NextResponse.json(
          { error: 'Players can only be removed while the lobby or game is active' },
          { status: 400 }
        )
      }
      game = hostGame
      id = code
    } else {
      // A finished game is let through for the forfeit-cleanup engines only: a host removal that
      // finished the game and then failed to delete the seat must be repeatable, so the finished-game
      // guard below can run `completePendingFinishedLeave` (retained vs pending cleanup). Every other
      // game type keeps the 400 for a finished game.
      const removeStatusError = 'Players can only be removed while the lobby or game is open'
      const hostGameType = parseGameType(hostGame.game_type)
      const forfeitCleanup =
        isRummyGame(hostGameType) ||
        isWhotGame(hostGameType) ||
        isChessGame(hostGameType) ||
        isCheckersGame(hostGameType) ||
        isDraughts10Game(hostGameType)
      const auth = await assertHostWith(getSupabaseAdmin(), gameCode, hostToken, {
        allowedStatuses: forfeitCleanup ? ['waiting', 'active', 'finished'] : ['waiting', 'active'],
        statusError: removeStatusError,
      })
      if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })
      game = auth.game
      id = auth.id
    }
  } else {
    const session = await assertPlayerSessionGame(gameCode)
    if (session.error) return NextResponse.json({ error: session.error }, { status: session.status })
    // Non-host callers may only remove themselves — prove ownership via resume_token.
    const owner = await assertPlayer(getSupabaseAdmin(), gameCode, resumeToken)
    if (owner.error) return NextResponse.json({ error: owner.error }, { status: owner.status })
    if (owner.player.id !== playerId) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 })
    ctx.resumeToken = (owner.player as { resume_token?: string | null }).resume_token ?? null
    game = session.game
    id = session.id
  }

  const { data: player } = await supabase
    .from('players')
    .select('id, name')
    .eq('id', playerId)
    .eq('game_id', id)
    .maybeSingle()

  if (!player) {
    // A host repeating a removal whose reconciliation gave up ("try again") finds the player already
    // deleted and can no longer name the team they left: reconcile every team so the repair finishes.
    if (hostToken && isCodewordsGame(parseGameType((game as { game_type?: string } | null)?.game_type))) {
      const repair = await reconcileCodewordsAllTeams(getSupabaseAdmin(), id)
      if (repair.error) return NextResponse.json({ error: repair.error }, { status: 500 })
      if (repair.outcome.ended || repair.outcome.promotedPlayerId) {
        return NextResponse.json({ success: true, ...repair.outcome })
      }
    }
    return NextResponse.json({ error: 'Player not found' }, { status: 404 })
  }

  /**
   * Host self-leave on a live game.
   *
   * Only fires when a non-host caller (no hostToken presented) is leaving their own seat,
   * AND that seat happens to be the current host_player_id. Everyone else's leave falls
   * straight through to the per-game-type removal.
   *
   *   * Pending nomination already set (and still eligible) → the nominee's HostNominationBanner is
   *     live and their /claim-host path still works; just null out host_user_id so the outgoing
   *     host's cross-device Continue stops routing them back to /host/[code].
   *
   *   * No pending nomination and at least one non-bot, non-spectator player remains →
   *     auto-nominate the oldest of them (joined_at ASC). Their banner fires and the
   *     same claim path an explicit transfer uses hands off host_token cleanly. Avoids
   *     the orphaned-host state where nobody can advance turns.
   *
   *   * No eligible successor → end the game (`end_game_if_host_alone`, result_reason='host_ended',
   *     decided under the games row lock; a nominee counts only while it is eligible itself).
   *     The finished-game branch below then retains the leaving player's row for leaderboard
   *     integrity. Whoever follows is chosen after the seat is gone, by `settle_host_leave`.
   */
  if (!hostToken) {
    const { data: gameRow, error: gameRowError } = await getSupabaseAdmin()
      .from('games')
      .select(
        'status, game_type, host_player_id, host_user_id, pending_host_player_id, session_started_at, sessions_played, finished_at, result_reason'
      )
      .eq('id', id)
      .maybeSingle()
    // Whether this seat is the host's cannot be told without this read, and every removal path below would delete it
    // blind (with nobody left to nominate): fail before deleting anything.
    if (gameRowError) {
      console.error('players: host state read failed before a leave', gameRowError)
      return NextResponse.json({ error: 'Could not read the game — try again' }, { status: 503 })
    }
    // This read is newer than the one that authorised the leave: a finish that landed in between must be seen.
    if (gameRow?.status) (game as { status?: string }).status = gameRow.status
    if (gameRow && gameRow.host_player_id === playerId) {
      const leavingHost: HostHandoff = {
        gameId: id,
        gameType: gameRow.game_type,
        playerId,
        hostUserId: gameRow.host_user_id ?? null,
        session: { startedAt: gameRow.session_started_at ?? null, sessionsPlayed: gameRow.sessions_played ?? null },
      }
      // Also with a pending nominee: the database counts a nominee only while it is eligible (a spectator is no successor).
      if (gameRow.status === 'waiting' || gameRow.status === 'active') {
        const ended = await endGameIfHostAlone(leavingHost)
        // Nothing is removed yet: a failed end must not fall through and delete the host from a live game.
        if (ended === 'error') {
          // (A Codewords finish that did commit would refuse the repeat with a 400, so no retry is invited there.)
          return NextResponse.json(
            {
              error: isCodewordsGame(parseGameType(gameRow.game_type))
                ? 'Could not confirm the game ended — reload to see whether it did'
                : 'Could not end the game — try again',
            },
            { status: 500 }
          )
        }
        if (ended === 'stale') return NextResponse.json({ error: STALE_LEAVE_MESSAGE }, { status: 409 })
        if (ended === 'reveal_failed') {
          return NextResponse.json({ error: TWO_TRUTHS_REVEAL_FAILED_MESSAGE }, { status: 500 })
        }
        if (ended === 'finished' || ended === 'closed') (game as { status?: string }).status = 'finished'
      }
      // Whoever follows is chosen only after the seat is verifiably gone, in one database call (see DELETE).
      ctx.handoff = leavingHost
      // A repeat leave of a Two Truths host whose host-left finish committed but whose reveal failed: the seat is kept and the
      // cleanup is idempotent and bound to the finish this row names (a Play Again reopens the status, so it is then a no-op),
      // so re-run it rather than answer "retained" over a result with no lie. Unlike the other cleanups, this one has a repeat.
      if (
        gameRow.status === 'finished' &&
        gameRow.result_reason === 'host_ended' &&
        isTwoTruthsGame(parseGameType(gameRow.game_type)) &&
        (await cleanupHostEndedFinish(leavingHost, gameRow.finished_at ?? ''))
      ) {
        return NextResponse.json({ error: TWO_TRUTHS_REVEAL_FAILED_MESSAGE }, { status: 500 })
      }
    }
  }

  /**
   * A finished game is a RESULT, and a result does not change because someone closed the tab.
   *
   * Leaving hard-DELETEs the players row, and the per-game score tables cascade off it
   * (`trivia_answers.player_id references players(id) on delete cascade`, and the same shape
   * everywhere else). Every finished screen ranks the rows that are still there and highlights
   * the top one — so when the players above you left the results screen, their scores were
   * ERASED and you were promoted into first. Reported as "I was 5th, the top four left, and the
   * finished screen made me the winner".
   *
   * It was never only cosmetic. `GameFinishPanel` derives `winnerPlayerId` the same way and
   * `PostWinToCommunity` fires on it, so a phantom win was posted to the community leaderboard;
   * the award pass takes its winners from the same place.
   *
   * So: once a game is over, removal is a no-op. There is nothing left to leave — the client
   * clears its local session and navigates away either way, which is why this answers 200
   * rather than an error. Mid-game departures still delete, and that stays correct: a player
   * who walks out before the end forfeits rather than placing.
   *
   * Placed BEFORE the per-game branches deliberately: each of those runs its own removal and
   * returns early, so a guard any lower would miss most of the games.
   */
  if ((game as { status?: string }).status === 'finished') {
    /**
     * Exception: a forfeiting leave (Rummy, Whot, Chess, Checkers, Draughts10) commits the finished
     * session before it deletes the leaver's seat; if that cleanup failed, the leaver is gone from
     * the session but still holds a seat. A repeat leave must finish the cleanup rather than be
     * answered "retained". Finishers and spectators leave no such trace and fall through below.
     */
    const pending = await completePendingFinishedLeave(
      getSupabaseAdmin(),
      (game as { game_type?: string }).game_type,
      id,
      playerId,
      player.name
    )
    if (pending) {
      if (pending.error) return NextResponse.json({ error: pending.error }, { status: pending.status })
      // The seat is deleted: DELETE settles the departed host's linkage (settle_host_leave sees the finished game).
      return NextResponse.json({ success: true })
    }
    /**
     * Keep the row, but honour the leave in the one way that still has meaning: stop pushing
     * to them about this game.
     *
     * Both push tables key on `players(id) ON DELETE CASCADE`, so before this guard existed a
     * leave unsubscribed the device as a side effect of the delete. Retaining the row retains
     * those rows too — which would have left someone who deliberately left a finished game
     * still receiving "Play again? 🔁" when the host reopened the lobby. Unsubscribing here
     * costs the standings nothing: the score tables hang off the player row, not these.
     *
     * Best-effort: a failure to unsubscribe must not turn a successful leave into an error.
     */
    return retainedLeaveResponse(id, playerId)
  }

  const gameType = parseGameType((game as { game_type?: string }).game_type)

  if (isCodewordsGame(gameType)) {
    // Capture the team before deletion — the role row is FK-cascaded away with the player.
    const { data: roleRow, error: roleReadError } = await getSupabaseAdmin()
      .from('codewords_player_roles')
      .select('team')
      .eq('game_id', id)
      .eq('player_id', playerId)
      .maybeSingle()
    const removedTeam = (roleRow?.team as 'red' | 'blue' | undefined) ?? null
    // A failed role read is not "no role": the departing player's team is unknown, so the reconcile below cannot know what to repair.
    const teamUnreadable = !!roleReadError

    const { error, gameFinished, hostEnded, sessionChanged, hostChanged, handoffSettled, gameMissing } =
      await removeCodewordsPlayer(
        getSupabaseAdmin(),
        id,
        playerId,
        ctx.handoff ? { session: ctx.handoff.session, trackBookkeeping: false } : undefined
      )
    // The game moved to another generation (or the host changed) after this leave captured it: nothing was removed.
    if (sessionChanged || hostChanged) {
      ctx.handoff = null
      if (hostToken) return NextResponse.json({ error: HOST_SEAT_VIA_TOKEN_MESSAGE }, { status: 400 })
      return NextResponse.json(
        { error: hostChanged ? HOST_CHANGED_LEAVE_MESSAGE : STALE_LEAVE_MESSAGE },
        { status: 409 }
      )
    }
    // The handoff committed in the transaction that deleted the seat: settling it again would only add a way to fail.
    if (handoffSettled) ctx.handoff = null
    if (hostEnded && ctx.handoff) await completeHostEndedByRemoval(ctx.handoff, hostEnded.finishedAt)
    // The game finished after this request read it: the seat belongs to a result and was NOT deleted (a definite answer).
    if (!error && gameFinished) return retainedAfterRemovalResponse(!!hostToken)
    if (error) {
      // An ORDINARY leave (no host handoff: the DELETE wrapper below reads the seat back itself for a host leave): a guarded delete that
      // COMMITTED but whose reply was lost reports an error, and the leaver's resume token no longer resolves, so a retry cannot work.
      // Read the seat back like the generic removal does. Gone: a confirmed departure with the team repair pending (the board read
      // repairs it); still there: the removal error stands and the leave can be repeated; unreadable: neither can be claimed.
      if (!ctx.handoff) {
        const seatNow = await seatPresence(id, playerId, ctx.resumeToken)
        if (seatNow === 'rekeyed') return rekeyedLeaveResponse(false)
        if (seatNow === 'absent') {
          return NextResponse.json({
            success: true,
            left: true,
            ...(await teamRepairField(id)),
          })
        }
        if (seatNow === 'unknown') {
          return NextResponse.json(
            {
              error:
                // (a host KICK checked the TARGET's seat, not the host's own)
                hostToken
                  ? 'The server could not confirm whether that player was removed. Reload the roster to see who is still in the game.'
                  : 'Leaving the game may or may not have completed (your seat could not be checked). Repeating the leave may not work.',
            },
            { status: 500 }
          )
        }
        // The seat is still there. A guarded removal refused because the round finished keeps it, and the repeat is then refused up
        // front: the answer depends on the round's current status (an open round keeps the removal error).
        // A host KICK whose refusal reply was lost reports the target's disposition, the same 409 an acknowledged refusal gives (it is not
        // the host's own seat that was kept), never the self-leave wording.
        const noRetry = await codewordsNoRetryResponse(
          id,
          (game as { game_type?: string }).game_type,
          hostToken ? KICK_REFUSED_BY_FINISH_MESSAGE : CODEWORDS_ENDED_REMOVAL_MESSAGE,
          false,
          hostToken ? 409 : 500
        )
        if (noRetry) return noRetry
      }
      return NextResponse.json({ error }, { status: 500 })
    }

    // The room was deleted after this leave read the seat: the seat went with it. There is no team to reconcile (a failed read of a room that no
    // longer exists must not report a pending team repair); the departure is simply acknowledged.
    if (gameMissing) return NextResponse.json({ success: true })

    // The seat is confirmed gone but its team could not be read beforehand, so nothing reconciled it: the removal stands (never undone
    // or failed over this) and the answer carries the same repair guidance as a failed reconcile (the board read repairs the team).
    if (teamUnreadable) {
      console.error(`players: the departing player's team could not be read for ${id}`, roleReadError)
      return NextResponse.json({ success: true, left: true, ...(await teamRepairField(id)) })
    }

    // Keep the round playable (or end it) when the departure breaks a team's roster.
    const { error: reconcileError, outcome } = await reconcileCodewordsTeamAfterRemoval(
      getSupabaseAdmin(),
      id,
      removedTeam
    )
    if (reconcileError) {
      // The seat's deletion is confirmed here (no removal error, no retained seat), whether or not a host handoff was part of it: the
      // leaver is gone and their resume token no longer resolves, so a 500 that invites a retry would be a lie that nothing can
      // honour. Say they left and that only the team repair is pending; the board read repairs a team left without a spymaster or
      // operatives (repairBrokenCodewordsRoster), so it completes without the leaver. A handoff that was not part of the removal is
      // still settled by DELETE after this response. Logged for the operator.
      console.error(`players: team reconcile after a confirmed Codewords leave failed for ${id}`, reconcileError)
      return NextResponse.json({
        success: true,
        left: true,
        ...(await teamRepairField(id)),
      })
    }

    return NextResponse.json({ success: true, ...outcome })
  }

  if (isMonopolyGame(gameType)) {
    const { error } = await removeMonopolyPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isScrabbleGame(gameType)) {
    const { error } = await removeScrabblePlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isWhotGame(gameType)) {
    const { error } = await removeWhotPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isGoFishGame(gameType)) {
    const { error } = await removeGoFishPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isCrazyEightsGame(gameType)) {
    const { error } = await removeCrazyEightsPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isRummyGame(gameType)) {
    const { error, conflict } = await removeRummyPlayer(getSupabaseAdmin(), id, playerId, player.name)
    // A lost race / deadlock after retries is retryable: repeating the leave completes it.
    if (error) return NextResponse.json({ error }, { status: conflict ? 409 : 500 })
    return NextResponse.json({ success: true })
  }

  if (isUnoGame(gameType)) {
    const { error } = await removeUnoPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isLudoGame(gameType)) {
    const { error } = await removeLudoPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isMahjongGame(gameType)) {
    const { error } = await removeMahjongPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isSnakeAndLadderGame(gameType)) {
    // Snake & Ladder tables are RLS-locked to anon writes — remove via service role.
    // (Caller authority — host, or the player removing themselves — is enforced above.)
    const { error } = await removeSnakeAndLadderPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isYahtzeeGame(gameType)) {
    const { error } = await removeYahtzeePlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isChessGame(gameType)) {
    const { error } = await removeChessPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isCheckersGame(gameType)) {
    const { error } = await removeCheckersPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isDraughts10Game(gameType)) {
    const { error } = await removeDraughts10Player(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isAyoGame(gameType)) {
    const { error } = await removeAyoPlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isTicTacToeGame(gameType)) {
    // Tic-Tac-Toe tables are RLS-locked to anon writes — remove via service role.
    // (Caller authority — host, or the player removing themselves — is enforced above.)
    const { error } = await removeTicTacToePlayer(getSupabaseAdmin(), id, playerId, player.name)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  // Word Rush keeps its own leave exactly as on dev (its durable leave is a later slice, H3a): the roster / letter-setter sync runs BEFORE
  // the seat delete, so a pending round scoring is resumed while the leaver's answers still exist, then a plain (unguarded) delete, and
  // the roster is restored when the seat is KNOWN to remain (a seat that stays unreadable after every read-back is NOT restored and the answer says
  // the outcome is unconfirmed; no late compensation: it would have to be bound to the exact turn state and could still strand a round).
  // ACCEPTED LIMIT (H3a, durable Word Rush leave), stated plainly: roster sync committed, seat delete rejected, every read-back of the seat
  // unreadable, and the DELETE wrapper's later read then finds the seat present (host leave only; it settles the handoff), so the seat stays
  // seated but absent from the roster. A repeat leave does not heal it (the sync has nothing to roll back for an absent player) until its
  // delete commits. Restoring there would be a second, late, conditional write that must match the session AND the turn the sync saw; that
  // machinery is what H3a replaces with one transaction, and it is not reintroduced here (a mis-bound restore could strand a round, which
  // is worse than this triple-fault window). Accepted limits, all as on dev: the seat delete has no finished-game or
  // generation guard, so a stale leave can still rewrite a replayed session's roster and a finish that lands in between can lose the seat.
  let wordRushRollback: { roster: string[]; prompt_setter_player_id: string | null } | undefined
  if (isWordRushGame(gameType)) {
    const sync = await syncWordRushAfterPlayerRemoved(getSupabaseAdmin(), id, playerId)
    if (sync.error) return NextResponse.json({ error: sync.error }, { status: sync.internal ? 500 : 400 })
    wordRushRollback = sync.rollback
  }
  // Joiners mode removes the participant row together with the seat, in the same database transaction. The host leaving:
  // if nobody else is eligible the database finishes the game and keeps the seat, in the same locked check that would
  // delete it.
  const removal = isWordRushGame(gameType)
    ? await removeSeatUnguarded(id, player, game!.participant_mode === 'joiners')
    : await removePlayerIfGameOpen(
        getSupabaseAdmin(),
        id,
        playerId,
        game!.participant_mode === 'joiners' ? player.name : undefined,
        ctx.handoff ? { session: ctx.handoff.session, trackBookkeeping: false } : undefined
      )
  // The game moved to another generation (a Play Again) after this leave captured it: nothing was changed.
  if (removal.sessionChanged || removal.hostChanged) {
    ctx.handoff = null
    if (hostToken) return NextResponse.json({ error: HOST_SEAT_VIA_TOKEN_MESSAGE }, { status: 400 })
    return NextResponse.json(
      { error: removal.hostChanged ? HOST_CHANGED_LEAVE_MESSAGE : STALE_LEAVE_MESSAGE },
      { status: 409 }
    )
  }
  // The seat was renamed while it was being removed: a definite refusal, decided before any write, so no read-back is needed
  // (and one that fails must not turn it into an unknown outcome). A new request reads the new name.
  if (removal.seatRenamed) {
    ctx.handoff = null
    return NextResponse.json({ error: removal.error }, { status: 409 })
  }
  // Likewise refused before any write (the participant is ambiguous): nothing was removed, so there is no handoff to settle. Leaving
  // the context set would let a failed settlement replace this answer with "may or may not have completed" and hide how to resolve it.
  // (The read-back below stays for the Word Rush roster rollback.)
  if (removal.participantAmbiguous) ctx.handoff = null
  // The handoff committed in the transaction that deleted the seat (and answered with its result): not settled a second time.
  if (removal.handoffSettled) ctx.handoff = null
  if (removal.hostEnded && ctx.handoff) {
    const { revealFailed } = await completeHostEndedByRemoval(ctx.handoff, removal.hostEnded.finishedAt)
    // The last successor left after the host-alone check, so the guarded removal finished the game and kept the host seat. If the
    // Two Truths reveal then failed, the leave button would drop the credential on a success answer and nothing would retry the
    // reveal: answer the repeatable failure (a repeat leave of the kept seat re-runs the idempotent reveal).
    if (revealFailed) return NextResponse.json({ error: TWO_TRUTHS_REVEAL_FAILED_MESSAGE }, { status: 500 })
  }
  // A finish another leave committed (same generation) that this leave only observed under the lock: its bookkeeping is not ours, but a
  // Two Truths reveal that failed for the committing request is retried here, bound to the finish the database named.
  if (removal.observedFinish && ctx.handoff && isTwoTruthsGame(gameType)) {
    if (await cleanupHostEndedFinish(ctx.handoff, removal.observedFinish.finishedAt)) {
      return NextResponse.json({ error: TWO_TRUTHS_REVEAL_FAILED_MESSAGE }, { status: 500 })
    }
  }
  let seat: 'deleted' | 'retained' | 'unknown' = 'deleted'
  let seatRekeyed = false
  if (removal.error) {
    // After a delete that reported an error, only a read-back tells "rejected" from "committed, response lost".
    // (an unreadable answer is read again a few times: a Word Rush roster change is undone only for a seat KNOWN to remain)
    let presence = await seatPresence(id, playerId, ctx.resumeToken)
    for (let retry = 0; retry < 2 && presence === 'unknown'; retry++) {
      presence = await seatPresence(id, playerId, ctx.resumeToken)
    }
    seat = presence === 'present' || presence === 'rekeyed' ? 'retained' : presence === 'absent' ? 'deleted' : 'unknown'
    seatRekeyed = presence === 'rekeyed'
  } else if (removal.gameFinished) {
    seat = 'retained'
  }
  if (seat !== 'deleted') {
    if (wordRushRollback && seat === 'retained') {
      await revertWordRushRosterAfterFailedPlayerDelete(getSupabaseAdmin(), id, wordRushRollback)
    }
    // Refused before any write because the participant is ambiguous: a conflict the host resolves, not a server error.
    if (removal.participantAmbiguous) {
      return NextResponse.json({ error: removal.error }, { status: 409 })
    }
    // Whether the seat still exists could not be confirmed (after an error, or after a refusal): neither retained nor gone,
    // so neither the removal error (which advises a retry) nor a retained answer is true.
    if (seat === 'unknown') {
      if (removal.error) ctx.unconfirmedRemovalError = removal.error
      return NextResponse.json({ error: 'Could not confirm that you left the game' }, { status: 500 })
    }
    // Another device continued the retained seat: the removal error's retry advice cannot work with this request's credential.
    if (seatRekeyed) return rekeyedLeaveResponse(false)
    if (removal.error) {
      // A host KICK whose refusal reply was lost: the target is confirmed retained, and a finished room cannot accept the retry (it
      // stops at the host status check). Report the target's disposition, the same 409 an acknowledged refusal gives. An open room
      // (or a status read that fails: a finish is never claimed unproven) keeps the removal error and its retry advice.
      if (hostToken) {
        const { data: now, error: nowError } = await getSupabaseAdmin()
          .from('games')
          .select('status')
          .eq('id', id)
          .maybeSingle()
        const roomFinished = !nowError && now?.status === 'finished'
        if (roomFinished) {
          return NextResponse.json({ error: KICK_REFUSED_BY_FINISH_MESSAGE }, { status: 409 })
        }
      }
      return NextResponse.json({ error: removal.error }, { status: 500 })
    }
    return retainedAfterRemovalResponse(!!hostToken)
  }

  // The room was deleted after this leave read the seat (nothing was deleted by the call): no follow-up has a game to act on.
  if (removal.gameMissing) return NextResponse.json({ success: true })

  if (isSudokuGame(gameType)) {
    // The leaver may have been the last player still solving — with them gone,
    // everyone remaining may already be done, and no further submission would
    // ever re-trigger the completion check. Best-effort: never block the leave.
    await finishSudokuIfAllPlayersDone(getSupabaseAdmin(), id)
  }

  if (isDescribeItGame(gameType)) {
    // A team may have dropped below the minimum to field a turn — skip it, or
    // end the match if only one team can still play. Best-effort: never block —
    // the player row is already deleted, so a throw here would report failure for
    // a leave that happened.
    try {
      await reconcileDescribeItAfterRemoval(getSupabaseAdmin(), id)
    } catch (err) {
      console.error('[describe-it:reconcileAfterRemoval]', id, err)
    }
  }

  if (isQuickDrawGame(gameType)) {
    // Same team-collapse handling for Quick Draw's team mode (no-op for the
    // individual "telephone" variant, which has no guess session).
    await reconcileQuickDrawGuessAfterRemoval(getSupabaseAdmin(), id)
  }

  return NextResponse.json({ success: true })
}
