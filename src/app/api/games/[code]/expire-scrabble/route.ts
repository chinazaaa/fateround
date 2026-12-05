import { NextRequest, NextResponse } from 'next/server'
import { parseGameType, isScrabbleGame } from '@/lib/game-types'
import { finishExpiredScrabbleGame, scrabbleGameSessionExpired } from '@/lib/scrabble'
import { DB_UPDATING_MESSAGE } from '@/lib/api-errors'
import { getSupabaseAdmin } from '@/lib/supabase-admin'

// System/timer route: any client may poke it, but it only finishes the game once
// the session duration has genuinely elapsed (enforced via
// scrabbleGameSessionExpired), so there's no per-player token to authorize.
// Writes go through the service role.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params
  const gameId = code.toUpperCase()
  const supabase = getSupabaseAdmin()

  const { data: game } = await supabase
    .from('games')
    .select('id, status, game_type, session_started_at, game_duration_seconds, sessions_played')
    .eq('id', gameId)
    .maybeSingle()

  if (!game) return NextResponse.json({ error: 'Game not found' }, { status: 404 })
  if (!isScrabbleGame(parseGameType(game.game_type))) {
    return NextResponse.json({ error: 'Not a Word Tiles game' }, { status: 400 })
  }
  if (game.status !== 'active') {
    return NextResponse.json({ expired: false, finished: game.status === 'finished' })
  }
  if (!scrabbleGameSessionExpired(game.session_started_at, game.game_duration_seconds)) {
    return NextResponse.json({ expired: false, finished: false })
  }

  const result = await finishExpiredScrabbleGame(supabase, game)
  if (result.error) {
    // a database that is behind the app (finish function not installed yet) is the retryable 503 with its own line
    if (result.error === DB_UPDATING_MESSAGE) return NextResponse.json({ error: result.error }, { status: 503 })
    return NextResponse.json({ error: 'Failed to end game' }, { status: 500 })
  }

  // `finished: false` here means a play / pass won the claim and the round is still running: nothing was finished, so the answer is
  // the retryable 409, never a 200 that reads as a completed expiry.
  if (!result.finished) return NextResponse.json({ error: 'Game changed, please try again.' }, { status: 409 })
  return NextResponse.json({ expired: true, finished: true })
}
