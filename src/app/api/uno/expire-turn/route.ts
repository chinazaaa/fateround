import { actionErrorStatus } from '@/lib/api-errors'
import { NextRequest, NextResponse } from 'next/server'
import { parseGameType, isUnoGame } from '@/lib/game-types'
import { processUnoExpireTurn } from '@/lib/uno'
import { unoActionSchema } from '@/lib/validation'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { parseJsonBody } from '@/lib/parse-body'

const schema = unoActionSchema.pick({ gameId: true })

// System/timer route: any client may poke it, but it only acts once the turn
// deadline has genuinely passed (enforced in processUnoExpireTurn), so there's no
// per-player token to authorize. Writes go through the service role.
export async function POST(req: NextRequest) {
  const { data: body, error: bodyError } = await parseJsonBody(req, schema)
  if (bodyError) return bodyError

  const code = body.gameId.toUpperCase()
  const supabase = getSupabaseAdmin()

  const { data: game } = await supabase.from('games').select('status, game_type').eq('id', code).maybeSingle()
  if (!game) return NextResponse.json({ error: 'Game not found' }, { status: 404 })
  if (game.status !== 'active') return NextResponse.json({ ok: true, skipped: true })
  if (!isUnoGame(parseGameType(game.game_type))) {
    return NextResponse.json({ error: 'Not an UNO game' }, { status: 400 })
  }

  const result = await processUnoExpireTurn(supabase, code)
  if (result.error) return NextResponse.json({ error: result.error }, { status: actionErrorStatus(result.error) })

  // A lost claim (another request moved or finished the round first) answers 200 `skipped` (with `conflict: true` for clients
  // that read it), NOT 409: an installed mobile client reloads the game only after a 2xx (its non-2xx path throws before the
  // reload and the timer does not re-arm for the same deadline), so a 409 would leave it on the stale turn. The web timer
  // treats a skip as "retry shortly", which is the same reconciliation a conflict needs.
  if (result.conflict) return NextResponse.json({ ok: true, skipped: true, conflict: true })

  return NextResponse.json({ ok: true, skipped: result.skipped ?? false })
}
