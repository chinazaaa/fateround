import { actionErrorStatus } from '@/lib/api-errors'
import { NextRequest, NextResponse } from 'next/server'
import { parseGameType, isScrabbleGame } from '@/lib/game-types'
import { processScrabbleExchange } from '@/lib/scrabble'
import { scrabbleExchangeSchema } from '@/lib/validation'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { assertPlayer } from '@/lib/game-admin'
import { parseJsonBody } from '@/lib/parse-body'
import { scheduleTurnNotification } from '@/lib/push'

export async function POST(req: NextRequest) {
  const { data: body, error: bodyError } = await parseJsonBody(req, scrabbleExchangeSchema)
  if (bodyError) return bodyError

  const { gameId, resumeToken, tileIndices } = body
  const code = gameId.toUpperCase()
  const supabase = getSupabaseAdmin()

  const { data: game } = await supabase.from('games').select('status, game_type').eq('id', code).maybeSingle()
  if (!game) return NextResponse.json({ error: 'Game not found' }, { status: 404 })
  if (game.status !== 'active') return NextResponse.json({ error: 'Game not active' }, { status: 400 })
  if (!isScrabbleGame(parseGameType(game.game_type))) {
    return NextResponse.json({ error: 'Not a Word Tiles game' }, { status: 400 })
  }

  // Authorize by the secret resume_token; the resolved player.id is authoritative.
  const auth = await assertPlayer(supabase, code, resumeToken)
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const { error, skipped } = await processScrabbleExchange(supabase, code, auth.player.id, tileIndices)
  if (error) return NextResponse.json({ error }, { status: actionErrorStatus(error) })
  // The write lost a compare-and-swap (the game moved, e.g. a leave): nothing changed, so no turn notification. It stays a 200 (as
  // before the transactional move): installed web and mobile clients treat the 200 as "reload the table" and reject a 4xx, so a client
  // that missed the winning move's Realtime update would otherwise keep showing the old turn. `skipped` tells newer callers nothing changed.
  if (skipped) return NextResponse.json({ success: true, skipped: true })

  scheduleTurnNotification(code, game)

  return NextResponse.json({ success: true })
}
