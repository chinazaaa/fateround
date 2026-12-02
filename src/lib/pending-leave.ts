import type { SupabaseClient } from '@supabase/supabase-js'
import { internalErrorMessage } from '@/lib/api-errors'
import { completePendingRummyRemoval } from '@/lib/rummy'
import { BOOKKEEPING_PENDING_ERROR, recoverOwedBookkeeping } from '@/lib/finish-session'
import {
  isCheckersGame,
  isChessGame,
  isDraughts10Game,
  isRummyGame,
  isUnoGame,
  isWhotGame,
  parseGameType,
} from '@/lib/game-types'

/**
 * A forfeiting leave commits the finished session (and the games row) BEFORE the leaver's seat is
 * deleted. If that delete then fails, the DELETE players route answered the repeat leave "retained"
 * because the game is finished, so the seat stayed for good. This finishes such a cleanup.
 *
 * Nothing new is stored: every engine's leave claim leaves an unambiguous trace in the session it
 * already writes (see each branch), which never matches a legitimate finisher (a winner, or a loser
 * who resigned / went out and is meant to stay on the results screen). Returns null when nothing is
 * pending, so the caller keeps the finished-game "retained" behaviour.
 */
export type PendingLeaveResult = { error: string; status: number } | { error: null }

type Failure = { error: string; status: number }

const fail = (scope: string, error: { message?: string }): Failure => ({
  error: internalErrorMessage(scope, error),
  status: 500,
})

export async function completePendingFinishedLeave(
  supabase: SupabaseClient,
  gameTypeRaw: string | null | undefined,
  gameId: string,
  playerId: string,
  playerName: string,
  /** The finish time of the finished round the caller's request was authorized against (`games.finished_at` as it read it). */
  observedFinishedAt?: string | null
): Promise<PendingLeaveResult | null> {
  const gameType = parseGameType(gameTypeRaw ?? undefined)

  if (isRummyGame(gameType)) {
    const res = await completePendingRummyRemoval(supabase, gameId, playerId, playerName)
    if (!res) return null
    return res.error ? { error: res.error, status: res.conflict ? 409 : 500 } : { error: null }
  }

  if (isWhotGame(gameType)) return completePendingWhotLeave(supabase, gameId, playerId)
  if (isUnoGame(gameType)) return completePendingUnoLeave(supabase, gameId, playerId, observedFinishedAt ?? null)

  if (isChessGame(gameType)) {
    return completePendingForfeit(supabase, 'chess_sessions', ['player_white_id', 'player_black_id'], {
      gameId,
      playerId,
      playerName,
      scope: 'chess',
    })
  }
  if (isCheckersGame(gameType)) {
    return completePendingForfeit(supabase, 'checkers_sessions', ['player_red_id', 'player_black_id'], {
      gameId,
      playerId,
      playerName,
      scope: 'checkers',
    })
  }
  if (isDraughts10Game(gameType)) {
    return completePendingForfeit(supabase, 'checkers10_sessions', ['player_red_id', 'player_black_id'], {
      gameId,
      playerId,
      playerName,
      scope: 'draughts10',
    })
  }
  return null
}

/**
 * Whot: a leave removes the player from turn_order and the finish claim keeps everyone who went out
 * (finish_order) in turn_order, so a seated, non-spectating player who is in neither list can only
 * have left. Winners/finishers stay in one of the two lists and keep their rows.
 */
async function completePendingWhotLeave(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string
): Promise<PendingLeaveResult | null> {
  const { data: session, error: sessionError } = await supabase
    .from('whot_sessions')
    .select('turn_order, finish_order')
    .eq('game_id', gameId)
    .maybeSingle()
  if (sessionError) return fail('whot', sessionError)
  if (!session) return null
  const s = session as { turn_order?: string[] | null; finish_order?: string[] | null }
  if ((s.turn_order ?? []).includes(playerId) || (s.finish_order ?? []).includes(playerId)) return null

  const { data: seat, error: seatError } = await supabase
    .from('players')
    .select('id, spectator')
    .eq('id', playerId)
    .eq('game_id', gameId)
    .maybeSingle()
  if (seatError) return fail('whot', seatError)
  if (!seat || (seat as { spectator?: boolean | null }).spectator === true) return null

  const { error: handError } = await supabase
    .from('whot_player_hands')
    .delete()
    .eq('game_id', gameId)
    .eq('player_id', playerId)
  if (handError) return fail('whot', handError)
  const { error } = await supabase.from('players').delete().eq('id', playerId).eq('game_id', gameId)
  return error ? fail('whot', error) : { error: null }
}

/**
 * Heads-up engines (chess / checkers / draughts10): the forfeit write is the only place that
 * stores "<name> left — <winner> wins!" as the status message with the leaver as the non-winner.
 * A resignation or a normal result writes a different message, so a loser who resigned keeps
 * their seat on the results screen.
 */
async function completePendingForfeit(
  supabase: SupabaseClient,
  table: string,
  seatColumns: string[],
  ctx: { gameId: string; playerId: string; playerName: string; scope: string }
): Promise<PendingLeaveResult | null> {
  const { data, error: sessionError } = await supabase.from(table).select('*').eq('game_id', ctx.gameId).maybeSingle()
  if (sessionError) return fail(ctx.scope, sessionError)
  const s = data as Record<string, unknown> | null
  if (!s || s.status !== 'finished') return null
  if (!seatColumns.some((col) => s[col] === ctx.playerId)) return null
  if (s.winner_player_id === ctx.playerId || s.is_draw === true) return null
  if (typeof s.status_message !== 'string' || !s.status_message.startsWith(`${ctx.playerName} left — `)) return null

  // The session keeps naming the leaver after the seat is gone, so confirm the seat still exists.
  const { data: seat, error: seatError } = await supabase
    .from('players')
    .select('id')
    .eq('id', ctx.playerId)
    .eq('game_id', ctx.gameId)
    .maybeSingle()
  if (seatError) return fail(ctx.scope, seatError)
  if (!seat) return null

  const { error } = await supabase.from('players').delete().eq('id', ctx.playerId).eq('game_id', ctx.gameId)
  return error ? fail(ctx.scope, error) : { error: null }
}

/**
 * Uno Team-Up: a leave keeps the leaver's seat in turn_order and COMMITS the departure as membership in left_player_ids
 * before it deletes the rows. `complete_uno_departure` finishes a failed cleanup in one transaction that re-checks, under
 * the games / session locks, that the marked departure still belongs to the finished round (a rematch replaces the
 * session, so it never deletes a new round's rows). Unmarked seats (finishers, winners) stay retained (`none` -> null).
 */
async function completePendingUnoLeave(
  supabase: SupabaseClient,
  gameId: string,
  playerId: string,
  observedFinishedAt: string | null
): Promise<PendingLeaveResult | null> {
  // The finish identity the request observed travels with the call: the database compares it with the locked games row and
  // answers `not_published` (409) when another round has finished since, instead of deciding from that round's seat.
  const call = () =>
    supabase.rpc('complete_uno_departure', {
      p_game_id: gameId,
      p_player_id: playerId,
      p_observed_finished_at: observedFinishedAt,
    })
  let { data, error } = await call()
  if (error) return fail('uno', error)
  // The finished round's post-finish bookkeeping still reads this seat's rows: run it and try once more. If it is still owed
  // the repeat leave is answered retryably (the seat and its rows stay).
  if ((data as { status?: string } | null)?.status === 'bookkeeping_pending') {
    const recovered = await recoverOwedBookkeeping(supabase, gameId)
    if (recovered.state === 'error') return fail('uno', { message: recovered.error })
    ;({ data, error } = await call())
    if (error) return fail('uno', error)
    if ((data as { status?: string } | null)?.status === 'bookkeeping_pending') {
      return { error: BOOKKEEPING_PENDING_ERROR, status: 409 }
    }
  }
  const status = (data as { status?: string } | null)?.status
  // the game itself is gone: there is no seat to report as retained (and nothing to unsubscribe)
  if (status === 'none' && (data as { reason?: string } | null)?.reason === 'game_missing')
    return { error: 'Game not found', status: 404 }
  // `already_removed`: a concurrent repeat leave completed this marked departure first: the seat is gone, which is what the caller wanted
  if (status === 'completed' || status === 'already_removed') return { error: null }
  // The round this request saw as published was replaced or reopened (a rematch started): its result is not what the caller's
  // snapshot says, so the seat is NOT reported as retained (and nothing is unsubscribed): the caller retries on a fresh read.
  if (status === 'not_published') return { error: 'The game changed — please try again.', status: 409 }
  return null
}
