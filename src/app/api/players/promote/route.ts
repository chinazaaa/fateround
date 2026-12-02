import { NextRequest, NextResponse } from 'next/server'
import { promotePlayerSchema } from '@/lib/validation'
import { parseGameType, isBingoGame, isCodewordsGame, isQuickDrawGame } from '@/lib/game-types'
import { createBingoCardForPlayer } from '@/lib/bingo'
import { assignCodewordsLateJoinOperative } from '@/lib/codewords'
import { registerQuickDrawLateJoinPlayer } from '@/lib/quick-draw'
import { assertLobbyPlayerSeatAvailable } from '@/lib/game-limits'
import { allowLatePlayers, playerIsViewer } from '@/lib/viewers'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { assertPlayer } from '@/lib/game-admin'
import type { Game, Player } from '@/types'
import { parseJsonBody } from '@/lib/parse-body'

export async function POST(req: NextRequest) {
  const { data, error: bodyError } = await parseJsonBody(req, promotePlayerSchema)
  if (bodyError) return bodyError

  const { gameCode, resumeToken } = data
  const gameId = gameCode.toUpperCase()

  const supabase = getSupabaseAdmin()

  // Authorize by the secret resume_token; the resolved player is the (self) actor — a caller
  // can only ever promote themselves.
  const auth = await assertPlayer(supabase, gameId, resumeToken)
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const authPlayerId = auth.player.id

  const { data: gameRow } = await supabase.from('games').select('*').eq('id', gameId).maybeSingle()
  if (!gameRow) return NextResponse.json({ error: 'Game not found' }, { status: 404 })

  const game = gameRow as Game
  if (game.status !== 'active') {
    return NextResponse.json({ error: 'Game is not in progress' }, { status: 400 })
  }
  // Tournament rosters lock when the first game starts — watchers and eliminated
  // players follow along as spectators and can't promote themselves into the game.
  if (game.tournament_id) {
    return NextResponse.json(
      { error: "You're watching this tournament — the player roster is locked" },
      { status: 403 }
    )
  }

  if (!allowLatePlayers(game)) {
    return NextResponse.json({ error: 'This game only allows late joiners to watch' }, { status: 400 })
  }

  const { data: player } = await supabase
    .from('players')
    .select('*')
    .eq('id', authPlayerId)
    .eq('game_id', gameId)
    .maybeSingle()

  if (!player) return NextResponse.json({ error: 'Player not found' }, { status: 404 })

  if (!playerIsViewer(player, game)) {
    return NextResponse.json({ error: 'You are already playing' }, { status: 400 })
  }

  const seat = await assertLobbyPlayerSeatAvailable(supabase, game, authPlayerId)
  if (!seat.ok) {
    return NextResponse.json({ error: seat.error }, { status: 400 })
  }

  // ONE database transaction under the games lock (set_player_spectator): a seat cannot be taken in a UNO / Scrabble round that a
  // start activated after the checks above
  const { data: seatData, error: updateError } = await supabase.rpc('set_player_spectator', {
    p_game_id: gameId,
    p_player_id: authPlayerId,
    p_spectator: false,
  })
  const seatStatus = (seatData as { status?: string; player?: Record<string, unknown> } | null)?.status
  if (!updateError && seatStatus === 'conflict') {
    return NextResponse.json({ error: 'The game just started — please try again.' }, { status: 409 })
  }
  const updated = seatStatus === 'updated' ? (seatData as unknown as { player: Player }).player : null

  // the database refuses to turn a spectator into a seat while a UNO / Scrabble round is active (a start won the race)
  if (updateError?.code === 'UF409') {
    return NextResponse.json({ error: 'The game just started — please try again.' }, { status: 409 })
  }
  if (updateError || !updated) {
    return NextResponse.json({ error: updateError?.message ?? 'Failed to update player' }, { status: 500 })
  }

  const gameType = parseGameType(game.game_type)
  const extra: Record<string, unknown> = {}

  if (isBingoGame(gameType)) {
    const { data: existingCard } = await supabase
      .from('bingo_cards')
      .select('id')
      .eq('player_id', authPlayerId)
      .maybeSingle()

    if (!existingCard) {
      const { error: cardError } = await createBingoCardForPlayer(supabase, gameId, authPlayerId)
      if (cardError) {
        await supabase.from('players').update({ spectator: true }).eq('id', authPlayerId)
        return NextResponse.json({ error: cardError }, { status: 500 })
      }
    }
  }

  if (isCodewordsGame(gameType)) {
    const { role, error: assignError } = await assignCodewordsLateJoinOperative(supabase, gameId, authPlayerId)
    if (assignError) {
      await supabase.from('players').update({ spectator: true }).eq('id', authPlayerId)
      return NextResponse.json({ error: assignError }, { status: 500 })
    }
    if (role) extra.codewordsRole = role
  }

  if (isQuickDrawGame(gameType)) {
    const { error: assignError } = await registerQuickDrawLateJoinPlayer(supabase, gameId, authPlayerId)
    if (assignError) {
      await supabase.from('players').update({ spectator: true }).eq('id', authPlayerId)
      return NextResponse.json({ error: assignError }, { status: 500 })
    }
  }

  return NextResponse.json({
    playerId: updated.id,
    playerName: updated.name,
    playerGender: updated.gender,
    playerIdentityGender: updated.identity_gender,
    isViewer: false,
    ...extra,
  })
}
