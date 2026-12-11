import type { SupabaseClient } from '@supabase/supabase-js'
import { buildLudoStandings } from '@/lib/ludo'
import { whotPlacementOrder } from '@/lib/whot'
import { crazyEightsPlacementOrder } from '@/lib/crazy-eights'
import { unoPlacementOrder } from '@/lib/uno'
import { buildSnakeLadderStandings } from '@/lib/snake-and-ladder'
import { totalScore } from '@/lib/yahtzee'
import { tallyTriviaPlayerScores } from '@/lib/trivia'
import { tallySudokuScores } from '@/lib/sudoku'
import { tallyWordHuntScores } from '@/lib/word-hunt'
import { tallyWordGroupingScores } from '@/lib/word-grouping'
import { tallyWordleRoomScores } from '@/lib/wordle-room'
import { buildGoFishStandings } from '@/lib/gofish'
import type { GoFishPlayerHand } from '@/types'
import {
  parseGameType,
  isMonopolyGame,
  isYahtzeeGame,
  isGoFishGame,
  isWhotGame,
  isCrazyEightsGame,
  isUnoGame,
  isLudoGame,
  isSnakeAndLadderGame,
  isBingoGame,
  isCodewordsGame,
  isSudokuGame,
  isWordHuntGame,
  isWordGroupingGame,
  isWordleRoomGame,
  isTriviaGame,
} from '@/lib/game-types'
import type {
  CrazyEightsCard,
  UnoCard,
  GameType,
  LudoPlayerState,
  Player,
  SnakeLadderPlayerState,
  TriviaAnswer,
  WhotCard,
  YahtzeeCategoryPoints,
} from '@/types'

export const ROOM_POINTS = {
  first: 100,
  second: 60,
  third: 30,
  participation: 15,
  partyCompletion: 25,
} as const

const PLACEMENT_POINTS = [ROOM_POINTS.first, ROOM_POINTS.second, ROOM_POINTS.third] as const

type RoomPlayerRow = {
  id: string
  name: string
  room_member_id: string | null
  spectator?: boolean | null
}

type RoomMemberRow = { id: string; display_name: string }

export function isCompetitiveRoomGame(gameType: GameType): boolean {
  return (
    isMonopolyGame(gameType) ||
    isYahtzeeGame(gameType) ||
    isWhotGame(gameType) ||
    isCrazyEightsGame(gameType) ||
    isUnoGame(gameType) ||
    isGoFishGame(gameType) ||
    isLudoGame(gameType) ||
    isSnakeAndLadderGame(gameType) ||
    isBingoGame(gameType) ||
    isCodewordsGame(gameType) ||
    isSudokuGame(gameType) ||
    isWordHuntGame(gameType) ||
    isWordGroupingGame(gameType) ||
    isWordleRoomGame(gameType) ||
    isTriviaGame(gameType)
  )
}

export async function resolveRoomCodeForGame(supabase: SupabaseClient, gameId: string): Promise<string | null> {
  const { data: roomGame } = await supabase
    .from('room_games')
    .select('room_id')
    .eq('game_id', gameId.toUpperCase())
    .maybeSingle()

  return roomGame?.room_id ?? null
}

export async function resolveRoomMemberForGame(
  supabase: SupabaseClient,
  gameId: string,
  memberCode?: string | null
): Promise<RoomMemberRow | null> {
  const code = memberCode?.trim().toUpperCase()
  if (!code) return null

  const { data: roomGame } = await supabase
    .from('room_games')
    .select('room_id')
    .eq('game_id', gameId.toUpperCase())
    .maybeSingle()

  if (!roomGame) return null

  const { data: member } = await supabase
    .from('room_members')
    .select('id, display_name')
    .eq('room_id', roomGame.room_id)
    .eq('member_code', code)
    .maybeSingle()

  return member ?? null
}

export async function resolveRoomMemberIdForGame(
  supabase: SupabaseClient,
  gameId: string,
  memberCode?: string | null
): Promise<string | null> {
  const member = await resolveRoomMemberForGame(supabase, gameId, memberCode)
  return member?.id ?? null
}

export async function linkPlayerToRoomMember(
  supabase: SupabaseClient,
  playerId: string,
  roomMemberId: string | null
): Promise<void> {
  if (!roomMemberId) return
  await supabase.from('players').update({ room_member_id: roomMemberId }).eq('id', playerId)
}

function memberIdForPlayer(player: RoomPlayerRow, members: RoomMemberRow[]): string | null {
  if (player.room_member_id) return player.room_member_id
  const match = members.find((m) => m.display_name.toLowerCase() === player.name.toLowerCase())
  return match?.id ?? null
}

/**
 * Finishing order for the competitive game types, best first.
 *
 * Exported for the trophy award pass (`src/lib/trophies/outcome.ts`), which needs the same
 * server-derived placement this file already computes for room points. Reused rather than
 * reimplemented: two independent notions of "who won" would drift, and the trophy one grants
 * entitlements.
 *
 * Returns `[]` for a game type it doesn't cover AND for one it covers but has no data for, so
 * callers must gate on {@link isCompetitiveRoomGame} first and treat an empty result as
 * "unknown" rather than "nobody won".
 */
export async function getCompetitiveStandings(
  supabase: SupabaseClient,
  gameId: string,
  gameType: GameType,
  players: RoomPlayerRow[],
  // A read that fails is not an empty result. With `strict` it throws (the award path must not stamp a fallback award built from a
  // failed read); without it the failed read still yields `[]` (read-only callers such as trophies keep their best-effort behaviour).
  { strict = false }: { strict?: boolean } = {}
): Promise<string[]> {
  const readFailed = (...errors: Array<{ message: string } | null>) => {
    const failed = errors.find((e) => e)
    if (strict && failed) throw new Error(`room_points: standings read failed: ${failed.message}`)
  }
  if (isYahtzeeGame(gameType)) {
    const { data: rows, error: rowsError } = await supabase
      .from('yahtzee_player_scores')
      .select('player_id, scores')
      .eq('game_id', gameId)
    readFailed(rowsError)
    if (!rows?.length) return []
    return rows
      .map((row) => ({
        playerId: row.player_id as string,
        total: totalScore(
          (row.scores as { categories: YahtzeeCategoryPoints; bonusYahtzees?: number }).categories,
          (row.scores as { bonusYahtzees?: number }).bonusYahtzees
        ),
      }))
      .sort((a, b) => b.total - a.total || a.playerId.localeCompare(b.playerId))
      .map((row) => row.playerId)
  }

  if (isMonopolyGame(gameType)) {
    const [{ data: board, error: boardError }, { data: states, error: statesError }] = await Promise.all([
      supabase.from('monopoly_boards').select('winner_player_id').eq('game_id', gameId).maybeSingle(),
      supabase.from('monopoly_player_state').select('player_id, cash').eq('game_id', gameId),
    ])
    readFailed(boardError, statesError)
    if (!states?.length) return board?.winner_player_id ? [board.winner_player_id] : []
    const winnerId = board?.winner_player_id ?? null
    return [...states]
      .sort((a, b) => {
        if (winnerId) {
          if (a.player_id === winnerId) return -1
          if (b.player_id === winnerId) return 1
        }
        return (b.cash as number) - (a.cash as number)
      })
      .map((s) => s.player_id as string)
  }

  if (isWhotGame(gameType)) {
    const [{ data: session, error: sessionError }, { data: hands, error: handsError }] = await Promise.all([
      supabase
        .from('whot_sessions')
        .select('winner_player_id, turn_order, finish_order')
        .eq('game_id', gameId)
        .maybeSingle(),
      supabase.from('whot_player_hands').select('player_id, cards').eq('game_id', gameId),
    ])
    readFailed(sessionError, handsError)
    if (!hands?.length) return session?.winner_player_id ? [session.winner_player_id] : []
    // Same placement rule as the in-game results: first-to-empty (finish_order) ranks
    // ahead of everyone, then lowest hand total — never card count alone.
    return whotPlacementOrder(
      hands as { player_id: string; cards: WhotCard[] }[],
      session?.turn_order ?? [],
      session?.finish_order ?? []
    )
  }

  if (isCrazyEightsGame(gameType)) {
    const [{ data: session, error: sessionError }, { data: hands, error: handsError }] = await Promise.all([
      supabase
        .from('crazy_eights_sessions')
        .select('winner_player_id, turn_order, finish_order')
        .eq('game_id', gameId)
        .maybeSingle(),
      supabase.from('crazy_eights_player_hands').select('player_id, cards').eq('game_id', gameId),
    ])
    readFailed(sessionError, handsError)
    if (!hands?.length) return session?.winner_player_id ? [session.winner_player_id] : []
    // Same placement rule as the in-game results: first-to-empty (finish_order) ranks ahead
    // of everyone, then lowest hand total — never card count alone.
    return crazyEightsPlacementOrder(
      hands as { player_id: string; cards: CrazyEightsCard[] }[],
      session?.turn_order ?? [],
      session?.finish_order ?? []
    )
  }

  if (isUnoGame(gameType)) {
    const [
      { data: session, error: sessionError },
      { data: hands, error: handsError },
      { data: gameRow, error: gameRowError },
    ] = await Promise.all([
      supabase
        .from('uno_sessions')
        .select('winner_player_id, turn_order, finish_order, left_player_ids, eliminated_player_ids')
        .eq('game_id', gameId)
        .maybeSingle(),
      supabase.from('uno_player_hands').select('player_id, cards').eq('game_id', gameId),
      supabase.from('games').select('uno_team_mode').eq('id', gameId).maybeSingle(),
    ])
    readFailed(sessionError, handsError, gameRowError)
    if (!hands?.length) return session?.winner_player_id ? [session.winner_player_id] : []
    return unoPlacementOrder(
      hands as { player_id: string; cards: UnoCard[] }[],
      session?.turn_order ?? [],
      session?.finish_order ?? [],
      gameRow?.uno_team_mode === true,
      (session?.left_player_ids as string[] | undefined) ?? [],
      (session?.eliminated_player_ids as string[] | undefined) ?? []
    )
  }

  if (isLudoGame(gameType)) {
    const [{ data: session, error: sessionError }, { data: states, error: statesError }] = await Promise.all([
      supabase.from('ludo_sessions').select('winner_player_id').eq('game_id', gameId).maybeSingle(),
      supabase.from('ludo_player_state').select('*').eq('game_id', gameId),
    ])
    readFailed(sessionError, statesError)
    if (!states?.length) return session?.winner_player_id ? [session.winner_player_id] : []
    const playerRows = players.map((p) => ({ id: p.id, name: p.name })) as Player[]
    return buildLudoStandings(states as LudoPlayerState[], playerRows, session?.winner_player_id ?? null).map(
      (row) => row.playerId
    )
  }

  if (isSnakeAndLadderGame(gameType)) {
    const [{ data: session, error: sessionError }, { data: states, error: statesError }] = await Promise.all([
      supabase.from('snake_ladder_sessions').select('winner_player_id').eq('game_id', gameId).maybeSingle(),
      supabase.from('snake_ladder_player_state').select('*').eq('game_id', gameId),
    ])
    readFailed(sessionError, statesError)
    if (!states?.length) return session?.winner_player_id ? [session.winner_player_id] : []
    const playerRows = players.map((p) => ({ id: p.id, name: p.name })) as Player[]
    return buildSnakeLadderStandings(
      states as SnakeLadderPlayerState[],
      playerRows,
      session?.winner_player_id ?? null
    ).map((row) => row.playerId)
  }

  if (isBingoGame(gameType)) {
    const { data: claim, error: claimError } = await supabase
      .from('bingo_claims')
      .select('player_id')
      .eq('game_id', gameId)
      .eq('status', 'approved')
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle()
    readFailed(claimError)
    if (claim?.player_id) return [claim.player_id as string]
    return []
  }

  if (isCodewordsGame(gameType)) {
    // `codewords_boards` has NO `turn_order` column — selecting one made PostgREST reject the
    // whole query (42703), so `board` was always null and this returned [] for every Codewords
    // game ever played. That silently cost Codewords both its room-leaderboard points and, once
    // trophies shipped, every win. The losing side comes from the roles table instead, which is
    // where the full roster actually lives.
    const { data: board, error: boardError } = await supabase
      .from('codewords_boards')
      .select('winner')
      .eq('game_id', gameId)
      .maybeSingle()
    readFailed(boardError)
    if (!board?.winner) return []
    const { data: roles, error: rolesError } = await supabase
      .from('codewords_player_roles')
      .select('player_id, team')
      .eq('game_id', gameId)
    readFailed(rolesError)
    // Sorted by player_id so the order is deterministic. The query has no ORDER BY, and placement
    // points are assigned by index, so an unsorted list would hand the same finish different
    // points run to run — a real, if small, nondeterminism in a "team share the win" board.
    const sortedIds = (roles ?? [])
      .map((r) => ({ id: r.player_id as string, team: r.team }))
      .sort((a, b) => a.id.localeCompare(b.id))
    const winners = sortedIds.filter((r) => r.team === board.winner).map((r) => r.id)
    const rest = sortedIds.filter((r) => r.team !== board.winner).map((r) => r.id)
    return [...winners, ...rest]
  }

  if (isTriviaGame(gameType)) {
    const { data: answers, error: answersError } = await supabase
      .from('trivia_answers')
      .select('player_id, points, response_ms, is_correct')
      .eq('game_id', gameId)
    readFailed(answersError)
    if (!answers?.length) return []
    const playerRows = players.map((p) => ({
      id: p.id,
      name: p.name,
      spectator: p.spectator,
    })) as Player[]
    return tallyTriviaPlayerScores(answers as TriviaAnswer[], playerRows).map((row) => row.id)
  }

  if (isSudokuGame(gameType)) {
    const { data: submissions, error: submissionsError } = await supabase
      .from('sudoku_submissions')
      .select('player_id, points_awarded, is_correct, submitted_at')
      .eq('game_id', gameId)
    readFailed(submissionsError)
    if (!submissions?.length) return []
    const playerRows = players.map((p) => ({
      id: p.id,
      name: p.name,
      spectator: p.spectator,
    }))
    return tallySudokuScores(submissions, playerRows).map((row) => row.player_id)
  }

  if (isWordHuntGame(gameType)) {
    const { data: submissions, error: submissionsError } = await supabase
      .from('word_hunt_submissions')
      .select('player_id, points_awarded, submitted_at')
      .eq('game_id', gameId)
    readFailed(submissionsError)
    if (!submissions?.length) return []
    const playerRows = players.map((p) => ({
      id: p.id,
      name: p.name,
      spectator: p.spectator,
    }))
    return tallyWordHuntScores(submissions, playerRows).map((row) => row.player_id)
  }

  if (isWordGroupingGame(gameType)) {
    // tallyWordGroupingScores already ranks by (points desc, groups desc, mistakes asc,
    // finish-time asc) — the same order the finished screens use, so the trophy pass and the
    // leaderboard agree on who won.
    const { data: submissions, error: submissionsError } = await supabase
      .from('word_grouping_submissions')
      .select('player_id, group_index, difficulty, is_correct, mistakes_at_time, submitted_at')
      .eq('game_id', gameId)
    readFailed(submissionsError)
    if (!submissions?.length) return []
    const seated = players.filter((p) => p.spectator !== true).map((p) => ({ id: p.id, name: p.name }))
    return tallyWordGroupingScores(seated, submissions).map((row) => row.id)
  }

  if (isGoFishGame(gameType)) {
    // Standings mirror the in-game results panel: most books, then fewest cards, then id.
    // `winner_player_id` is authoritative when populated; the standings fallback covers a
    // session that never reached finalize (e.g. host end-early on an empty room).
    const [{ data: session, error: sessionError }, { data: hands, error: handsError }] = await Promise.all([
      supabase.from('gofish_sessions').select('winner_player_id').eq('game_id', gameId).maybeSingle(),
      supabase.from('gofish_player_hands').select('player_id, cards, books').eq('game_id', gameId),
    ])
    readFailed(sessionError, handsError)
    if (!hands?.length) return session?.winner_player_id ? [session.winner_player_id] : []
    const seated = players.filter((p) => p.spectator !== true).map((p) => ({ id: p.id, name: p.name }))
    return buildGoFishStandings(hands as unknown as GoFishPlayerHand[], seated).map((s) => s.playerId)
  }

  if (isWordleRoomGame(gameType)) {
    const { data: progress, error: progressError } = await supabase
      .from('wordle_room_progress')
      .select('player_id, word_index, words_solved, total_guesses, total_time_ms, finished')
      .eq('game_id', gameId)
    readFailed(progressError)
    if (!progress?.length) return []
    const seated = players.filter((p) => p.spectator !== true).map((p) => ({ id: p.id, name: p.name }))
    return tallyWordleRoomScores(progress, seated).map((row) => row.player_id)
  }

  return []
}

/**
 * Award a finished room game's points to its members.
 *
 * The awards are applied by `award_room_game_points_fenced`, one transaction that locks the game row, stamps
 * `points_awarded_at` together with the increments and returns early when it is already stamped, so the points are
 * added exactly once however many requests observe the same finish.
 *
 * `leaseOwner` is the post-finish bookkeeping lease token (`games.finish_bookkeeping.owner`). With it the write is
 * also fenced: a runner that stalled past its lease and woke up after another took over is rejected (`'lost_lease'`).
 * Without it (untracked finishes) only the owner check is skipped.
 */
export async function awardRoomGamePoints(
  supabase: SupabaseClient,
  gameId: string,
  leaseOwner?: string
): Promise<'done' | 'lost_lease'> {
  const id = gameId.toUpperCase()

  const { data: roomGame } = await supabase
    .from('room_games')
    .select('id, room_id, points_awarded_at')
    .eq('game_id', id)
    .maybeSingle()

  if (!roomGame || roomGame.points_awarded_at) return 'done'

  const { data: game } = await supabase.from('games').select('game_type, status').eq('id', id).maybeSingle()

  if (!game || game.status !== 'finished') return 'done'

  const [{ data: players, error: playersError }, { data: members, error: membersError }] = await Promise.all([
    supabase.from('players').select('id, name, room_member_id, spectator').eq('game_id', id),
    supabase.from('room_members').select('id, display_name').eq('room_id', roomGame.room_id),
  ])
  // An unreadable roster is not an empty one: the award RPC stamps `points_awarded_at` even for an empty payload, so
  // submitting after a failed read would burn the one award this finish gets (a concurrent request holding the real
  // roster would then see `already_awarded`). Thrown like the RPC failure below: a tracked finish retries, others log.
  const rosterError = playersError ?? membersError
  if (rosterError) throw new Error(`room_points: roster read failed: ${rosterError.message}`)

  const memberRows = members ?? []
  const playerToMember = new Map<string, string>()

  for (const player of players ?? []) {
    if (player.spectator === true) continue
    const memberId = memberIdForPlayer(player as RoomPlayerRow, memberRows)
    if (memberId) playerToMember.set(player.id, memberId)
  }

  const awards = new Map<string, number>()
  const gameType = parseGameType(game.game_type)

  if (playerToMember.size > 0) {
    if (isCompetitiveRoomGame(gameType)) {
      const standings = await getCompetitiveStandings(supabase, id, gameType, (players ?? []) as RoomPlayerRow[], {
        strict: true,
      })
      const rankedMembers = new Set<string>()

      if (standings.length > 0) {
        standings.forEach((playerId, index) => {
          const memberId = playerToMember.get(playerId)
          if (!memberId || rankedMembers.has(memberId)) return
          rankedMembers.add(memberId)
          const points = PLACEMENT_POINTS[index] ?? ROOM_POINTS.participation
          awards.set(memberId, (awards.get(memberId) ?? 0) + points)
        })
      }

      for (const memberId of new Set(playerToMember.values())) {
        if (rankedMembers.has(memberId)) continue
        awards.set(memberId, (awards.get(memberId) ?? 0) + ROOM_POINTS.participation)
      }

      if (standings.length === 0) {
        for (const memberId of new Set(playerToMember.values())) {
          awards.set(memberId, ROOM_POINTS.partyCompletion)
        }
      }
    } else {
      for (const memberId of new Set(playerToMember.values())) {
        awards.set(memberId, ROOM_POINTS.partyCompletion)
      }
    }
  }

  // One transaction locks the room_games row, applies the increments in SQL and stamps `points_awarded_at`, so
  // concurrent callers (two requests that both observed the same finish) award exactly once. Tracked finishes
  // also pass their lease token; untracked ones pass null, which skips only the owner check.
  const { data, error } = await supabase.rpc('award_room_game_points_fenced', {
    p_game_id: id,
    p_owner: leaseOwner ?? null,
    // Sorted by member so every award transaction updates `room_members` in one order (two games of a room can finish with
    // opposite standings, and opposite lock orders would deadlock). Placement points were already computed above.
    p_awards: [...awards]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([member_id, points]) => ({ member_id, points })),
  })
  if (error) {
    // Thrown so a tracked finish counts the step as failed and retries it; untracked callers treat it as best-effort.
    throw new Error(`room_points: award failed: ${error.message}`)
  }
  return data === 'not_owner' ? 'lost_lease' : 'done'
}
