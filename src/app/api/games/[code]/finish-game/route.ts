import { NextRequest, NextResponse } from 'next/server'
import { internalErrorMessage } from '@/lib/api-errors'
import { finishMonopolyGameEarly } from '@/lib/monopoly'
import { finishAnonymousRoomSession, finishSecretMessageBoard } from '@/lib/anonymous-messages'
import { finishCodewordsGame } from '@/lib/codewords'
import { finishScrabbleGameEarly } from '@/lib/scrabble'
import { finishWordRushGameEarly } from '@/lib/word-rush-server'
import { finishMafiaGameEarly } from '@/lib/mafia'
import { finishTrollRunGameEarly } from '@/lib/troll-run'
import { markGameFinished } from '@/lib/game-finish'
import { resolveWinners } from '@/lib/trophies/outcome'
import { awardTournamentPlacements } from '@/lib/tournament-scoring'
import {
  parseGameType,
  isAnonymousMessagesGame,
  isSecretMessageGame,
  isCodewordsGame,
  isMonopolyGame,
  isScrabbleGame,
  isWordRushGame,
  isMafiaGame,
  isTrollRunGame,
  isUnoGame,
} from '@/lib/game-types'
import { hostActionSchema } from '@/lib/validation'
import { getSupabaseAdmin } from '@/lib/supabase-admin'
import { parseJsonBody } from '@/lib/parse-body'
import { assertHostWith } from '@/lib/game-admin'
import { withGameNotification } from '@/lib/push-route'

async function handlePost(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params
  const { data, error: bodyError } = await parseJsonBody(req, hostActionSchema)
  if (bodyError) return bodyError

  const { hostToken } = data
  const gameId = code.toUpperCase()

  const admin = getSupabaseAdmin()

  const auth = await assertHostWith(admin, gameId, hostToken, {
    allowedStatuses: ['active', 'waiting'],
    statusError: 'Game already ended',
  })
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const game = auth.game

  const gameType = parseGameType(game.game_type)
  const inLobby = game.status === 'waiting'
  const now = new Date().toISOString()

  const { error: roundError } = await admin
    .from('rounds')
    .update({ status: 'finished', ended_at: now })
    .eq('game_id', gameId)
    .eq('status', 'active')

  if (roundError)
    return NextResponse.json({ error: internalErrorMessage('games/code/finish-game', roundError) }, { status: 500 })

  if (isAnonymousMessagesGame(gameType)) {
    const { error, cleanupError } = await finishAnonymousRoomSession(admin, gameId)
    if (error) return NextResponse.json({ error }, { status: 500 })
    // The game IS finished; only the post-finish data wipe failed. Reporting that as a
    // 500 tells the host their finish failed and invites a retry that can only 400
    // ("Game already ended"), so log it instead — it needs an operator, not the host.
    if (cleanupError) console.error(`games/code/finish-game: session cleanup failed for ${gameId}`, cleanupError)
    return NextResponse.json({ success: true })
  }

  if (isSecretMessageGame(gameType)) {
    const { error, cleanupError } = await finishSecretMessageBoard(admin, gameId)
    if (error) return NextResponse.json({ error }, { status: 500 })
    if (cleanupError) console.error(`games/code/finish-game: inbox cleanup failed for ${gameId}`, cleanupError)
    return NextResponse.json({ success: true })
  }

  if (isCodewordsGame(gameType)) {
    const { error, cleanupError } = await finishCodewordsGame(admin, gameId)
    if (error) return NextResponse.json({ error }, { status: 500 })
    if (cleanupError) console.error(`games/code/finish-game: chat cleanup failed for ${gameId}`, cleanupError)
    return NextResponse.json({ success: true })
  }

  if (isMonopolyGame(gameType) && !inLobby) {
    const { error } = await finishMonopolyGameEarly(admin, gameId)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  // Scrabble finalizes its own session (tally scores + pick a winner) when ended
  // mid-game. In the lobby there's no session yet, so fall through to markGameFinished.
  if (isScrabbleGame(gameType) && !inLobby) {
    const { error } = await finishScrabbleGameEarly(admin, gameId)
    if (error) return NextResponse.json({ error }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  if (isWordRushGame(gameType) && !inLobby) {
    const { error } = await finishWordRushGameEarly(admin, gameId)
    if (error) return NextResponse.json({ error }, { status: 500 })
  }

  // Resolves mafia_sessions.phase to 'game_over' (with whichever team already controls the
  // game, if any) before the generic markGameFinished below flips games.status — otherwise
  // the finished screen shows no winning team and only already-dead players' roles reveal.
  if (isMafiaGame(gameType) && !inLobby) {
    const { error } = await finishMafiaGameEarly(admin, gameId)
    if (error) return NextResponse.json({ error }, { status: 500 })
  }

  if (isTrollRunGame(gameType) && !inLobby) {
    const { error } = await finishTrollRunGameEarly(admin, gameId)
    if (error) return NextResponse.json({ error }, { status: 500 })
  }

  // Save snapshot for rematch history
  const [votesRes, participantsRes, snapshotCountRes] = await Promise.all([
    admin.from('votes').select('*').eq('game_id', gameId),
    admin.from('participants').select('*').eq('game_id', gameId),
    admin
      .from('game_snapshots')
      .select('session_number')
      .eq('game_id', gameId)
      .order('session_number', { ascending: false })
      .limit(1),
  ])

  const snapshotVotes = votesRes.data ?? []
  const snapshotParticipants = participantsRes.data ?? []
  const lastSession = snapshotCountRes.data?.[0]?.session_number ?? 0

  // Resolve winners before the snapshot so per-session winner names survive play-again resets.
  const isUno = isUnoGame(gameType) && !inLobby
  // True when the last resolution saw winner ids it could not verify (the generation lookup itself failed). That is
  // neither a confirmed generation mismatch nor a confirmed "no winner", so it must not read as "no winner decided".
  let winnerUnverified = false
  const resolveWinnerNames = async (): Promise<string[]> => {
    winnerUnverified = false
    try {
      const winnerIds = await resolveWinners(admin, gameId, gameType)
      if (winnerIds && winnerIds.length > 0) {
        // `resolveWinners` reads the CURRENT UNO session by game id, not by round. If round B finished while this request
        // (which observed round A) was reading, the ids are B's: keep them only when the round generation is still the
        // one this request observed after the read (generations only move forward, so an unchanged generation after
        // the read means the read happened inside it).
        if (isUno) {
          const { data: gen, error: genError } = await admin
            .from('games')
            .select('session_started_at, sessions_played')
            .eq('id', gameId)
            .maybeSingle()
          if (genError) {
            console.error(`finish-game: winner generation check failed for ${gameId}`, genError)
            winnerUnverified = true
            return []
          }
          if (
            !gen ||
            gen.session_started_at !== (game.session_started_at ?? null) ||
            gen.sessions_played !== game.sessions_played
          )
            return []
        }
        const { data: nameRows } = await admin.from('players').select('id, name').in('id', winnerIds)
        if (nameRows) return nameRows.map((r) => r.name as string)
      }
    } catch {
      // Best-effort — don't block game finish
    }
    return []
  }
  let winnerNames = await resolveWinnerNames()

  // A UNO snapshot is keyed by the round generation this request read (`sessions_played`), never by the latest snapshot
  // visible at write time: a delayed insert after Play Again must not collide with the next round's `lastSession + 1`.
  // It is also written idempotently (skipped when this round already has a row), so the CAS winner and a losing host
  // request that sees the round's natural finish cannot add it twice.
  // ACCEPTED LIMIT: `game_snapshots` has no unique (game_id, session_number) index and this slice adds no schema, so the
  // idempotence is check-then-insert, not atomic. The only duplicate window is two requests for the SAME round that both
  // run the existence select before either insert commits (the CAS winner racing a losing request that rereads the finished
  // round, or two such losers); both then insert and history lists that round twice. A unique index plus ON CONFLICT DO
  // NOTHING would close it and is left to a separate migration.
  // A snapshot written here carries `snapshot_data.unoRound` (the generation key). Rows without it are legacy ordinal rows
  // (`lastSession + 1`): the same number can later belong to a different round after Play Again, so only a row carrying
  // this round's marker proves the round was saved.
  const unoRound = game.sessions_played ?? 1
  // `sessions_played` alone is not a round identity: Start gives every round a new `session_started_at` without advancing it,
  // and delayed Play Again writes can reuse the counter. The marker therefore also carries the start instant this request
  // observed, and the existence predicate matches both, so only a duplicate finish of the SAME observed round is suppressed.
  const unoStartedAt = game.session_started_at ?? null
  const saveSnapshot = async (idempotent = false) => {
    if (snapshotVotes.length === 0 && winnerNames.length === 0) return
    if (idempotent) {
      const existingQuery = admin
        .from('game_snapshots')
        .select('id')
        .eq('game_id', gameId)
        .eq('session_number', unoRound)
        .eq('snapshot_data->>unoRound', String(unoRound))
      const { data: existing, error: existingErr } = await (
        unoStartedAt === null
          ? existingQuery.is('snapshot_data->>unoStartedAt', null)
          : existingQuery.eq('snapshot_data->>unoStartedAt', unoStartedAt)
      ).limit(1)
      if (existingErr) console.error('Failed to check game snapshot:', existingErr.message)
      if (existing && existing.length > 0) return
    }
    const { error: snapErr } = await admin.from('game_snapshots').insert({
      game_id: gameId,
      session_number: idempotent ? unoRound : lastSession + 1,
      snapshot_data: {
        votes: snapshotVotes,
        participants: snapshotParticipants,
        gameType: game.game_type,
        winnerNames,
        ...(idempotent ? { unoRound, unoStartedAt } : {}),
      },
    })
    if (snapErr) console.error('Failed to save game snapshot:', snapErr.message)
  }
  // An ACTIVE UNO round's snapshot is written only by the request that WINS the round-bound claim below (two host requests, or a
  // host request and a natural finish, would otherwise each insert the round's snapshot and profile history would list it twice).
  if (!isUno) await saveSnapshot()

  // Word Rush's Play Again deletes the rows the post-finish bookkeeping reads, so the host's finish takes
  // the same durable lease as every other Word Rush finish (see markGameFinished's `trackBookkeeping`).
  // A UNO move can finish the round (publishing its own finished_at and bookkeeping marker, atomically) between the status
  // check above and this write, so the host's finish on an ACTIVE UNO round is a compare-and-set on `active` AND on the
  // `session_started_at` it read (Play Again + Start give round B a new one), so it never replaces that finish identity
  // nor finishes a newer round. The lobby finish stays the plain write as on `dev` (Start vs a lobby finish is the
  // round-generation fence of the F1 slice, see the PR's "Accepted limits").
  const { error, won } = await markGameFinished(admin, gameId, now, {
    trackBookkeeping: isWordRushGame(gameType),
    ...(isUno ? { onlyIfActive: true, onlySessionStartedAt: game.session_started_at ?? null } : {}),
  })
  if (error) return NextResponse.json({ error: internalErrorMessage('games/code/finish-game', error) }, { status: 500 })

  // A lost UNO compare-and-set is not this request's game end: answer from the row as it is now, with a non-2xx status so
  // `withGameNotification` sends no `game_ended`, and skip every finish side effect below. The same round already finished
  // (a natural finish) is the "already ended" answer; a room that moved on (started, or Play Again reopened it) is a conflict.
  if (isUno && !won) {
    const { data: current, error: nowError } = await admin
      .from('games')
      .select('status, session_started_at, sessions_played')
      .eq('id', gameId)
      .maybeSingle()
    if (nowError)
      return NextResponse.json({ error: internalErrorMessage('games/code/finish-game', nowError) }, { status: 500 })
    const sameRound =
      !!current &&
      current.status === 'finished' &&
      current.session_started_at === game.session_started_at &&
      current.sessions_played === game.sessions_played
    if (sameRound) {
      // The round's natural finish won the race and writes no snapshot. The winner read above may predate its publish
      // (a null read just before the last-card play committed), so reread it now that the round is confirmed finished.
      if (winnerNames.length === 0) winnerNames = await resolveWinnerNames()
      await saveSnapshot(true)
      return NextResponse.json({ error: 'Game already ended' }, { status: 400 })
    }
    // Play Again (or a later round) won the reread. A winner this request already resolved is round A's published result and
    // Play Again clears A's UNO session, so persist it under A's round key before answering; round B's row is untouched.
    if (winnerNames.length > 0) await saveSnapshot(true)
    return NextResponse.json({ error: 'Game state changed, please refresh' }, { status: 409 })
  }

  // This request owns the round now (the compare-and-set held), so a winner it could not verify earlier is read again under that
  // guard before the snapshot is saved.
  if (isUno && winnerUnverified && winnerNames.length === 0) winnerNames = await resolveWinnerNames()

  if (isUno) await saveSnapshot(true)

  // Host force-ended without a natural winner → tag as an aborted finish so the
  // trophy/coin pass skips "play N games" / streak / first-mode credit. A game
  // the host ended AFTER a winner was decided keeps result_reason NULL (natural
  // finish) so those credits still apply. See ABORT_REASONS in
  // src/lib/trophies/award.ts. Best-effort.
  // A tracked finish that lost the flip means another request already finished the game (e.g. a round
  // finalizer, naturally): it is not ours to label as host-ended.
  // A winner that stayed unverified (the lookup kept failing) is not evidence of "no winner": leave the reason unstamped.
  if (winnerNames.length === 0 && won && !winnerUnverified) {
    // A UNO claim is bound to the round it won (generation AND start instant): if Play Again + Start published round B while
    // this request was still resolving the winner, the reason must not land on B (a later natural finish would then read as
    // aborted for trophy/streak credit). An unchanged host-ended round still matches and receives it.
    let reasonUpdate = admin
      .from('games')
      .update({ result_reason: 'host_ended' })
      .eq('id', gameId)
      .is('result_reason', null)
    if (isUno) {
      reasonUpdate =
        game.sessions_played == null
          ? reasonUpdate.is('sessions_played', null)
          : reasonUpdate.eq('sessions_played', game.sessions_played)
      reasonUpdate =
        game.session_started_at == null
          ? reasonUpdate.is('session_started_at', null)
          : reasonUpdate.eq('session_started_at', game.session_started_at)
    }
    const { error: reasonError } = await reasonUpdate
    if (reasonError) console.error(`finish-game: result_reason update failed for ${gameId}`, reasonError)
  }

  try {
    await awardTournamentPlacements(admin, gameId)
  } catch {
    // Tournament scoring is best-effort — never block game finish
  }

  return NextResponse.json({ success: true })
}

// A UNO host request can save round A's snapshot after a terminal leave already published A's finish, so Play Again and Start
// may open round B before this response returns. The push is evaluated when it runs: "Game over" is dropped unless the room is
// still finished. The snapshot and the 200 are unaffected.
async function stillFinished(code: string): Promise<boolean> {
  const { data, error } = await getSupabaseAdmin().from('games').select('status').eq('id', code).maybeSingle()
  // An unverifiable room still drops the push, but the failure is logged so it reads differently from a deliberate drop.
  if (error) console.error(`finish-game: game_ended status check failed for ${code}`, error)
  return data?.status === 'finished'
}

export const POST = withGameNotification('game_ended', handlePost, stillFinished)
