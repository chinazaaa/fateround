import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { assertPlayer } from '@/lib/game-admin'
import { generateToken } from '@/lib/utils'

/**
 * A nominated player claims host. Authorized by the claimant's OWN resume_token (the same
 * secret that authorizes their player actions), so the new host_token is only ever returned
 * to someone who has proven they are the nominee — the token never travels to a bystander.
 *
 * Mints a fresh host_token, atomically swapping it in only if this player is still the
 * pending nominee (a conditional UPDATE guards against a stale/duplicate claim). The old
 * host's token stops matching immediately, so their host UI drops on its next auth check.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params

  let body: { resumeToken?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid input' }, { status: 400 })
  }
  const resumeToken = typeof body?.resumeToken === 'string' ? body.resumeToken : ''

  const supabase = getSupabaseAdmin()
  const auth = await assertPlayer(supabase, code, resumeToken)
  if (auth.error || !auth.player) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const gameId = auth.id
  const playerId = auth.player.id
  const newHostUserId = (auth.player as { user_id?: string | null }).user_id ?? null

  const newHostToken = generateToken()
  // Both claims (the nominee's own, and anyone's after the nomination went stale) are decided by ONE database function under the
  // games row lock: a player who has left (or whose seat is gone) can never become host, whichever path they take.
  const OPEN_CLAIM_AFTER_SECONDS = 60
  const { data: claimed, error: claimError } = await supabase.rpc('claim_host_transfer', {
    p_game_id: gameId,
    p_player_id: playerId,
    p_host_token: newHostToken,
    p_host_user_id: newHostUserId,
    p_open_cutoff: new Date(Date.now() - OPEN_CLAIM_AFTER_SECONDS * 1000).toISOString(),
  })
  if (claimError) return NextResponse.json({ error: 'Failed to claim host transfer' }, { status: 500 })
  if (claimed === 'named' || claimed === 'open') {
    return NextResponse.json({ ok: true, hostToken: newHostToken }, { status: 200 })
  }
  return NextResponse.json({ error: 'No pending host transfer for you' }, { status: 409 })
}
