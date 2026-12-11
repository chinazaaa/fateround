import { NextRequest, NextResponse } from 'next/server'
import { assertAdminRequest } from '@/lib/admin-api'
import { adminEndGame } from '@/lib/admin-end-game'
import { getSupabaseAdmin } from '@/lib/supabase-admin'

export async function POST(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const session = await assertAdminRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { code } = await params
  const gameId = code.toUpperCase()
  const supabase = getSupabaseAdmin()

  const { data: game } = await supabase
    .from('games')
    .select('id, status, game_type, session_started_at')
    .eq('id', gameId)
    .maybeSingle()
  if (!game) return NextResponse.json({ error: 'Game not found' }, { status: 404 })

  // An ACTIVE game is ended only while it is still the active round this request read: a finisher that published it in the
  // meantime (Scrabble's finish_scrabble_session writes games.finished_at and its finish_bookkeeping marker together) must keep
  // its own timestamp, or the marker would name an instant the game no longer has. A waiting game has no round to protect, so
  // Admin End stays available for it.
  const guarded = game.status === 'active'
  const { error, cleanupError, won } = await adminEndGame(
    supabase,
    game,
    guarded ? { onlyIfActive: true, onlySessionStartedAt: game.session_started_at ?? null } : {}
  )
  if (error) {
    const status = error === 'Only waiting or active games can be ended' ? 400 : 500
    return NextResponse.json({ error }, { status })
  }

  // The guarded flip lost: the game was finished (or replayed) after this request read it. Nothing was written; a retry sees
  // the current state (a finished game answers 400, a new active round can be ended).
  if (guarded && !won) return NextResponse.json({ error: 'Game changed, please try again.' }, { status: 409 })

  // The game IS ended; only its post-finish data wipe failed, which cannot un-end it.
  // Failing the request would tell the admin the end did not happen and invite a retry
  // that can only 400 ("Only waiting or active games can be ended"). Not retried
  // anywhere, so log it for an operator instead.
  if (cleanupError)
    console.error(`admin/games/code/end: cleanup after finish failed for ${gameId} — not retried`, cleanupError)

  return NextResponse.json({ success: true })
}
