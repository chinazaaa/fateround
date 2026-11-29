import { NextRequest, NextResponse } from 'next/server'
import { internalErrorMessage } from '@/lib/api-errors'
import { getSupabaseAnon } from '@/lib/supabase-anon'
import { createParticipantSchema, updateParticipantSchema, deleteParticipantSchema } from '@/lib/validation'
import { parseJsonBody } from '@/lib/parse-body'
import { normalizeGender, type ParticipantInput } from '@/lib/participants'
import { isMostLikelyTo, isWordRushGame, parseGameType } from '@/lib/game-types'
import { PARTICIPANT_AMBIGUOUS_MESSAGE } from '@/lib/codewords'
import { leaveWordRushPlayer } from '@/lib/word-rush-server'
import { assertHostGame, deleteJoinerPair } from '@/lib/game-admin'
import { getSupabaseAdmin } from '@/lib/supabase-admin'

const supabase = getSupabaseAnon()

function parseIncomingParticipants(
  rawName: unknown,
  rawGender: unknown,
  rawList: unknown
): ParticipantInput[] | { error: string } {
  if (Array.isArray(rawList)) {
    const parsed: ParticipantInput[] = []
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue
      const name = String((item as { name?: string }).name ?? '').trim()
      const gender = normalizeGender(String((item as { gender?: string }).gender ?? ''))
      if (name && gender) parsed.push({ name, gender })
    }
    if (parsed.length === 0) return { error: 'Add at least one valid name and gender' }
    return parsed
  }

  const name = String(rawName ?? '').trim()
  const gender = normalizeGender(String(rawGender ?? ''))
  if (!name) return { error: 'Name is required' }
  if (!gender) return { error: 'Gender must be male or female' }
  return [{ name, gender }]
}

export async function POST(req: NextRequest) {
  const { data: body, error: bodyError } = await parseJsonBody(req, createParticipantSchema)
  if (bodyError) return bodyError

  const { gameCode, hostToken, name, gender, participants: rawList } = body

  const auth = await assertHostGame(getSupabaseAdmin(), gameCode, hostToken)
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })

  if ((auth.game!.participant_mode ?? 'import') !== 'import') {
    return NextResponse.json({ error: 'Names are added when players join in this game mode' }, { status: 400 })
  }

  const incoming = parseIncomingParticipants(name, gender, rawList)
  if ('error' in incoming) {
    return NextResponse.json({ error: incoming.error }, { status: 400 })
  }

  const { data: existing } = await supabase.from('participants').select('name').eq('game_id', auth.id)

  const existingNames = new Set((existing ?? []).map((p) => p.name.toLowerCase()))
  for (const p of incoming) {
    const key = p.name.toLowerCase()
    if (existingNames.has(key)) {
      return NextResponse.json({ error: `"${p.name}" is already on the list` }, { status: 400 })
    }
    existingNames.add(key)
  }

  const { data: lastRow } = await supabase
    .from('participants')
    .select('display_order')
    .eq('game_id', auth.id)
    .order('display_order', { ascending: false })
    .limit(1)
    .maybeSingle()

  let displayOrder = (lastRow?.display_order ?? -1) + 1
  const rows = incoming.map((p) => ({
    game_id: auth.id,
    name: p.name,
    gender: p.gender,
    display_order: displayOrder++,
  }))

  const admin = getSupabaseAdmin()
  const { data: created, error } = await admin.from('participants').insert(rows).select()
  if (error) return NextResponse.json({ error: internalErrorMessage('participants', error) }, { status: 500 })

  return NextResponse.json({ participants: created })
}

export async function PATCH(req: NextRequest) {
  const { data: body, error: bodyError } = await parseJsonBody(req, updateParticipantSchema)
  if (bodyError) return bodyError

  const { gameCode, hostToken, participantId, name: rawName, gender: rawGender, inMltPoll: rawInMltPoll } = body

  const auth = await assertHostGame(getSupabaseAdmin(), gameCode, hostToken)
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const { data: participant } = await supabase
    .from('participants')
    .select('*')
    .eq('id', participantId)
    .eq('game_id', auth.id)
    .maybeSingle()

  if (!participant) return NextResponse.json({ error: 'Participant not found' }, { status: 404 })

  const updates: { name?: string; gender?: 'male' | 'female'; in_mlt_poll?: boolean } = {}

  if (rawName !== undefined) {
    const name = String(rawName).trim()
    if (!name) return NextResponse.json({ error: 'Name cannot be empty' }, { status: 400 })

    const { data: nameClash } = await supabase
      .from('participants')
      .select('id')
      .eq('game_id', auth.id)
      .ilike('name', name)
      .neq('id', participantId)
      .maybeSingle()

    if (nameClash) {
      return NextResponse.json({ error: 'That name is already on the list' }, { status: 400 })
    }
    updates.name = name
  }

  if (rawGender !== undefined) {
    const gender = normalizeGender(String(rawGender))
    if (!gender) return NextResponse.json({ error: 'Gender must be male or female' }, { status: 400 })
    updates.gender = gender
  }

  if (rawInMltPoll !== undefined) {
    if (!isMostLikelyTo(auth.game!.game_type) || auth.game!.participant_mode !== 'import') {
      return NextResponse.json(
        { error: 'Poll placement only applies to imported Most Likely To lists' },
        { status: 400 }
      )
    }
    updates.in_mlt_poll = Boolean(rawInMltPoll)
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
  }

  const { data: updated, error } = await getSupabaseAdmin()
    .from('participants')
    .update(updates)
    .eq('id', participantId)
    .select()
    .single()

  if (error) return NextResponse.json({ error: internalErrorMessage('participants', error) }, { status: 500 })

  if (auth.game!.participant_mode === 'joiners') {
    const { data: player } = await supabase
      .from('players')
      .select('id, name, gender')
      .eq('game_id', auth.id)
      .eq('name', participant.name)
      .maybeSingle()

    if (player) {
      const playerUpdates: { name?: string; gender?: string } = {}
      if (updates.name) playerUpdates.name = updates.name
      if (updates.gender && player.gender !== 'both') playerUpdates.gender = updates.gender
      if (Object.keys(playerUpdates).length > 0) {
        await getSupabaseAdmin().from('players').update(playerUpdates).eq('id', player.id)
      }
    }
  }

  return NextResponse.json({ participant: updated })
}

export async function DELETE(req: NextRequest) {
  const { data: body, error: bodyError } = await parseJsonBody(req, deleteParticipantSchema)
  if (bodyError) return bodyError

  const { gameCode, hostToken, participantId } = body

  const auth = await assertHostGame(getSupabaseAdmin(), gameCode, hostToken)
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const { data: participant } = await supabase
    .from('participants')
    .select('*')
    .eq('id', participantId)
    .eq('game_id', auth.id)
    .maybeSingle()

  if (!participant) return NextResponse.json({ error: 'Participant not found' }, { status: 404 })

  if (auth.game!.participant_mode === 'joiners') {
    // The seat is found by its LINK (participant_id): the names of a seat and its participant can diverge (a rename that
    // updated one of them only), and a name lookup would then miss the seat and delete just the participant. Only a seat with
    // no link at all is matched by name.
    const { data: byLink, error: byLinkError } = await supabase
      .from('players')
      .select('id, name')
      .eq('game_id', auth.id)
      .eq('participant_id', participant.id)
      .maybeSingle()
    // A failed lookup is NOT "no seat": the participant-only delete below would then leave a seat behind and report success.
    if (byLinkError) {
      return NextResponse.json({ error: internalErrorMessage('participants', byLinkError) }, { status: 500 })
    }
    const { data: linkedPlayer, error: byNameError } = byLink
      ? { data: byLink, error: null }
      : await supabase
          .from('players')
          .select('id, name')
          .eq('game_id', auth.id)
          .eq('name', participant.name)
          .is('participant_id', null)
          .maybeSingle()
    if (byNameError) {
      return NextResponse.json({ error: internalErrorMessage('participants', byNameError) }, { status: 500 })
    }

    if (linkedPlayer) {
      // Word Rush: the seat of a player who is leaving (or has left) belongs to word_rush_remove_player, which decides under the
      // games row lock whether the seat goes now or waits for what the leave owes, and settles a departed host's handoff in the
      // transaction that deletes it. A plain delete from here could race that (and a failed read could not tell), so the host's
      // removal IS a leave: one database function, the participant row goes with the seat.
      if (isWordRushGame(parseGameType(auth.game!.game_type))) {
        // The HOST's own seat is not an ordinary participant: its removal is a host leave (host-alone finish / handoff), which this
        // endpoint does not perform. The host leaves through the leave endpoint; another host is made first.
        if ((auth.game as { host_player_id?: string | null }).host_player_id === linkedPlayer.id) {
          return NextResponse.json(
            { error: 'The host cannot be removed here — hand the game to someone else first' },
            { status: 409 }
          )
        }
        const left = await leaveWordRushPlayer(getSupabaseAdmin(), auth.id, linkedPlayer.id, { lobbyOnly: true })
        switch (left.status) {
          case 'deleted':
          case 'pending':
            return NextResponse.json({ success: true, ...(left.status === 'pending' ? { pending: true } : {}) })
          case 'participant_ambiguous':
            return NextResponse.json({ error: PARTICIPANT_AMBIGUOUS_MESSAGE }, { status: 409 })
          case 'game_started':
            // The same conflict every other game type answers once the game has started (decided in the database, under the lock).
            return NextResponse.json({ error: 'Game has already started' }, { status: 409 })
          case 'session_changed':
          case 'game_finished':
          case 'host_ended':
            return NextResponse.json({ error: 'The game has finished' }, { status: 409 })
          default:
            return NextResponse.json({ error: left.error }, { status: 500 })
        }
      }
      // The participant the host asked for goes by its id (never by the seat's name, which may have diverged).
      const pair = await deleteJoinerPair(getSupabaseAdmin(), auth.id, linkedPlayer, participant.id)
      if (pair.error === 'Game has already started' || pair.conflict) {
        return NextResponse.json({ error: pair.error }, { status: 409 })
      }
      if (pair.error) {
        return NextResponse.json({ error: internalErrorMessage('participants', pair.error) }, { status: 500 })
      }
      return NextResponse.json({ success: true })
    }
  }

  const { error } = await getSupabaseAdmin().from('participants').delete().eq('id', participantId)
  if (error) return NextResponse.json({ error: internalErrorMessage('participants', error) }, { status: 500 })

  return NextResponse.json({ success: true })
}
