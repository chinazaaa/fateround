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
  const isBot = (auth.player as { is_bot?: boolean }).is_bot === true
  const newHostToken = generateToken()

  // Fast rejection of a bot only. A spectator is deliberately NOT rejected here: a named nominee who has since started spectating
  // must still reach claim_host_transfer, which refuses them under the lock AND replaces the dead nomination with the oldest eligible
  // peer (otherwise nobody gets a claim button on the installed mobile banner). The nomination is a HINT, re-validated under the lock.
  if (isBot) {
    return NextResponse.json({ error: 'No pending host transfer for you' }, { status: 409 })
  }

  // The swap is ONE database call (claim_host_transfer): under the games row lock, with the claimant's own seat locked, it
  // re-validates the claimant (seated, not a bot, not a spectator, not eliminated, not a recorded Word Rush leaver) and then swaps the token and
  // the host linkage, for the named nominee, or for any eligible player once the nomination has been stale for
  // OPEN_CLAIM_AFTER_SECONDS (so a nominee ignoring the banner cannot stall the game for the idle-reaper window). The checks above
  // are only a fast rejection from a snapshot: a nominee who starts spectating after it (an update that takes no games lock and
  // does not touch the nomination) cannot receive the host token, because the locked row decides. Two racing claims serialise on
  // the games row, so the second gets 409.
  const OPEN_CLAIM_AFTER_SECONDS = 60
  const { data, error } = await supabase.rpc('claim_host_transfer', {
    p_game_id: gameId,
    p_player_id: playerId,
    p_new_host_token: newHostToken,
    p_open_after_seconds: OPEN_CLAIM_AFTER_SECONDS,
  })
  if (error) {
    return NextResponse.json({ error: 'Failed to claim host transfer' }, { status: 500 })
  }
  if ((data as { status?: string } | null)?.status !== 'claimed') {
    return NextResponse.json({ error: 'No pending host transfer for you' }, { status: 409 })
  }
  return NextResponse.json({ ok: true, hostToken: newHostToken }, { status: 200 })
}
