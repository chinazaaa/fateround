-- Finishing a Scrabble (Word Tiles) round in ONE transaction.
--
-- A finish used to be several separate statements (claim the session row, write the mover's rack / clock, write
-- every player's final score, flip games.status, delete a leaver's rows), each of which could be overtaken between
-- two of them: a round published before its scores landed, a host "end game" reporting success while the round was
-- still running, a games flip that failed after the session was saved finished and never got repaired. None of
-- those windows exists when the whole finish is one transaction under a lock, so this function is that
-- transaction. The app still computes the winner / tie / final scores in memory exactly as before and passes them
-- as a payload; the function only VALIDATES and APPLIES it.
--
-- finish_scrabble_session() takes FOR UPDATE on the games row and then the scrabble_sessions row and decides
-- against the CURRENT rows:
--   * `p_round` (optional) names the round the caller decided about ({session_started_at, sessions_played}); a
--     mismatch with the games row under the lock -> `lost` with reason `round` (distinct from a stale version), so an expiry decided from a snapshot can never finish a
--     LATER round after a rematch.
--   * session already `finished` -> `already_finished`. Nothing is re-tallied or rewritten and NO player is removed
--     from the published result; only the games-row flip is completed, and only for a game that is still `active`
--     (a replayed game is back to `waiting`). This is the repair path for a finish whose games flip failed.
--   * `updated_at` differs from the caller's expected value -> `lost` (the compare-and-swap, now inside the
--     function). The caller can tell "someone else finished it" (a re-read shows finished) from "a play moved the
--     session and the round is still running".
--   * otherwise, atomically: the session patch (+ phase finished, turn_deadline_at / turn_started_at null), the
--     player state writes (final scores, the mover's rack / clock / stats), the optional removal of a leaver's
--     state row, and the games-row flip (status finished, finished_at, and the durable
--     finish_bookkeeping marker owed by exactly this finish) -> `finished`. A leaver's SEAT (the players row) is
--     carried in that marker (`leaver`) and deleted with it by complete_finish_bookkeeping (20261204000000): the
--     room-points bookkeeping reads players to find the members to credit.
--   * a malformed payload (a null, mistyped, duplicated or not-in-this-game player id, an unknown key, ...) ->
--     `invalid` with a `reason`, nothing written.
-- jsonb outcome: { status: finished | already_finished | lost | invalid, games_flipped: bool, finished_at?, reason? }
--
-- Execute is revoked from public / anon / authenticated and granted to service_role only. NULL arguments for the
-- required parameters raise.
--
-- Additive: new functions only, nothing existing is altered.

-- A JSON number is a usable integer column value only when it is integer syntax AND fits the signed 32-bit range of
-- the database type it is written to (a nine-digit text check wrongly rejected 1000000000, which fits).
create or replace function public.scrabble_is_int4(p_text text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $fn$
  select case when p_text ~ '^-?[0-9]{1,11}$' then p_text::bigint between -2147483648 and 2147483647 else false end
$fn$;

revoke execute on function public.scrabble_is_int4(text) from public, anon, authenticated;
grant execute on function public.scrabble_is_int4(text) to service_role;

create or replace function public.finish_scrabble_session(
  p_game_id text,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb,
  p_state_writes jsonb,
  p_remove_player_id uuid default null,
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

  select * into v_game from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing', 'games_flipped', false);
  end if;
  select * into v_session from public.scrabble_sessions where game_id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_missing', 'games_flipped', false);
  end if;


  -- The finish must apply only to the round the caller decided about (an expiry decided from a snapshot must never
  -- finish a LATER round after a rematch): compare the round identity under the same lock.
  if p_round is not null then
    -- Every supplied field is validated BEFORE it is cast or compared (a malformed value is `invalid`, never a cast
    -- error); an omitted key is not compared, an explicit null is compared as NULL.
    -- the type is checked BEFORE the key scan (OR operands have no guaranteed evaluation order, and jsonb_object_keys raises on a non-object)
    if jsonb_typeof(p_round) is distinct from 'object' then
      return jsonb_build_object('status', 'invalid', 'reason', 'round', 'games_flipped', false);
    end if;
    if exists (
         select 1 from jsonb_object_keys(p_round) k
         where k not in ('session_started_at', 'sessions_played', 'game_duration_seconds')
       )
       or (p_round ? 'sessions_played' and not (
            jsonb_typeof(p_round->'sessions_played') = 'null'
            or (jsonb_typeof(p_round->'sessions_played') = 'number' and public.scrabble_is_int4(p_round->>'sessions_played'))))
       or (p_round ? 'game_duration_seconds' and not (
            jsonb_typeof(p_round->'game_duration_seconds') = 'null'
            or (jsonb_typeof(p_round->'game_duration_seconds') = 'number' and public.scrabble_is_int4(p_round->>'game_duration_seconds'))))
       or (p_round ? 'session_started_at' and jsonb_typeof(p_round->'session_started_at') not in ('null', 'string')) then
      return jsonb_build_object('status', 'invalid', 'reason', 'round', 'games_flipped', false);
    end if;
    if p_round ? 'session_started_at' and jsonb_typeof(p_round->'session_started_at') = 'string' then
      begin
        perform (p_round->>'session_started_at')::timestamptz;
      exception when others then
        return jsonb_build_object('status', 'invalid', 'reason', 'round', 'games_flipped', false);
      end;
    end if;
    -- The round identity (a rematch changes it) AND the time limit the expiry was decided with (a host extension
    -- changes it): a decision made about another round / an older limit must not finish this one.
    if (p_round ? 'sessions_played' and v_game.sessions_played is distinct from (p_round->>'sessions_played')::integer)
       or (p_round ? 'session_started_at' and v_game.session_started_at is distinct from (p_round->>'session_started_at')::timestamptz)
       or (p_round ? 'game_duration_seconds' and v_game.game_duration_seconds is distinct from (p_round->>'game_duration_seconds')::integer) then
      return jsonb_build_object('status', 'lost', 'reason', 'round', 'games_flipped', false);
    end if;
  end if;

  -- Already finished: never re-tally / rewrite, and never remove a player from a published result. Only complete the
  -- flip of a game that is still ACTIVE (a replayed game is back to `waiting` and keeps this finished session row
  -- until it is re-dealt: a stale request must not finish it again).
  if v_session.phase = 'finished' then
    -- the instant the result is PUBLISHED (taken right before the games write, after every earlier lock wait)
    v_now := clock_timestamp();
    update public.games
      set status = 'finished',
          finished_at = v_now,
          finish_bookkeeping = jsonb_build_object('finished_at', v_now, 'attempts', 0)
      where id = v_id and status = 'active';
    v_flipped := found;
    return jsonb_build_object('status', 'already_finished', 'games_flipped', v_flipped);
  end if;

  if v_session.updated_at <> p_expected_updated_at then
    return jsonb_build_object('status', 'lost', 'games_flipped', false);
  end if;

  -- A round that has not been published as started cannot be finished: a `waiting` game has no live round (the start
  -- deals and activates in one transaction), so a finish here would publish a winner before the game began.
  if v_game.status = 'waiting' then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_waiting', 'games_flipped', false);
  end if;
  -- A game ended otherwise (Admin End) while this leave was pending: the result is published, the leaver keeps the seat
  -- (the caller decides it again through the lobby function). A finish WITHOUT a removal still lands on the session.
  if p_remove_player_id is not null and v_game.status = 'finished' then
    return jsonb_build_object('status', 'retained', 'games_flipped', false);
  end if;
  -- A game that is no longer ACTIVE (ended otherwise by Admin End) has published its result: a GAMEPLAY finish (one that carries
  -- a patch or state writes) must not write a new one over it. Only the bare finalization of the session still lands.
  if v_game.status is distinct from 'active'
     and (p_session_patch is distinct from '{}'::jsonb or p_state_writes is distinct from '[]'::jsonb) then
    return jsonb_build_object('status', 'lost', 'reason', 'game_ended', 'games_flipped', false);
  end if;

  -- ---- validation (nothing is written until all of it passes) ----
  if jsonb_typeof(p_session_patch) <> 'object' or jsonb_typeof(p_state_writes) <> 'array' then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape', 'games_flipped', false);
  end if;

  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_patch) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at', 'phase')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'scrabble_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_column: ' || v_bad, 'games_flipped', false);
  end if;
  if public.session_payload_nulls_required_column('scrabble_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column', 'games_flipped', false);
  end if;
  if not public.session_json_shapes_ok('scrabble_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape', 'games_flipped', false);
  end if;
  -- a clock mode the session constraint would reject is `invalid`, never a raised error
  if p_session_patch ? 'clock_mode' and (p_session_patch->>'clock_mode') not in ('standard', 'chess') then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end if;
  -- A value that cannot be converted to its column type (a malformed uuid, ...) is `invalid`, never a raised error.
  begin
    perform jsonb_populate_record(null::public.scrabble_sessions, p_session_patch);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end;
  -- an array column must be one-dimensional (array_remove and the turn logic assume it)
  if p_session_patch ? 'turn_order'
     and array_ndims((jsonb_populate_record(null::public.scrabble_sessions, p_session_patch)).turn_order) > 1 then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end if;
  -- a supplied rotation names real seats and is one-based: a null element or a lower bound other than 1 ([0:n], [2:n]) would publish a rotation the
  -- one-based turn lookups cannot read
  if p_session_patch ? 'turn_order' and (
       exists (select 1 from unnest((jsonb_populate_record(null::public.scrabble_sessions, p_session_patch)).turn_order) t where t is null)
       or array_lower((jsonb_populate_record(null::public.scrabble_sessions, p_session_patch)).turn_order, 1) <> 1) then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end if;

  -- A supplied rotation is EXACTLY the locked round's rotation (compared with the session row locked above, not the caller's earlier
  -- read), minus the leaving seat when this finish removes one: it can never add, substitute, duplicate or drop another seat
  -- ([A,A] for a locked [A,B,C] with C leaving would publish a rotation that loses B's seat). A patch without a rotation is valid.
  if p_session_patch ? 'turn_order'
     and (jsonb_populate_record(null::public.scrabble_sessions, p_session_patch)).turn_order is distinct from
         (case when p_remove_player_id is not null then array_remove(v_session.turn_order, p_remove_player_id) else v_session.turn_order end) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order', 'games_flipped', false);
  end if;

  -- Every state write: an object, a non-null uuid-shaped player_id that has a state row in THIS game, only known keys
  -- with the right types, and no player twice.
  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    -- shape first: the element is an object with a well-formed player_id BEFORE any key scan or uuid cast (OR operands have no
    -- guaranteed evaluation order, and jsonb_object_keys / ::uuid raise instead of answering `invalid`)
    if jsonb_typeof(v_elem) is distinct from 'object'
       or (v_elem->>'player_id') is null
       or jsonb_typeof(v_elem->'player_id') <> 'string'
       or (v_elem->>'player_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write', 'games_flipped', false);
    end if;
    if false
       or exists (
         select 1 from jsonb_object_keys(v_elem) k
         where k not in ('player_id', 'score', 'rack', 'clock_ms_remaining', 'timed_out', 'stats')
       )
       or (v_elem ? 'score' and (jsonb_typeof(v_elem->'score') <> 'number' or not public.scrabble_is_int4(v_elem->>'score')))
       or (v_elem ? 'rack' and case when jsonb_typeof(v_elem->'rack') = 'array'
            -- every tile is a string ('A'..'Z', '?'): a null / number would stay in the rack and break the host tally
            then exists (select 1 from jsonb_array_elements(v_elem->'rack') r where jsonb_typeof(r) <> 'string')
            else true end)
       or (v_elem ? 'clock_ms_remaining' and (
            jsonb_typeof(v_elem->'clock_ms_remaining') not in ('number', 'null')
            or (jsonb_typeof(v_elem->'clock_ms_remaining') = 'number' and not public.scrabble_is_int4(v_elem->>'clock_ms_remaining'))))
       or (v_elem ? 'timed_out' and jsonb_typeof(v_elem->'timed_out') <> 'boolean')
       or (v_elem ? 'stats' and jsonb_typeof(v_elem->'stats') <> 'object')
       or not exists (
         select 1 from public.scrabble_player_state st
         where st.game_id = v_id and st.player_id = (v_elem->>'player_id')::uuid
       ) then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write', 'games_flipped', false);
    end if;
  end loop;
  if (select count(distinct (e->>'player_id')::uuid) from jsonb_array_elements(p_state_writes) e) <> jsonb_array_length(p_state_writes) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_write_duplicate', 'games_flipped', false);
  end if;
  if p_remove_player_id is not null
     and not exists (select 1 from public.players p where p.id = p_remove_player_id and p.game_id = v_id) then
    return jsonb_build_object('status', 'invalid', 'reason', 'remove_player', 'games_flipped', false);
  end if;

  -- ---- apply, atomically ----
  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  if v_cols is not null then
    execute format(
      'update public.scrabble_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.scrabble_sessions, $1)) where s.game_id = $2',
      v_cols
    ) using p_session_patch, v_id;
  end if;
  update public.scrabble_sessions
    set phase = 'finished', turn_deadline_at = null, turn_started_at = null
    where game_id = v_id;

  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    update public.scrabble_player_state
      set score = coalesce((v_elem->>'score')::integer, score),
          rack = coalesce(v_elem->'rack', rack),
          clock_ms_remaining = case when v_elem ? 'clock_ms_remaining' then (v_elem->>'clock_ms_remaining')::integer else clock_ms_remaining end,
          timed_out = coalesce((v_elem->>'timed_out')::boolean, timed_out),
          stats = coalesce(v_elem->'stats', stats)
      where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
  end loop;

  if p_remove_player_id is not null then
    -- the published rotation never lists the removed seat, whatever the patch said
    update public.scrabble_sessions set turn_order = array_remove(turn_order, p_remove_player_id) where game_id = v_id;
    -- The leaver's score row goes with the finish (as it always did, ahead of the bookkeeping), but the SEAT (the players row) is
    -- still the leaver's room credit: awardRoomGamePoints finds the room members to credit through players. It is carried in the
    -- marker below and deleted by the bookkeeping that reads it (complete_finish_bookkeeping, 20261204000000).
    delete from public.scrabble_player_state where game_id = v_id and player_id = p_remove_player_id;
  end if;

  -- the instant the result is PUBLISHED: taken after the final row writes (scores, the leaver's score row), right before the games write
  v_now := clock_timestamp();
  update public.games
    set status = 'finished',
        finished_at = v_now,
        finish_bookkeeping = jsonb_build_object('finished_at', v_now, 'attempts', 0)
          || case when p_remove_player_id is not null then jsonb_build_object('leaver', p_remove_player_id) else '{}'::jsonb end
    where id = v_id and status in ('waiting', 'active');
  v_flipped := found;
  -- no marker was written (nothing is owed by this call): the seat has nothing to wait for
  if p_remove_player_id is not null and not v_flipped then
    delete from public.players where id = p_remove_player_id and game_id = v_id;
  end if;

  -- the publication time of THIS call only when it published the game; otherwise the time already stored on the game row
  return jsonb_build_object('status', 'finished', 'games_flipped', v_flipped,
    'finished_at', case when v_flipped then v_now else (select g.finished_at from public.games g where g.id = v_id) end);
end;
$$;

revoke execute on function public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, uuid, jsonb) to service_role;

-- A NON-finishing move is the same shape in miniature, and so the same atomicity applies: apply_scrabble_move() claims
-- the session by version and applies the session patch (bag, board, turn, ...) AND the mover's state row (rack, score,
-- clock) in ONE transaction. Without it a move was a session claim followed by a separate mover write, so a finish or
-- another move could act on the new session version while the player states still held the old rack / score (a round
-- published from pre-move scores, an exchange that committed the bag but not the rack, a delayed write landing on a
-- rematch). Outcome: applied | lost (stale version, or the round is already finished) | invalid (malformed payload,
-- unknown / protected column, a move that tries to set phase `finished` -- only finish_scrabble_session ends a round).
-- A state write for a player who has since left matches no row and is ignored. NULL required arguments raise.
create or replace function public.apply_scrabble_move(
  p_game_id text,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb,
  p_state_writes jsonb
,
  p_start_turn_clock boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_next public.scrabble_sessions%rowtype;
  v_timer integer;
  v_id text;
  v_session public.scrabble_sessions%rowtype;
  v_game_status text;
  v_bad text;
  v_cols text;
  v_elem jsonb;
begin
  if p_game_id is null or p_expected_updated_at is null or p_session_patch is null or p_state_writes is null then
    raise exception 'apply_scrabble_move: game id, expected version, session patch and state writes are required';
  end if;
  v_id := upper(p_game_id);

  -- games first, then the session (the order every function takes): a `waiting` game has no live round, so a move on a
  -- legacy orphan session is refused instead of being applied to it
  select status, timer_seconds into v_game_status, v_timer from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  select * into v_session from public.scrabble_sessions where game_id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_missing');
  end if;
  if v_session.phase = 'finished' or v_session.updated_at <> p_expected_updated_at then
    return jsonb_build_object('status', 'lost');
  end if;
  if v_game_status = 'waiting' then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_waiting');
  end if;
  -- a move is applied only to an ACTIVE game: Admin End publishes a result while the session may still read `playing`
  if v_game_status is distinct from 'active' then
    return jsonb_build_object('status', 'lost');
  end if;

  if jsonb_typeof(p_session_patch) is distinct from 'object' or jsonb_typeof(p_state_writes) is distinct from 'array' then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape');
  end if;
  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_patch) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'scrabble_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_column: ' || v_bad);
  end if;
  if public.session_payload_nulls_required_column('scrabble_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column');
  end if;
  if not public.session_json_shapes_ok('scrabble_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape');
  end if;
  -- a clock mode the session constraint would reject is `invalid`, never a raised error
  if p_session_patch ? 'clock_mode' and (p_session_patch->>'clock_mode') not in ('standard', 'chess') then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end if;
  -- A value that cannot be converted to its column type (a malformed uuid, ...) is `invalid`, never a raised error.
  begin
    perform jsonb_populate_record(null::public.scrabble_sessions, p_session_patch);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end;
  -- an array column must be one-dimensional (array_remove and the turn logic assume it)
  if p_session_patch ? 'turn_order'
     and array_ndims((jsonb_populate_record(null::public.scrabble_sessions, p_session_patch)).turn_order) > 1 then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end if;
  -- the resulting rotation must still contain the seat on turn: an index that names no seat leaves a playing session nobody can act on
  v_next := jsonb_populate_record(v_session, p_session_patch);
  if v_next.current_turn_index is null or v_next.current_turn_index < 0
     or v_next.current_turn_index >= coalesce(array_length(v_next.turn_order, 1), 0)
     or array_lower(v_next.turn_order, 1) is distinct from 1
     or exists (select 1 from unnest(v_next.turn_order) t where t is null) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_index');
  end if;
  -- an ordinary move never replaces the dealt rotation (a leave and a start are the only writers of it)
  if p_session_patch ? 'turn_order' and v_next.turn_order is distinct from v_session.turn_order then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order');
  end if;
  if p_session_patch->>'phase' = 'finished' then
    return jsonb_build_object('status', 'invalid', 'reason', 'phase_finished');
  end if;
  -- a supplied phase must be `playing` (an omitted one is fine): any other value would violate the phase constraint and RAISE
  if p_session_patch ? 'phase' and p_session_patch->>'phase' is distinct from 'playing' then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end if;

  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    -- shape first: the element is an object with a well-formed player_id BEFORE any key scan or uuid cast (OR operands have no
    -- guaranteed evaluation order, and jsonb_object_keys / ::uuid raise instead of answering `invalid`)
    if jsonb_typeof(v_elem) is distinct from 'object'
       or (v_elem->>'player_id') is null
       or jsonb_typeof(v_elem->'player_id') <> 'string'
       or (v_elem->>'player_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write');
    end if;
    if false
       or exists (
         select 1 from jsonb_object_keys(v_elem) k
         where k not in ('player_id', 'score', 'rack', 'clock_ms_remaining', 'timed_out', 'stats')
       )
       or (v_elem ? 'score' and (jsonb_typeof(v_elem->'score') <> 'number' or not public.scrabble_is_int4(v_elem->>'score')))
       or (v_elem ? 'rack' and case when jsonb_typeof(v_elem->'rack') = 'array'
            -- every tile is a string ('A'..'Z', '?'): a null / number would stay in the rack and break the host tally
            then exists (select 1 from jsonb_array_elements(v_elem->'rack') r where jsonb_typeof(r) <> 'string')
            else true end)
       or (v_elem ? 'clock_ms_remaining' and (
            jsonb_typeof(v_elem->'clock_ms_remaining') not in ('number', 'null')
            or (jsonb_typeof(v_elem->'clock_ms_remaining') = 'number' and not public.scrabble_is_int4(v_elem->>'clock_ms_remaining'))))
       or (v_elem ? 'timed_out' and jsonb_typeof(v_elem->'timed_out') <> 'boolean')
       or (v_elem ? 'stats' and jsonb_typeof(v_elem->'stats') <> 'object') then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write');
    end if;
  end loop;
  if (select count(distinct (e->>'player_id')::uuid) from jsonb_array_elements(p_state_writes) e) <> jsonb_array_length(p_state_writes) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_write_duplicate');
  end if;

  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  if v_cols is not null then
    execute format(
      'update public.scrabble_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.scrabble_sessions, $1)) where s.game_id = $2',
      v_cols
    ) using p_session_patch, v_id;
  else
    update public.scrabble_sessions set updated_at = updated_at where game_id = v_id;
  end if;

  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    update public.scrabble_player_state
      set score = coalesce((v_elem->>'score')::integer, score),
          rack = coalesce(v_elem->'rack', rack),
          clock_ms_remaining = case when v_elem ? 'clock_ms_remaining' then (v_elem->>'clock_ms_remaining')::integer else clock_ms_remaining end,
          timed_out = coalesce((v_elem->>'timed_out')::boolean, timed_out),
          stats = coalesce(v_elem->'stats', stats)
      where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
  end loop;

  -- The NEXT turn's clock starts HERE, under the locks, at the moment the move publishes (as a start does): a deadline or
  -- chess turn start the caller computed before waiting for the games lock could already be (partly) spent when the move becomes
  -- visible. The mover's own elapsed time is the caller's separate calculation.
  if coalesce(p_start_turn_clock, false) then
    update public.scrabble_sessions
      set turn_deadline_at = case when clock_mode is distinct from 'chess' and coalesce(v_timer, 0) > 0
                                  then clock_timestamp() + make_interval(secs => v_timer) end,
          turn_started_at = case when clock_mode = 'chess' then clock_timestamp() end
      where game_id = v_id;
  end if;
  -- (stamped LAST, after every row write that can block on a lock, so a lock wait never spends the next turn's time)

  return jsonb_build_object('status', 'applied');
end;
$$;

revoke execute on function public.apply_scrabble_move(text, timestamptz, jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.apply_scrabble_move(text, timestamptz, jsonb, jsonb, boolean) to service_role;

-- A leave in a lobby (no session yet, a reopened lobby whose finished session row is still around, a spectator): the
-- seat's rows and its turn_order entry go in ONE transaction under the games lock (the same lock a deal takes), so a
-- start can never list a seat whose rows are being deleted, and a deleted row is never left in a turn order. A round that
-- is `playing` and still lists the player is a LIVE leave: nothing is deleted and the caller takes the live path.
create or replace function public.remove_scrabble_lobby_seat(
  p_game_id text,
  p_player_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_status text;
  v_pending jsonb;
  v_session public.scrabble_sessions%rowtype;
  v_exists boolean;
begin
  if p_game_id is null or p_player_id is null then
    raise exception 'remove_scrabble_lobby_seat: game id and player id are required';
  end if;
  v_id := upper(p_game_id);

  select status, finish_bookkeeping into v_status, v_pending from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  select * into v_session from public.scrabble_sessions where game_id = v_id for update;
  v_exists := found;
  -- a `waiting` game has no live round (an old deal that never activated is an orphan): its listed seat is a lobby seat
  if v_exists and v_session.phase = 'playing' and p_player_id = any (v_session.turn_order)
     and v_status is distinct from 'waiting' then
    return jsonb_build_object('status', 'live');
  end if;
  -- A PUBLISHED result (finished round, game not `waiting`) keeps its seats and rows; only a reopened lobby
  -- (game `waiting`) drops the seat of a finished session.
  if v_exists and v_session.phase = 'finished' and p_player_id = any (v_session.turn_order)
     and v_status is distinct from 'waiting' then
    return jsonb_build_object('status', 'retained');
  end if;
  -- The finished round's post-finish bookkeeping (placements, facts) still has to read its score rows: removing a seat of a
  -- reopened lobby now would delete the row it reads. Nothing is removed; the caller runs the owed bookkeeping and retries.
  if v_pending is not null and v_exists and v_session.phase = 'finished' then
    return jsonb_build_object('status', 'bookkeeping_pending');
  end if;

  -- the seat first (a finished session of a reopened lobby still lists it), then the rows
  if v_exists and p_player_id = any (v_session.turn_order) then
    update public.scrabble_sessions
      set turn_order = array_remove(turn_order, p_player_id)
      where game_id = v_id;
  end if;
  delete from public.scrabble_player_state where game_id = v_id and player_id = p_player_id;
  delete from public.players where id = p_player_id and game_id = v_id;
  return jsonb_build_object('status', 'removed');
end;
$$;

revoke execute on function public.remove_scrabble_lobby_seat(text, uuid) from public, anon, authenticated;
grant execute on function public.remove_scrabble_lobby_seat(text, uuid) to service_role;

-- A live (non-finishing) leave: the session claim, the patch (new turn order / turn) AND the leaver's state / seat rows are
-- ONE transaction under the games + session locks. The old shape committed the turn_order change first and deleted the rows
-- afterwards with unconditional deletes, so a rematch that dealt the same (not yet deleted) player in between lost its new
-- rack and seat to the delayed deletes.
create or replace function public.leave_scrabble_seat(
  p_game_id text,
  p_player_id uuid,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb
,
  p_start_turn_clock boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_timer integer;
  v_id text;
  v_session public.scrabble_sessions%rowtype;
  v_next public.scrabble_sessions%rowtype;
  v_bad text;
  v_cols text;
  v_game_status text;
begin
  if p_game_id is null or p_player_id is null or p_expected_updated_at is null or p_session_patch is null then
    raise exception 'leave_scrabble_seat: game id, player id, expected version and session patch are required';
  end if;
  v_id := upper(p_game_id);

  select status, timer_seconds into v_game_status, v_timer from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  -- A `waiting` game has no live round (an old deal that never activated is an orphan): its seat is a LOBBY seat, removed by
  -- the caller through remove_scrabble_lobby_seat; a live-leave patch is never applied to an orphan session.
  if v_game_status = 'waiting' then
    return jsonb_build_object('status', 'waiting');
  end if;
  -- A game ended otherwise (Admin End) while this leave was pending: the result is published and the seat is retained.
  if v_game_status = 'finished' then
    return jsonb_build_object('status', 'retained');
  end if;
  select * into v_session from public.scrabble_sessions where game_id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_missing');
  end if;
  if v_session.phase = 'finished' or v_session.updated_at <> p_expected_updated_at then
    return jsonb_build_object('status', 'lost');
  end if;

  if jsonb_typeof(p_session_patch) is distinct from 'object' then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape');
  end if;
  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_patch) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'scrabble_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_column: ' || v_bad);
  end if;
  if public.session_payload_nulls_required_column('scrabble_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column');
  end if;
  if not public.session_json_shapes_ok('scrabble_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape');
  end if;
  -- a clock mode the session constraint would reject is `invalid`, never a raised error
  if p_session_patch ? 'clock_mode' and (p_session_patch->>'clock_mode') not in ('standard', 'chess') then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end if;
  if p_session_patch->>'phase' = 'finished' then
    return jsonb_build_object('status', 'invalid', 'reason', 'phase_finished');
  end if;
  -- a supplied phase must be `playing` (an omitted one is fine): any other value would violate the phase constraint and RAISE
  if p_session_patch ? 'phase' and p_session_patch->>'phase' is distinct from 'playing' then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end if;
  begin
    perform jsonb_populate_record(null::public.scrabble_sessions, p_session_patch);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end;
  -- an array column must be one-dimensional (array_remove and the turn logic assume it)
  if p_session_patch ? 'turn_order'
     and array_ndims((jsonb_populate_record(null::public.scrabble_sessions, p_session_patch)).turn_order) > 1 then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end if;
  -- the resulting rotation must still contain the seat on turn: an index that names no seat leaves a playing session nobody can act on
  v_next := jsonb_populate_record(v_session, p_session_patch);
  if v_next.current_turn_index is null or v_next.current_turn_index < 0
     or v_next.current_turn_index >= coalesce(array_length(v_next.turn_order, 1), 0)
     or array_lower(v_next.turn_order, 1) is distinct from 1
     or exists (select 1 from unnest(v_next.turn_order) t where t is null) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_index');
  end if;

  -- The resulting session must NOT keep the deleted player in the rotation (a seat with no rack or clock row).
  v_next := jsonb_populate_record(v_session, p_session_patch);
  if p_player_id = any (v_next.turn_order) then
    return jsonb_build_object('status', 'invalid', 'reason', 'seat_not_removed');
  end if;
  -- every OTHER seat keeps its place, once, in order
  if v_next.turn_order is distinct from array_remove(v_session.turn_order, p_player_id) then
    return jsonb_build_object('status', 'invalid', 'reason', 'seat_order');
  end if;

  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  if v_cols is not null then
    execute format(
      'update public.scrabble_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.scrabble_sessions, $1)) where s.game_id = $2',
      v_cols
    ) using p_session_patch, v_id;
  else
    update public.scrabble_sessions set updated_at = updated_at where game_id = v_id;
  end if;

  delete from public.scrabble_player_state where game_id = v_id and player_id = p_player_id;
  delete from public.players where id = p_player_id and game_id = v_id;
  -- The NEXT turn's clock starts HERE, under the locks, at the moment the move publishes (as a start does): a deadline or
  -- chess turn start the caller computed before waiting for the games lock could already be (partly) spent when the move becomes
  -- visible. The mover's own elapsed time is the caller's separate calculation.
  if coalesce(p_start_turn_clock, false) then
    update public.scrabble_sessions
      set turn_deadline_at = case when clock_mode is distinct from 'chess' and coalesce(v_timer, 0) > 0
                                  then clock_timestamp() + make_interval(secs => v_timer) end,
          turn_started_at = case when clock_mode = 'chess' then clock_timestamp() end
      where game_id = v_id;
  end if;
  -- (stamped LAST, after every row write that can block on a lock, so a lock wait never spends the next turn's time)

  return jsonb_build_object('status', 'left');
end;
$$;

revoke execute on function public.leave_scrabble_seat(text, uuid, timestamptz, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.leave_scrabble_seat(text, uuid, timestamptz, jsonb, boolean) to service_role;
