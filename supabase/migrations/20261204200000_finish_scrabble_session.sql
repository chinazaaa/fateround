-- Finishing a Scrabble (Word Tiles) round in ONE transaction.
--
-- A finish used to be several separate statements issued by the app (claim the session row, write the mover's rack / clock, write
-- every player's final score, flip games.status), each of which could be overtaken between two of them: a round published before its
-- scores landed, a host "end game" reporting success while the round was still running, a games flip that failed after the session
-- was saved finished and never got repaired. None of those windows exists when the whole step is one transaction under a lock, so
-- this function is that transaction. The app still computes the winner / tie / final scores in memory exactly as before and passes
-- them as a payload; the function only VALIDATES the state-dependent parts and APPLIES it.
--
-- finish_scrabble_session() takes FOR UPDATE on the games row, then the scrabble_sessions row, then the round's scrabble_player_state
-- rows in id order (games -> session -> state), and decides against the CURRENT rows:
--   * `p_round` (optional) names the round the caller decided about ({session_started_at, sessions_played, game_duration_seconds}); a
--     mismatch with the games row under the lock -> `lost` with reason `round`, so an expiry decided from a snapshot can never finish
--     a LATER round after a rematch, or one whose time limit was extended.
--   * session already `finished`, or `updated_at` differs from the caller's expected value -> `lost` (the compare-and-swap, inside the
--     function). A finished round is never re-tallied or rewritten.
--   * a `waiting` game has no live round -> `invalid` (`game_waiting`); a game that is no longer active (Admin End) accepts only the
--     bare finalization of its session, a gameplay finish is `lost` (`game_ended`).
--   * otherwise, atomically: the session patch AND the final phase (in the SAME update, so a realtime subscriber never sees the final
--     board as a running round), the player state writes (final scores, the mover's rack / clock), the completion of an interrupted
--     departure (the state rows of seats outside the round's rotation are deleted), and the games-row flip (status finished,
--     finished_at, and the durable finish_bookkeeping marker owed by exactly this finish) -> `finished`.
--   * refused as `invalid` with a `reason`, nothing written: an unknown or protected patch column, a patch that changes the rotation,
--     a winner who is not a seat of this round, a state write for a player without a state row in this game (or outside the
--     rotation), a total tile count that changes.
-- jsonb outcome: { status: finished | lost | invalid, games_flipped: bool, finished_at?, reason? }
--
-- Payload SHAPE is deliberately not validated here (same decision as finish_uno_session): the only caller is the service-role app,
-- which builds typed payloads, so a malformed value (a mistyped column, a null into a NOT NULL column, an unparsable uuid or round
-- field, a score outside the int4 range) raises from the cast / constraint and rolls the whole transaction back with nothing written.
-- Only the checks that protect STATE and concurrency are kept.
--
-- LOCK ORDER AND THE LEAVE. The leave (removeScrabblePlayer in the app, unchanged) is not a transaction: it is separate autocommit
-- statements, so it never holds one table's lock while it waits for another's and cannot form a cycle with games -> session -> state.
-- It commits the shrunken rotation (a version bump) BEFORE its players delete, so a finish that read an older version is `lost`
-- under the lock, one that read the new version naming a winner outside the rotation is `invalid`/`winner`, and one that passed its
-- checks first holds the session row the leave's session update waits for.
--
-- Known limit: a concurrent delete of a player recorded as the winner takes scrabble_sessions first (the FK SET NULL action) and then
-- games (the players activity trigger), the reverse of the games -> session order above, so it can deadlock with a finish (one side is
-- aborted by the deadlock detector, nothing is written). Fixing it needs the shared lock-order change, not this function alone.
--
-- Execute is revoked from public / anon / authenticated and granted to service_role only. NULL arguments raise. Additive: a new
-- function and one helper, nothing existing is altered. Nothing in the app calls it yet.
--
-- DEPLOY: this file contains `revoke execute` statements (on the NEW functions only; no column is revoked, so no installed mobile
-- build loses anything it reads, and none calls these functions). The CI revoke guard matches any `revoke`, so the environment's
-- MOBILE_ROLLOUT_ACK must list 20261204200000 before this migration is applied.

-- The tiles of a round are conserved by every step: bag + board + every rack is the same total before and after (a play moves tiles
-- from a rack to the board and refills from the bag, an exchange swaps rack and bag tiles, a finish moves none). Compares the locked
-- session row and the CURRENT racks with the session as it would be after the patch and the racks as they would be after the writes.
-- p_rotation_only: count only the racks of the LOCKED rotation's seats (p_before.turn_order) on both sides. A finish keeps exactly
-- those rows and deletes the others (a departure a leave left half done), so a rack that is about to be deleted is no part of the
-- round the finish publishes; the caller rejects a write to such a seat.
create or replace function public.scrabble_tiles_conserved(
  p_game_id text,
  p_before public.scrabble_sessions,
  p_after public.scrabble_sessions,
  p_state_writes jsonb,
  p_rotation_only boolean default false
)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $fn$
  with
  board_count as (
    select
      (select count(*) from jsonb_array_elements(case when jsonb_typeof(p_before.board) = 'array' then p_before.board else '[]'::jsonb end) r,
         lateral jsonb_array_elements(case when jsonb_typeof(r) = 'array' then r else '[]'::jsonb end) c
       where jsonb_typeof(c) = 'object') as before_tiles,
      (select count(*) from jsonb_array_elements(case when jsonb_typeof(p_after.board) = 'array' then p_after.board else '[]'::jsonb end) r,
         lateral jsonb_array_elements(case when jsonb_typeof(r) = 'array' then r else '[]'::jsonb end) c
       where jsonb_typeof(c) = 'object') as after_tiles
  ),
  racks as (
    select
      coalesce(sum(jsonb_array_length(st.rack)), 0) as before_tiles,
      coalesce(sum(jsonb_array_length(coalesce(w.rack, st.rack))), 0) as after_tiles
    from public.scrabble_player_state st
    left join (
      select (e->>'player_id')::uuid as player_id, e->'rack' as rack
      from jsonb_array_elements(p_state_writes) e
      where e ? 'rack'
    ) w on w.player_id = st.player_id
    where st.game_id = p_game_id
      and (not p_rotation_only or st.player_id = any (coalesce(p_before.turn_order, '{}'::uuid[])))
  )
  select
    (case when jsonb_typeof(p_before.bag) = 'array' then jsonb_array_length(p_before.bag) else 0 end) + b.before_tiles + r.before_tiles
    = (case when jsonb_typeof(p_after.bag) = 'array' then jsonb_array_length(p_after.bag) else 0 end) + b.after_tiles + r.after_tiles
  from board_count b, racks r
$fn$;

revoke execute on function public.scrabble_tiles_conserved(text, public.scrabble_sessions, public.scrabble_sessions, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.scrabble_tiles_conserved(text, public.scrabble_sessions, public.scrabble_sessions, jsonb, boolean) to service_role;

create or replace function public.finish_scrabble_session(
  p_game_id text,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb,
  p_state_writes jsonb,
  p_round jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_game public.games%rowtype;
  v_session public.scrabble_sessions%rowtype;
  v_next public.scrabble_sessions%rowtype;
  v_now timestamptz;
  v_bad text;
  v_cols text;
  v_elem jsonb;
  v_flipped boolean;
begin
  if p_game_id is null or p_expected_updated_at is null or p_session_patch is null or p_state_writes is null then
    raise exception 'finish_scrabble_session: game id, expected version, session patch and state writes are required';
  end if;
  v_id := upper(p_game_id);

  -- games first, then the session, then the state rows by id
  select * into v_game from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing', 'games_flipped', false);
  end if;
  select * into v_session from public.scrabble_sessions where game_id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_missing', 'games_flipped', false);
  end if;
  perform 1 from public.scrabble_player_state where game_id = v_id order by id for update;

  -- The finish must apply only to the round the caller decided about (an expiry decided from a snapshot must never finish a LATER
  -- round after a rematch, nor one whose time limit a host extended): compare the round identity under the same lock. An omitted key
  -- is not compared, an explicit null is compared as NULL.
  if p_round is not null
     and ((p_round ? 'sessions_played' and v_game.sessions_played is distinct from (p_round->>'sessions_played')::integer)
       or (p_round ? 'session_started_at' and v_game.session_started_at is distinct from (p_round->>'session_started_at')::timestamptz)
       or (p_round ? 'game_duration_seconds' and v_game.game_duration_seconds is distinct from (p_round->>'game_duration_seconds')::integer)) then
    return jsonb_build_object('status', 'lost', 'reason', 'round', 'games_flipped', false);
  end if;

  -- A finish that lost its claim is `lost` (a 409 the caller can retry), never `invalid`: the version is compared BEFORE the checks
  -- below that depend on the current rows (a player who left after the caller read the session has no state row any more, so the same
  -- payload would otherwise fail its target check). A round that is already finished is never re-tallied, rewritten or published
  -- here: the writer that finished it published it in the same transaction.
  if v_session.phase = 'finished' or v_session.updated_at <> p_expected_updated_at then
    return jsonb_build_object('status', 'lost', 'games_flipped', false);
  end if;

  -- the phase and the turn timing are set by the finish itself, and the clock mode is fixed when the round is dealt; a patch may not
  -- name them (or any identity column), nor a column the table does not have
  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_patch) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at', 'phase', 'turn_deadline_at', 'turn_started_at', 'clock_mode')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'scrabble_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_column: ' || v_bad, 'games_flipped', false);
  end if;
  v_next := jsonb_populate_record(v_session, p_session_patch);
  -- the board and bag must stay arrays: a non-array value would count as zero tiles below and be stored as the round's state
  if (p_session_patch ? 'board' and jsonb_typeof(v_next.board) is distinct from 'array')
     or (p_session_patch ? 'bag' and jsonb_typeof(v_next.bag) is distinct from 'array') then
    return jsonb_build_object('status', 'invalid', 'reason', 'board', 'games_flipped', false);
  end if;

  -- Every state write must name a player with a state row in THIS game (the rows are the locked ones): a write naming a player of
  -- another game (or nobody) is `invalid`.
  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    if not exists (
         select 1 from public.scrabble_player_state st
         where st.game_id = v_id and st.player_id = (v_elem->>'player_id')::uuid
       ) then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write', 'games_flipped', false);
    end if;
  end loop;

  -- a winner is a player of THIS game AND a seat of the LOCKED rotation: a leave commits the shrunken rotation before it deletes the
  -- leaver's players row, and the engine ranks only seated players, so a departed seat can never be published as the winner (null, a
  -- tie, stays valid)
  if p_session_patch ? 'winner_player_id' and v_next.winner_player_id is not null
     and (not (v_next.winner_player_id = any (coalesce(v_session.turn_order, '{}'::uuid[])))
          or not exists (select 1 from public.players p where p.id = v_next.winner_player_id and p.game_id = v_id)) then
    return jsonb_build_object('status', 'invalid', 'reason', 'winner', 'games_flipped', false);
  end if;

  -- A round that has not been published as started cannot be finished: a `waiting` game has no live round.
  if v_game.status = 'waiting' then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_waiting', 'games_flipped', false);
  end if;
  -- A game that is no longer ACTIVE (ended otherwise by Admin End) has published its result: a GAMEPLAY finish (one that carries a
  -- patch or state writes) must not write a new one over it. Only the bare finalization of the session still lands.
  if v_game.status is distinct from 'active'
     and (p_session_patch is distinct from '{}'::jsonb or p_state_writes is distinct from '[]'::jsonb) then
    return jsonb_build_object('status', 'lost', 'reason', 'game_ended', 'games_flipped', false);
  end if;

  -- A finish never changes the round's rotation (compared with the session row LOCKED above): a supplied rotation could add,
  -- substitute, duplicate or drop a seat.
  if p_session_patch ? 'turn_order' and v_next.turn_order is distinct from v_session.turn_order then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order', 'games_flipped', false);
  end if;
  -- A finish keeps only the LOCKED rotation's state rows (the others are deleted below), so it may write only those.
  if exists (
       select 1 from jsonb_array_elements(p_state_writes) e
       where not ((e->>'player_id')::uuid = any (coalesce(v_session.turn_order, '{}'::uuid[])))
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_write', 'games_flipped', false);
  end if;
  -- one write per player: a repeated id would be counted once per entry in the tile comparison below
  if exists (
       select 1 from jsonb_array_elements(p_state_writes) e
       group by (e->>'player_id')::uuid having count(*) > 1
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_write', 'games_flipped', false);
  end if;
  -- the tiles of the round are conserved (bag + board + racks), counted over the racks the finish KEEPS (the rotation's): a payload
  -- that creates or drops a tile is a bug, never a finish.
  if not public.scrabble_tiles_conserved(v_id, v_session, v_next, p_state_writes, true) then
    return jsonb_build_object('status', 'invalid', 'reason', 'tiles', 'games_flipped', false);
  end if;

  -- ---- apply, atomically ----
  -- The final phase rides in the SAME statement as the patch: realtime publishes each row update as it is committed-in-order, so a
  -- separate phase write would let a subscriber render the final board as a live round until the second update.
  p_session_patch := p_session_patch || jsonb_build_object('phase', 'finished', 'turn_deadline_at', null, 'turn_started_at', null);
  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  execute format(
    'update public.scrabble_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.scrabble_sessions, $1)) where s.game_id = $2',
    v_cols
  ) using p_session_patch, v_id;

  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    update public.scrabble_player_state
      set score = coalesce((v_elem->>'score')::integer, score),
          rack = coalesce(v_elem->'rack', rack),
          clock_ms_remaining = case when v_elem ? 'clock_ms_remaining' then (v_elem->>'clock_ms_remaining')::integer else clock_ms_remaining end,
          timed_out = coalesce((v_elem->>'timed_out')::boolean, timed_out),
          stats = coalesce(v_elem->'stats', stats)
      where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
  end loop;

  -- Completing an interrupted departure: a leave commits the shrunken rotation first and deletes the leaver's state row afterwards. A
  -- seat outside the rotation is not part of the finished round, so its row is deleted here, in the same transaction. Only while the
  -- session is still PLAYING (an already-finished session is answered `lost` above).
  delete from public.scrabble_player_state st
    where st.game_id = v_id and not (st.player_id = any (coalesce(v_session.turn_order, '{}'::uuid[])));

  -- the instant the result is PUBLISHED: taken after the final row writes (scores), right before the games write
  v_now := clock_timestamp();
  update public.games
    set status = 'finished',
        finished_at = v_now,
        -- the durable marker owed by exactly this finish (the same tracked mechanism game-finish.ts uses): the post-finish
        -- bookkeeping (room points, round facts, tournament work) runs under it
        finish_bookkeeping = jsonb_build_object('finished_at', v_now, 'attempts', 0)
    where id = v_id and status = 'active';
  v_flipped := found;

  -- the publication time of THIS call only when it published the game; otherwise the time already stored on the game row
  return jsonb_build_object('status', 'finished', 'games_flipped', v_flipped,
    'finished_at', case when v_flipped then v_now else (select g.finished_at from public.games g where g.id = v_id) end);
end;
$$;

revoke execute on function public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, jsonb) to service_role;
