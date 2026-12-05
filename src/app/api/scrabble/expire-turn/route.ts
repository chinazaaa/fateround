import { actionErrorStatus } from '@/lib/api-errors'
import { NextRequest, NextResponse } from 'next/server'
import { parseGameType, isScrabbleGame } from '@/lib/game-types'
import { processScrabbleExpireTurn } from '@/lib/scrabble'
import { scrabbleExpireSchema } from '@/lib/validation'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { parseJsonBody } from '@/lib/parse-body'
import { scheduleTurnNotification } from '@/lib/push'

// System/timer route: any client may poke it, but it only acts once the turn
// deadline has genuinely passed (enforced in processScrabbleExpireTurn), so
// there's no per-player token to authorize. Writes go through the service role.
export async function POST(req: NextRequest) {
  const { data: body, error: bodyError } = await parseJsonBody(req, scrabbleExpireSchema)
  if (bodyError) return bodyError

  const code = body.gameId.toUpperCase()
  const supabase = getSupabaseAdmin()

  const { data: game } = await supabase.from('games').select('status, game_type').eq('id', code).maybeSingle()
  if (!game) return NextResponse.json({ error: 'Game not found' }, { status: 404 })
  if (game.status !== 'active') return NextResponse.json({ error: 'Game not active' }, { status: 400 })
  if (!isScrabbleGame(parseGameType(game.game_type))) {
    return NextResponse.json({ error: 'Not a Word Tiles game' }, { status: 400 })
  }

  const { error, skipped } = await processScrabbleExpireTurn(supabase, code)
  if (error) return NextResponse.json({ error }, { status: actionErrorStatus(error) })
  // The expiry lost its claim to another action: nothing was expired, so no turn notification. It stays a 200 (as before
  // the transactional move): installed web and mobile clients treat the 200 as "reload the table" and reject a 4xx, so a
  // client that missed the winning move's Realtime update would otherwise keep showing the expired turn. `skipped` tells
  // newer callers that this poke changed nothing.
  if (skipped) return NextResponse.json({ success: true, skipped: true })

  scheduleTurnNotification(code, game)

  return NextResponse.json({ success: true })
}
