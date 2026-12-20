import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { assertHostGame, assertHostPlayerRemove } from '@/lib/game-admin'
import { parseJsonBody } from '@/lib/parse-body'
import { parseGameType } from '@/lib/game-types'
import { fetchGamePlayerLimits, lobbyMaxPlayersFromGame } from '@/lib/game-limits'
import { firstAvailableMonopolyToken } from '@/lib/monopoly-tokens'
import { internalErrorMessage } from '@/lib/api-errors'
import { gameSupportsBots } from '@/lib/bots-in-room'
import { playerJoinRejection } from '@/lib/player-join-errors'
import { getProfileFromRequest } from '@/lib/identity-server'
import { EXTRA_BOT_COST } from '@/lib/coins/shop-catalog'

/**
 * Bots-in-room — add/remove a bot seat in an existing game lobby.
 *
 * POST   /api/games/[code]/bots       add a bot (host-only, lobby-only)
 * DELETE /api/games/[code]/bots?id=X  remove a bot (host, lobby OR active — see below)
 *
 * ── Load-bearing invariants (see docs/bots-in-room-plan.md) ───────────────
 *   - Bots are real `players` rows with is_bot=true. Every existing route
 *     that touches players works on them without special-casing.
 *   - Bots never keep a human out: the seat-cap check on POST includes
 *     bots in the count, so once a room is full, "+ Add bot" fails. The
 *     late-join displacement is handled elsewhere (players POST route) —
 *     a human arriving at a bot-padded room evicts a bot there.
 *
 * ── Which games? ──────────────────────────────────────────────────────────
 * Phase 1 wired Whot, Phase 2 Monopoly, Phase 3 Crazy Eights. Other game types
 * return 400 with a clear message. The list is NOT kept here: it is derived in
 * `src/lib/bots-in-room.ts` from the same map the game-tick uses to poke bot
 * drivers, so a game can only become bot-seatable once something exists to
 * actually take its turns.
 */

const addSchema = z.object({
  hostToken: z.string().min(1),
  /**
   * Coin cost the client expected to pay. 0 for the free first bot, 50 for
   * every subsequent bot. If the client's view of the bot count disagrees
   * with the server's (someone else in another tab just added one), the
   * server rejects with 409 so the client re-renders the button at the
   * right price rather than silently over/under-charging.
   */
  expectedPriceCoins: z.number().int().nonnegative().max(EXTRA_BOT_COST).optional(),
})

// The next available "Bot N" name that isn't already taken in this game.
// Kept dead simple — no anthropomorphic names, no cute puns. The 🤖 avatar
// is the visual anchor; the name is just an identifier.
const BOT_NAME_ATTEMPTS = 3

function pickBotName(existing: Set<string>): string {
  for (let n = 1; n < 100; n += 1) {
    const candidate = `Bot ${n}`
    if (!existing.has(candidate.toLowerCase())) return candidate
  }
  return `Bot ${Date.now() % 1000}` // extraordinarily unlikely fallback
}

// A racing join took the Monopoly token this attempt picked (players_game_monopoly_token_unique).
function isTokenTaken(error: { code?: string; message?: string; details?: string } | null): boolean {
  return error?.code === '23505' && /monopoly_token/.test(`${error.message ?? ''} ${error.details ?? ''}`)
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code: raw } = await params
  const { data: body, error: bodyError } = await parseJsonBody(req, addSchema)
  if (bodyError) return bodyError

  const supabase = getSupabaseAdmin()
  const code = raw.toUpperCase()

  // Host-only, lobby-only. Bots are added before the game starts; adding a bot
  // mid-game would need to deal it a hand from a mid-game deck, which is out
  // of scope for Phase 1 (documented in the plan as a Phase 2 consideration).
  const auth = await assertHostGame(supabase, code, body.hostToken)
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const game = auth.game

  const gameType = parseGameType(game.game_type)
  if (!gameSupportsBots(gameType)) {
    return NextResponse.json({ error: `Bots aren't supported for ${game.game_type} yet` }, { status: 400 })
  }

  // Seat allocation — the "humans + bots" count must not equal max_players.
  // Spectators don't consume seats and are excluded, matching every other
  // seat-cap check in this route. The cast is safe because the bots-supported gate
  // above has already narrowed the game type to something lobbyMaxPlayersFromGame
  // understands.
  const limits = await fetchGamePlayerLimits(supabase)
  const maxPlayers = lobbyMaxPlayersFromGame(gameType as Parameters<typeof lobbyMaxPlayersFromGame>[0], game, limits)
  // The roster read includes spectators: they hold no seat, but the players_enforce_join_rules trigger
  // refuses a name any player in the game already uses, so the bot name must avoid theirs too.
  const readRoster = () =>
    supabase.from('players').select('id, name, is_bot, spectator, monopoly_token').eq('game_id', code)
  const { data: roster, error: seatedErr } = await readRoster()
  if (seatedErr) return NextResponse.json({ error: internalErrorMessage('bots', seatedErr) }, { status: 500 })
  const seated = (roster ?? []).filter((p) => !p.spectator)

  const currentCount = seated.length
  if (currentCount >= maxPlayers) {
    return NextResponse.json({ error: 'Room is already full — remove a player first' }, { status: 400 })
  }

  // It'd be weird to have 1 human + N bots, so enforce a soft "at least one
  // bot-less seat" rule: at most (max - 1) bots. A host who wants to play alone
  // has /play-solo/<game> for exactly that.
  const currentBots = seated.filter((p) => p.is_bot).length
  if (currentBots >= maxPlayers - 1) {
    return NextResponse.json({ error: 'At least one seat must be reserved for a human' }, { status: 400 })
  }

  // Phase 3 coin gate: first bot free, every subsequent bot costs
  // EXTRA_BOT_COST per bot per room (plan §"Inline (contextual)" and
  // §"Decisions" #6). The count+pricing+spend is delegated to the
  // add_extra_bot() RPC so it happens under one advisory lock; the
  // pre-RPC currentBots read is advisory only.
  //
  // Always resolve profileId when a session exists — the old
  // advisoryNeedsPayment optimization skipped the lookup when
  // currentBots=0, and a racing tab that committed its bot in between
  // then made the RPC RAISE (paid bot with no payer) which the outer
  // handler didn't catch and turned into a 500 (reviewer round 5
  // finding #1). Resolving up-front costs one cheap read and lets the
  // RPC decide the outcome cleanly. Guests still surface 401 — but
  // only when the RPC actually needs a payer.
  const profileId = await getProfileFromRequest(req).catch(() => null)
  if (currentBots >= 1 && !profileId) {
    return NextResponse.json({ error: 'Save your profile to buy extra bots' }, { status: 401 })
  }

  // A join that committed between the roster read and the RPC's insert can take the name just picked
  // (PJ002) or the Monopoly token just picked (unique index, 23505). The RPC rolls back whole (no charge),
  // so re-read the roster and derive EVERYTHING from it again (name and token) rather than leaving the
  // host at a dead end or resubmitting a stale value.
  let rpcResult: unknown
  let rpcErr: { code?: string; message: string } | null = null
  let botName = ''
  for (let attempt = 0; attempt < BOT_NAME_ATTEMPTS; attempt += 1) {
    let current = roster ?? []
    if (attempt > 0) {
      const { data: fresh } = await readRoster()
      current = fresh ?? current
    }
    botName = pickBotName(new Set(current.map((p) => p.name.toLowerCase())))
    // Monopoly requires each seated player to carry a token (car/hat/dog/…) so the board can render
    // their piece. Humans pick one in the join form; bots get the first unused token. If all are taken
    // (impossible given max 6 players) we fall through to null — the engine tolerates it.
    const monopolyToken =
      parseGameType(game.game_type) === 'monopoly'
        ? firstAvailableMonopolyToken(current.filter((p) => !p.spectator))
        : null
    const res = await supabase.rpc('add_extra_bot', {
      p_game_id: code,
      p_profile_id: profileId,
      p_name: botName,
      p_monopoly_token: monopolyToken,
      p_expected_price: body.expectedPriceCoins ?? 0,
      p_max_players: maxPlayers,
      p_extra_bot_cost: EXTRA_BOT_COST,
    })
    rpcResult = res.data
    rpcErr = res.error
    if (playerJoinRejection(rpcErr) !== 'name_taken' && !isTokenTaken(rpcErr)) break
  }
  if (rpcErr) {
    // The players_enforce_join_rules trigger is the authority on seats and names: a human join that
    // committed between this route's reads and the RPC's insert surfaces here, not as a 500.
    // The host ended the room after the checks above: the players BEFORE INSERT trigger refuses the seat (`game_finished`, raised
    // under the games row lock), so nothing was inserted or charged. A closed room is a conflict, as on /api/players.
    if (rpcErr.message?.startsWith('game_finished')) {
      return NextResponse.json({ error: 'This session has ended' }, { status: 409 })
    }
    const rejection = playerJoinRejection(rpcErr)
    if (rejection === 'lobby_full') {
      return NextResponse.json({ error: 'Room is already full — remove a player first' }, { status: 400 })
    }
    if (rejection === 'name_taken' || isTokenTaken(rpcErr)) {
      return NextResponse.json(
        { error: 'A player just joined and took that name or token — try again' },
        { status: 409 }
      )
    }
    return NextResponse.json({ error: internalErrorMessage('bots', rpcErr) }, { status: 500 })
  }

  const outcome =
    (rpcResult as {
      outcome?: string
      player_id?: string
      charged?: number
      new_balance?: number
      price?: number
    } | null) ?? {}

  if (outcome.outcome === 'needs_profile') {
    return NextResponse.json({ error: 'Save your profile to buy extra bots' }, { status: 401 })
  }
  if (outcome.outcome === 'price_mismatch') {
    return NextResponse.json(
      { error: 'Bot pricing changed while you were adding — try again', expectedPriceCoins: outcome.price ?? 0 },
      { status: 409 }
    )
  }
  if (outcome.outcome === 'seat_cap') {
    return NextResponse.json({ error: 'Room is already full — remove a player first' }, { status: 400 })
  }
  if (outcome.outcome === 'bot_cap') {
    return NextResponse.json({ error: 'At least one seat must be reserved for a human' }, { status: 400 })
  }
  if (outcome.outcome === 'insufficient_funds') {
    return NextResponse.json(
      { error: `Not enough coins — ${outcome.price ?? EXTRA_BOT_COST} coins needed to add an extra bot.` },
      { status: 402 }
    )
  }
  if (outcome.outcome !== 'ok' || !outcome.player_id) {
    return NextResponse.json({ error: 'Could not add a bot' }, { status: 500 })
  }

  return NextResponse.json({
    ok: true,
    player: { id: outcome.player_id, name: botName, is_bot: true },
    charged: outcome.charged ?? 0,
    newBalance: outcome.new_balance ?? null,
  })
}

const removeSchema = z.object({ hostToken: z.string().min(1), playerId: z.string().uuid() })

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code: raw } = await params
  const { data: body, error: bodyError } = await parseJsonBody(req, removeSchema)
  if (bodyError) return bodyError

  const supabase = getSupabaseAdmin()
  const code = raw.toUpperCase()

  // Removing a bot is allowed in the lobby (obvious) AND in an active game
  // (a human joining a full-of-bots room evicts one — that path uses this
  // same authorization surface). Uses the "player-remove" host auth which
  // permits both statuses.
  const auth = await assertHostPlayerRemove(supabase, code, body.hostToken)
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const { data: target, error: readErr } = await supabase
    .from('players')
    .select('id, is_bot, game_id')
    .eq('id', body.playerId)
    .eq('game_id', code)
    .maybeSingle()
  if (readErr) return NextResponse.json({ error: internalErrorMessage('bots', readErr) }, { status: 500 })
  if (!target) return NextResponse.json({ error: 'Player not found' }, { status: 404 })
  if (!target.is_bot) {
    return NextResponse.json({ error: 'Not a bot — use the player-remove endpoint' }, { status: 400 })
  }

  const { error } = await supabase.from('players').delete().eq('id', body.playerId).eq('game_id', code)
  if (error) return NextResponse.json({ error: internalErrorMessage('bots', error) }, { status: 500 })
  return NextResponse.json({ ok: true })
}
