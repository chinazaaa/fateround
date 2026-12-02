-- Binding the UNO / Scrabble START, the seats and Play Again to the lobby they were built for.
--
-- Stacked on 20261204000000_finish_uno_session.sql / 20261204100000_finish_scrabble_session.sql (the finish / move / leave
-- functions). Everything below is a new function or trigger; the only behaviour it adds to an existing table is the seat guards.
--
-- Seat guards: a trigger refuses a non-spectator player insert
-- once the lobby has closed (the game is no longer `waiting`), and another refuses turning a spectator into a seat while a
-- round is RUNNING; both raise error code UF409, which the join / ready / promote routes answer as a retryable 409.
-- Everything else here is new functions.


-- ---- UNO ----

-- STARTING a round (a first start or a rematch) is ONE transaction under the games row lock: any previous deal's hands
-- and session are replaced, the new session and every hand are inserted, AND the games row is flipped to `active`,
-- together. There is no half-started room: a failed start changes nothing (the next start simply deals again), so a
-- start never needs a "resume" and a stale-deal cleanup can never delete a deal another start just made; a flip can
-- never be applied late to a round it did not deal. A start that reaches the lock when the game is no longer `waiting`
-- (another start won, or the game is over) answers `not_waiting` and writes nothing. A seat whose player row is gone is
-- `invalid` before anything is written.
create or replace function public.start_uno_game(
  p_game_id text,
  p_session_row jsonb,
  p_hand_rows jsonb,
  -- the settings the deck and the seating were built from (the app always sends them): compared under the games lock
  p_uno_mode text default null,
  p_team_mode boolean default null,
  -- the round counter of the lobby the caller read: compared under the games lock
  p_sessions_played integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_status text;
  v_timer integer;
  v_played integer;
  v_mode text;
  v_team_mode boolean;
  v_pending jsonb;
  v_now timestamptz;
  v_bad text;
  v_cols text;
  v_elem jsonb;
  v_turn uuid[];
  v_dealt uuid[];
begin
  if p_game_id is null or p_session_row is null or p_hand_rows is null then
    raise exception 'start_uno_game: game id, session row and hand rows are required';
  end if;
  v_id := upper(p_game_id);

  select status, timer_seconds, sessions_played, uno_mode, uno_team_mode, finish_bookkeeping
    into v_status, v_timer, v_played, v_mode, v_team_mode, v_pending
    from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  if v_status is distinct from 'waiting' then
    return jsonb_build_object('status', 'not_waiting');
  end if;
  -- The start belongs to the lobby the caller READ (its round counter): if the room was started, finished and reopened since, this
  -- stale request must not activate the new lobby that nobody asked to start.
  if p_sessions_played is not null and coalesce(v_played, 0) is distinct from p_sessions_played then
    return jsonb_build_object('status', 'round_changed');
  end if;

  -- The previous round's post-finish bookkeeping reads its hands / stats by game id: a new deal would replace them under it.
  if v_pending is not null then
    return jsonb_build_object('status', 'bookkeeping_pending');
  end if;

  if jsonb_typeof(p_session_row) <> 'object' or jsonb_typeof(p_hand_rows) <> 'array'
     or (case when jsonb_typeof(p_hand_rows) = 'array' then jsonb_array_length(p_hand_rows) end) = 0
     or p_session_row->>'phase' is distinct from 'playing' then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape');
  end if;
  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_row) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'uno_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_column: ' || v_bad);
  end if;
  if public.session_payload_nulls_required_column('uno_sessions', p_session_row) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column');
  end if;
  if not public.session_json_shapes_ok('uno_sessions', p_session_row) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape');
  end if;
  begin
    perform jsonb_populate_record(null::public.uno_sessions, p_session_row);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_value');
  end;

  for v_elem in select * from jsonb_array_elements(p_hand_rows) loop
    -- shape first: an object with a well-formed player_id BEFORE any key scan or uuid cast (OR operands have no guaranteed order)
    if jsonb_typeof(v_elem) is distinct from 'object'
       or jsonb_typeof(v_elem->'player_id') is distinct from 'string'
       or (v_elem->>'player_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'hand_row');
    end if;
    if false
       or exists (select 1 from jsonb_object_keys(v_elem) k where k not in ('player_id', 'cards', 'player_order'))
       or jsonb_typeof(v_elem->'cards') is distinct from 'array'
       or public.uno_cards_malformed(v_elem->'cards')
       or jsonb_typeof(v_elem->'player_order') is distinct from 'number'
       or (v_elem->>'player_order') !~ '^[0-9]{1,9}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'hand_row');
    end if;
    -- a hand is dealt to a SEATED player only (a spectator has no turn). A player who left, or was never seated, since the
    -- caller read the lobby is a ROSTER CONFLICT (retryable), not malformed data.
    if not exists (
      select 1 from public.players p
      where p.id = (v_elem->>'player_id')::uuid and p.game_id = v_id and coalesce(p.spectator, false) = false
    ) then
      return jsonb_build_object('status', 'invalid', 'reason', 'roster_changed');
    end if;
  end loop;
  if (select count(distinct (e->>'player_id')::uuid) from jsonb_array_elements(p_hand_rows) e) <> jsonb_array_length(p_hand_rows) then
    return jsonb_build_object('status', 'invalid', 'reason', 'hand_row_duplicate');
  end if;

  -- The deal must cover EVERY seated (non-spectator) player of the game, as read under this lock: a player whose join
  -- committed after the caller built its roster must not be left out of a round that then becomes active.
  if exists (
    select 1 from public.players p
    where p.game_id = v_id and coalesce(p.spectator, false) = false
      and not exists (select 1 from jsonb_array_elements(p_hand_rows) e where (e->>'player_id')::uuid = p.id)
  ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'roster_changed');
  end if;

  -- The deck and the seating were built from the lobby settings the caller READ earlier: under this lock they must still be
  -- the stored ones, or a Classic deck would run under No Mercy rules (or a Team-Up four-seat order with teams off).
  if (p_uno_mode is not null and p_uno_mode is distinct from v_mode)
     or (p_team_mode is not null and p_team_mode is distinct from (coalesce(v_mode, 'classic') <> 'no_mercy' and coalesce(v_team_mode, false))) then
    return jsonb_build_object('status', 'settings_changed');
  end if;

  -- Every seat in turn_order is dealt a hand and vice versa, each exactly once (a round must never start on a seat with
  -- no hand, nor deal a hand to a seat that has no turn).
  if array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_row)).turn_order) > 1 then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order_dimensions');
  end if;
  select array_agg(t order by t) into v_turn
    from unnest((jsonb_populate_record(null::public.uno_sessions, p_session_row)).turn_order) t;
  select array_agg(sid order by sid) into v_dealt
    from (select (e->>'player_id')::uuid as sid from jsonb_array_elements(p_hand_rows) e) d;
  if v_turn is null or v_turn is distinct from v_dealt then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order_mismatch');
  end if;
  -- the first turn: an omitted index is the first seat, a supplied one must name a seat of the dealt rotation
  if not (p_session_row ? 'current_turn_index') then
    p_session_row := jsonb_set(p_session_row, '{current_turn_index}', '0'::jsonb);
  end if;
  if jsonb_typeof(p_session_row->'current_turn_index') is distinct from 'number'
     or (p_session_row->>'current_turn_index') !~ '^[0-9]{1,9}$'
     or (p_session_row->>'current_turn_index')::integer >= array_length(v_turn, 1) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_index');
  end if;

  -- the previous deal (a finished result of a reopened lobby, or an orphan) goes; the games lock is held, so no start
  -- or leave can interleave with this replacement.
  -- the old session is locked FIRST (the order apply_uno_move takes: session, then hands), then the hands go
  perform 1 from public.uno_sessions where game_id = v_id for update;
  delete from public.uno_player_hands where game_id = v_id;
  delete from public.uno_sessions where game_id = v_id;

  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_row) as k;
  execute format(
    'insert into public.uno_sessions (game_id, %1$s) select $2, %1$s from jsonb_populate_record(null::public.uno_sessions, $1)',
    v_cols
  ) using p_session_row, v_id;
  insert into public.uno_player_hands (game_id, player_id, cards, player_order)
    select v_id, (e->>'player_id')::uuid, e->'cards', (e->>'player_order')::integer
    from jsonb_array_elements(p_hand_rows) e;

  -- ONE timestamp for the activation: taken NOW (not the transaction start), so time spent waiting for the games lock
  -- counts against neither the round (session_started_at) nor the first turn's deadline.
  v_now := clock_timestamp();
  update public.games
    set status = 'active',
        session_started_at = v_now,
        current_round_number = 1,
        rounds_count = 1,
        replay_pending = false
    where id = v_id and status = 'waiting';
  if not found then
    raise exception 'start_uno_game: game % could not be activated', v_id;
  end if;
  update public.uno_sessions
    set turn_deadline_at = case when coalesce(v_timer, 0) > 0 then v_now + make_interval(secs => v_timer) end
    where game_id = v_id;

  return jsonb_build_object('status', 'started');
end;
$$;

revoke execute on function public.start_uno_game(text, jsonb, jsonb, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.start_uno_game(text, jsonb, jsonb, text, boolean, integer) to service_role;

-- A join that read the game while it was still `waiting` can insert its player row AFTER the start function committed (UNO and
-- Scrabble): that seat would hold no hand / rack and no turn in the started round. A SEAT can only be created while the game is
-- `waiting`: the insert takes the games row lock the start holds, RE-reads the status once the lock is granted and refuses with
-- the distinct error code UF409 (the join route answers 409 "try again"). The joiner retries on a fresh read, where the
-- ordinary join rules (viewer policy, a finished game) decide; spectators are never refused. Other game types are untouched.
create or replace function public.players_seat_only_while_waiting()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
begin
  if coalesce(new.spectator, false) = false then
    select status into v_status from public.games where id = new.game_id and game_type in ('uno', 'scrabble') for share;
    if found and v_status is distinct from 'waiting' then
      raise exception 'a seat can only be created while the game is waiting' using errcode = 'UF409';
    end if;
  end if;
  return new;
end;
$$;

revoke execute on function public.players_seat_only_while_waiting() from public, anon, authenticated;
grant execute on function public.players_seat_only_while_waiting() to service_role;

drop trigger if exists players_seat_only_while_waiting on public.players;
create trigger players_seat_only_while_waiting
  before insert on public.players
  for each row execute function public.players_seat_only_while_waiting();

-- The same guard for an UPDATE that turns a spectator into a seat (ready / promote / lobby resets): a start that committed
-- between the route's status check and this update would otherwise leave a seat with no hand / rack and no turn in an ACTIVE
-- round. (A finished game is not refused: Play Again resets spectators while the game is still `finished`, and no round runs.)
create or replace function public.players_seat_on_update_only_while_waiting()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_type text;
begin
  if coalesce(new.spectator, false) = false and coalesce(old.spectator, true) = true then
    select status, game_type into v_status, v_type from public.games where id = new.game_id and game_type in ('uno', 'scrabble') for share;
    -- a RUNNING round only: an `active` game whose session already finished is replayable (Play Again repairs it first)
    if found and public.seat_round_running(new.game_id, v_type, v_status) then
      raise exception 'a seat can only be created while the game is waiting' using errcode = 'UF409';
    end if;
  end if;
  return new;
end;
$$;

revoke execute on function public.players_seat_on_update_only_while_waiting() from public, anon, authenticated;
grant execute on function public.players_seat_on_update_only_while_waiting() to service_role;

drop trigger if exists players_seat_on_update_only_while_waiting on public.players;
create trigger players_seat_on_update_only_while_waiting
  before update of spectator on public.players
  for each row execute function public.players_seat_on_update_only_while_waiting();

-- Atomic seat operations. A UNO / Scrabble seat may not be created while a round is ACTIVE (a start committed after the caller's
-- check). These run in ONE transaction that takes the games lock FIRST (the lock every start holds), re-checks the status under
-- it and only then touches the players rows, so a start can never commit between the check and the write, a conflict writes
-- nothing, and the lock order (games, then players) matches the lobby removal functions.
-- Whether a UNO / Scrabble round is genuinely RUNNING: the game is `active` AND its session is not finished. (An `active` game
-- whose session already finished - a finish whose games flip failed - is replayable: Play Again repairs it.)
create or replace function public.seat_round_running(p_game_id text, p_game_type text, p_status text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p_status = 'active' and case p_game_type
    when 'uno' then not exists (select 1 from public.uno_sessions where game_id = p_game_id and phase = 'finished')
    when 'scrabble' then not exists (select 1 from public.scrabble_sessions where game_id = p_game_id and phase = 'finished')
    else false end
$$;

revoke execute on function public.seat_round_running(text, text, text) from public, anon, authenticated;
grant execute on function public.seat_round_running(text, text, text) to service_role;

-- With a CLAIM (Play Again: the round counter it advanced and the status it read) the reset applies only while the games row still
-- holds exactly that: a request overtaken by another Play Again and a start (and a finished round) never touches the newer
-- round's spectator flags.
create or replace function public.reset_lobby_spectators(
  p_game_id text,
  p_except uuid[] default '{}',
  p_claimed_sessions_played integer default null,
  p_claimed_status text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_status text;
  v_type text;
  v_played integer;
begin
  if p_game_id is null then
    raise exception 'reset_lobby_spectators: game id is required';
  end if;
  v_id := upper(p_game_id);
  select status, game_type, sessions_played into v_status, v_type, v_played from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  if p_claimed_sessions_played is not null and p_claimed_status is not null
     and (v_played is distinct from p_claimed_sessions_played or v_status is distinct from p_claimed_status) then
    return jsonb_build_object('status', 'conflict');
  end if;
  if public.seat_round_running(v_id, v_type, v_status) then
    return jsonb_build_object('status', 'conflict');
  end if;
  -- Bots have no client to opt back in from, so they are never demoted; everyone else sits out until they ready up again
  update public.players set spectator = true where game_id = v_id and is_bot is distinct from true;
  if coalesce(array_length(p_except, 1), 0) > 0 then
    update public.players set spectator = false where game_id = v_id and is_eliminated = false and id = any (p_except);
  end if;
  return jsonb_build_object('status', 'reset');
end;
$$;

revoke execute on function public.reset_lobby_spectators(text, uuid[], integer, text) from public, anon, authenticated;
grant execute on function public.reset_lobby_spectators(text, uuid[], integer, text) to service_role;

create or replace function public.set_player_spectator(p_game_id text, p_player_id uuid, p_spectator boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_status text;
  v_type text;
  v_player public.players%rowtype;
begin
  if p_game_id is null or p_player_id is null or p_spectator is null then
    raise exception 'set_player_spectator: game id, player id and flag are required';
  end if;
  v_id := upper(p_game_id);
  select status, game_type into v_status, v_type from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  if p_spectator = false and public.seat_round_running(v_id, v_type, v_status) then
    return jsonb_build_object('status', 'conflict');
  end if;
  update public.players set spectator = p_spectator where id = p_player_id and game_id = v_id returning * into v_player;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  return jsonb_build_object('status', 'updated', 'player', to_jsonb(v_player));
end;
$$;

revoke execute on function public.set_player_spectator(text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.set_player_spectator(text, uuid, boolean) to service_role;

-- Play Again drops the finished round's session and hands. Like retire_scrabble_session it is bound, under the games lock, to the
-- exact round the claim covers (claimed round counter AND status): a delayed request that was overtaken by another Play Again and
-- a start can never delete the NEWER round's session or hands.
create or replace function public.clear_uno_session(
  p_game_id text,
  p_sessions_played integer,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_game public.games%rowtype;
begin
  if p_game_id is null or p_sessions_played is null or p_status is null then
    raise exception 'clear_uno_session: game id, claimed round and status are required';
  end if;
  v_id := upper(p_game_id);
  select * into v_game from public.games where id = v_id for update;
  if not found or v_game.sessions_played is distinct from p_sessions_played or v_game.status is distinct from p_status then
    return jsonb_build_object('status', 'changed');
  end if;
  perform 1 from public.uno_sessions where game_id = v_id for update;
  delete from public.uno_player_hands where game_id = v_id;
  delete from public.uno_sessions where game_id = v_id;
  return jsonb_build_object('status', 'cleared');
end;
$$;

revoke execute on function public.clear_uno_session(text, integer, text) from public, anon, authenticated;
grant execute on function public.clear_uno_session(text, integer, text) to service_role;

-- ---- Scrabble ----

-- STARTING a round (a first start or a rematch) is ONE transaction under the games row lock: the previous racks and the
-- session are replaced AND the games row is flipped to `active` together. There is no half-started room: a failed start
-- changes nothing (the previous result stays intact and the next start simply deals again), so a start never needs a
-- "resume", and a flip can never be applied late to a round it did not deal. A second overlapping start finds the game
-- no longer `waiting` and answers `not_waiting` instead of interleaving its racks and bag with the first, and a seat
-- whose player row is gone (a leave cleaning up a reopened lobby) is `invalid` before anything is written.
create or replace function public.start_scrabble_game(
  p_game_id text,
  p_session_row jsonb,
  p_state_rows jsonb,
  -- the dictionary the deal's tiles were built for (the app always sends it): compared with the stored one under the lock
  p_dictionary_id text default null,
  -- true (the default): the deal must cover EVERY seated player of the game, as read under the lock. A tournament room that
  -- deals only its expected members (a stray joiner is never seated into the round) passes false.
  p_require_full_roster boolean default true,
  -- the round counter of the lobby the caller read: compared under the games lock
  p_sessions_played integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_status text;
  v_clock_mode text;
  v_clock_seconds integer;
  v_dictionary text;
  v_pending jsonb;
  v_timer integer;
  v_played integer;
  v_now timestamptz;
  v_session public.scrabble_sessions%rowtype;
  v_bad text;
  v_cols text;
  v_elem jsonb;
  v_turn uuid[];
  v_dealt uuid[];
begin
  if p_game_id is null or p_session_row is null or p_state_rows is null then
    raise exception 'start_scrabble_game: game id, session row and state rows are required';
  end if;
  v_id := upper(p_game_id);

  select status, scrabble_clock_mode, scrabble_clock_seconds, scrabble_dictionary_id, timer_seconds, finish_bookkeeping, sessions_played
    into v_status, v_clock_mode, v_clock_seconds, v_dictionary, v_timer, v_pending, v_played
    from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  -- PERMITTED GAME STATE: a start is only allowed while the game is `waiting` (a first start, or a rematch: Play Again
  -- puts the game back to `waiting` and keeps the finished session row until it is re-dealt). The deal and the flip to
  -- `active` commit together, so a `waiting` game never has a live round: any session row left under it is a finished
  -- result (or an orphan) and is replaced. A start that reaches this lock after another start (the game is `active`
  -- / `finished`) is refused here: it can neither re-deal a round in progress (that would reset every score) nor flip
  -- a finished one back.
  if v_status is distinct from 'waiting' then
    return jsonb_build_object('status', 'not_waiting');
  end if;
  -- The start belongs to the lobby the caller READ (its round counter): if the room was started, finished and reopened since, this
  -- stale request must not activate the new lobby that nobody asked to start.
  if p_sessions_played is not null and coalesce(v_played, 0) is distinct from p_sessions_played then
    return jsonb_build_object('status', 'round_changed');
  end if;
  select * into v_session from public.scrabble_sessions where game_id = v_id for update;

  -- The previous round's post-finish bookkeeping reads its player states by game id: a new deal would replace them under it.
  if v_pending is not null then
    return jsonb_build_object('status', 'bookkeeping_pending');
  end if;

  if jsonb_typeof(p_session_row) <> 'object' or jsonb_typeof(p_state_rows) <> 'array'
     or (case when jsonb_typeof(p_state_rows) = 'array' then jsonb_array_length(p_state_rows) end) = 0
     or p_session_row->>'phase' is distinct from 'playing' then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape');
  end if;
  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_row) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'scrabble_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_column: ' || v_bad);
  end if;
  if public.session_payload_nulls_required_column('scrabble_sessions', p_session_row) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column');
  end if;
  if not public.session_json_shapes_ok('scrabble_sessions', p_session_row) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape');
  end if;
  begin
    perform jsonb_populate_record(null::public.scrabble_sessions, p_session_row);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_value');
  end;

  for v_elem in select * from jsonb_array_elements(p_state_rows) loop
    -- shape first: an object with a well-formed player_id BEFORE any key scan or uuid cast (OR operands have no guaranteed order)
    if jsonb_typeof(v_elem) is distinct from 'object'
       or jsonb_typeof(v_elem->'player_id') is distinct from 'string'
       or (v_elem->>'player_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_row');
    end if;
    if false
       or exists (
         select 1 from jsonb_object_keys(v_elem) k
         where k not in ('player_id', 'rack', 'score', 'player_order', 'clock_ms_remaining', 'timed_out')
       )
       or (v_elem ? 'rack' and jsonb_typeof(v_elem->'rack') <> 'array')
       or (v_elem ? 'score' and (jsonb_typeof(v_elem->'score') <> 'number' or not public.scrabble_is_int4(v_elem->>'score')))
       or (v_elem ? 'player_order' and (jsonb_typeof(v_elem->'player_order') <> 'number' or not public.scrabble_is_int4(v_elem->>'player_order')))
       or (v_elem ? 'clock_ms_remaining' and (
            jsonb_typeof(v_elem->'clock_ms_remaining') not in ('number', 'null')
            or (jsonb_typeof(v_elem->'clock_ms_remaining') = 'number' and not public.scrabble_is_int4(v_elem->>'clock_ms_remaining'))))
       or (v_elem ? 'timed_out' and jsonb_typeof(v_elem->'timed_out') <> 'boolean')
       then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_row');
    end if;
    -- a rack is dealt to a SEATED player only: one that left (or turned spectator) after the caller read the roster is a
    -- RETRYABLE roster change, not a malformed payload
    if not exists (
         select 1 from public.players p
         where p.id = (v_elem->>'player_id')::uuid and p.game_id = v_id and coalesce(p.spectator, false) = false
       ) then
      return jsonb_build_object('status', 'invalid', 'reason', 'roster_changed');
    end if;
  end loop;
  if (select count(distinct (e->>'player_id')::uuid) from jsonb_array_elements(p_state_rows) e) <> jsonb_array_length(p_state_rows) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_row_duplicate');
  end if;

  -- Every seat in turn_order must be dealt a state row and vice versa (a round must never start on a seat with no rack).
  if array_ndims((jsonb_populate_record(null::public.scrabble_sessions, p_session_row)).turn_order) > 1 then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order_dimensions');
  end if;
  select array_agg(t order by t) into v_turn
    from unnest((jsonb_populate_record(null::public.scrabble_sessions, p_session_row)).turn_order) t;
  select array_agg(sid order by sid) into v_dealt
    from (select (e->>'player_id')::uuid as sid from jsonb_array_elements(p_state_rows) e) d;
  if v_turn is null or v_turn is distinct from v_dealt then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order_mismatch');
  end if;

  -- The deal was built from the lobby settings the caller READ earlier: under this lock they must still be the stored
  -- ones, or a round whose clock differs from games.scrabble_clock_mode (a standard deadline in a chess lobby, no whole-
  -- game cap) would be activated. A mismatch is refused and nothing is written.
  if coalesce(p_session_row->>'clock_mode', 'standard') is distinct from coalesce(v_clock_mode, 'standard')
     or (p_dictionary_id is not null and p_dictionary_id is distinct from v_dictionary)
     or exists (
       select 1 from jsonb_array_elements(p_state_rows) e
       where case when v_clock_mode = 'chess'
               -- the bank the stored settings RESOLVE to (the app's clamp): a stored value outside the allowed options,
               -- 0 included, is the 600-second default, and the comparison stays on
               then (e->>'clock_ms_remaining') is distinct from
                    ((case when v_clock_seconds in (180, 300, 600, 900, 1200, 1800) then v_clock_seconds else 600 end) * 1000)::text
               else e->'clock_ms_remaining' is not null and jsonb_typeof(e->'clock_ms_remaining') <> 'null' end
     ) then
    return jsonb_build_object('status', 'settings_changed');
  end if;
  -- ONE resolved clock mode for validation AND persistence: a deal that omits it must not keep the mode of the old
  -- (finished) session row it replaces.
  p_session_row := jsonb_set(p_session_row, '{clock_mode}', to_jsonb(coalesce(v_clock_mode, 'standard')));
  -- a deal that does not carry a board starts on the EMPTY 15 x 15 grid (the same grid emptyScrabbleBoard() builds): `[]` would
  -- make the first word placement read a row that does not exist
  if not (p_session_row ? 'board') then
    p_session_row := jsonb_set(p_session_row, '{board}',
      (select jsonb_agg((select jsonb_agg('null'::jsonb) from generate_series(1, 15))) from generate_series(1, 15)));
  end if;
  -- The turn index is resolved against the NEW rotation on insert AND update: an omitted index starts at seat 0 (it must not
  -- keep the finished session's index), a supplied one must name a seat of the rotation.
  if not (p_session_row ? 'current_turn_index') then
    p_session_row := jsonb_set(p_session_row, '{current_turn_index}', '0'::jsonb);
  end if;
  if jsonb_typeof(p_session_row->'current_turn_index') is distinct from 'number'
     or (p_session_row->>'current_turn_index') !~ '^[0-9]{1,9}$'
     or (p_session_row->>'current_turn_index')::integer
        >= coalesce(array_length((jsonb_populate_record(null::public.scrabble_sessions, p_session_row)).turn_order, 1), 0) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_index');
  end if;

  -- an absent flag is the default (the full roster is required): only an explicit false opts out
  if coalesce(p_require_full_roster, true) and exists (
    select 1 from public.players p
    where p.game_id = v_id and coalesce(p.spectator, false) = false
      and not exists (select 1 from jsonb_array_elements(p_state_rows) e where (e->>'player_id')::uuid = p.id)
  ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'roster_changed');
  end if;

  -- A seated player who is NOT dealt (a tournament room deals only its expected members) is not part of the round: the seat flag
  -- agrees with the dealt roster in the same transaction, so lobby counts and views never report a non-dealt seat as a player.
  update public.players p set spectator = true
    where p.game_id = v_id and coalesce(p.spectator, false) = false
      and not exists (select 1 from jsonb_array_elements(p_state_rows) e where (e->>'player_id')::uuid = p.id);

  delete from public.scrabble_player_state where game_id = v_id;
  insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order, clock_ms_remaining, timed_out)
    select v_id, (e->>'player_id')::uuid, coalesce(e->'rack', '[]'::jsonb), coalesce((e->>'score')::integer, 0),
           coalesce((e->>'player_order')::integer, 0), (e->>'clock_ms_remaining')::integer,
           coalesce((e->>'timed_out')::boolean, false)
    from jsonb_array_elements(p_state_rows) e;

  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_row) as k;
  -- The previous deal's session row goes and a FRESH one is inserted (as start_uno_game does): every column the deal does not name
  -- takes its table default (an empty board and bag, no winner, no tie, no passes, no last move), so no field of the finished
  -- round can survive a sparse rematch deal. The old row is locked first (the order apply_scrabble_move takes, above), the games lock is held.
  delete from public.scrabble_sessions where game_id = v_id;
  execute format(
    'insert into public.scrabble_sessions (game_id, %1$s) select $2, %1$s from jsonb_populate_record(null::public.scrabble_sessions, $1)',
    v_cols
  ) using p_session_row, v_id;

  -- The activation is part of the same transaction (and bound to this very deal, which holds the games lock).
  -- ONE timestamp for the activation (taken NOW, not at the transaction start): time spent waiting for the games lock
  -- counts against neither the round nor the first turn.
  v_now := clock_timestamp();
  update public.games
    set status = 'active',
        session_started_at = v_now,
        current_round_number = 1,
        rounds_count = 1,
        replay_pending = false
    where id = v_id and status = 'waiting';
  if not found then
    raise exception 'start_scrabble_game: game % could not be activated', v_id;
  end if;
  update public.scrabble_sessions
    set turn_deadline_at = case when clock_mode is distinct from 'chess' and coalesce(v_timer, 0) > 0
                                then v_now + make_interval(secs => v_timer) end,
        turn_started_at = case when clock_mode = 'chess' then v_now end
    where game_id = v_id;

  return jsonb_build_object('status', 'started');
end;
$$;

revoke execute on function public.start_scrabble_game(text, jsonb, jsonb, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.start_scrabble_game(text, jsonb, jsonb, text, boolean, integer) to service_role;

-- Play Again retires a session an Admin End left `playing` (and a stale clearer must never touch a NEWER round). The retirement
-- is bound, under the games lock every start also takes, to the exact round the Play Again claim covers: the games row must still
-- hold the claimed round counter AND the status the claim read. A request that was overtaken (another Play Again claimed the
-- next round, a start activated it) finds the identity changed and writes nothing.
create or replace function public.retire_scrabble_session(
  p_game_id text,
  p_sessions_played integer,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_game public.games%rowtype;
begin
  if p_game_id is null or p_sessions_played is null or p_status is null then
    raise exception 'retire_scrabble_session: game id, claimed round and status are required';
  end if;
  v_id := upper(p_game_id);
  select * into v_game from public.games where id = v_id for update;
  if not found or v_game.sessions_played is distinct from p_sessions_played or v_game.status is distinct from p_status then
    return jsonb_build_object('status', 'changed');
  end if;
  update public.scrabble_sessions
    set phase = 'finished', turn_deadline_at = null, turn_started_at = null
    where game_id = v_id and phase = 'playing';
  return jsonb_build_object('status', case when found then 'retired' else 'none' end);
end;
$$;

revoke execute on function public.retire_scrabble_session(text, integer, text) from public, anon, authenticated;
grant execute on function public.retire_scrabble_session(text, integer, text) to service_role;
