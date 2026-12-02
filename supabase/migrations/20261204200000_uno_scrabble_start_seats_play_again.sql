-- Binding the UNO / Scrabble START, the seats and Play Again to the lobby they were built for.
--
-- Follows 20261204000000_finish_uno_session.sql / 20261204100000_finish_scrabble_session.sql (the finish / move / leave /
-- ATOMIC START functions: start_uno_game and start_scrabble_game are defined there, once). Everything below is a new function or
-- trigger; the only behaviour it adds to an existing table is the seat guards.
--
-- Seat guards: a trigger refuses a non-spectator player insert
-- once the lobby has closed (the game is no longer `waiting`), and another refuses turning a spectator into a seat while a
-- round is RUNNING; both raise error code UF409, which the join / ready / promote routes answer as a retryable 409.
-- Everything else here is new functions.


-- ---- Seats ----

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
  -- Defence in depth: the Play Again CLAIM already refuses a round whose post-finish bookkeeping is owed (its update names an absent
  -- marker). This delete refuses it too, on the same locked row, so no caller can ever drop the session and hands the bookkeeping reads.
  if v_game.finish_bookkeeping is not null then
    return jsonb_build_object('status', 'bookkeeping_pending');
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
  -- the same defence in depth as clear_uno_session: nothing is retired while the finished round's bookkeeping is owed
  if v_game.finish_bookkeeping is not null then
    return jsonb_build_object('status', 'bookkeeping_pending');
  end if;
  update public.scrabble_sessions
    set phase = 'finished', turn_deadline_at = null, turn_started_at = null
    where game_id = v_id and phase = 'playing';
  return jsonb_build_object('status', case when found then 'retired' else 'none' end);
end;
$$;

revoke execute on function public.retire_scrabble_session(text, integer, text) from public, anon, authenticated;
grant execute on function public.retire_scrabble_session(text, integer, text) to service_role;

-- ---- Play Again: one claim at a time, and every destructive step bound to it ----

-- The marker of a Play Again that has CLAIMED the finished round and has not finished resetting it (the claim's own timestamp, which
-- doubles as the claim's identity). The claim update names an absent (or expired) marker, so a second request that reads the game
-- after the first claim cannot stack a second claim on it; the final reset clears it; a request that dies mid-way leaves a lease the
-- next claim may take over once it has expired.
alter table public.games add column if not exists play_again_claimed_at timestamptz;

-- The generic round wipe of Play Again (votes, confessions, rounds and everything keyed to them, the lobby-submitted names, the
-- hot-seat entries) and, when the host swapped the name list, that swap. It is ONE transaction under the games row lock, bound to
-- the exact claim the request holds (claimed round counter, status AND claim marker): a request that was overtaken (another claim
-- took the lease over, a start opened the next round, a finish owes its bookkeeping) finds the identity changed and writes NOTHING,
-- so a delayed Play Again can never delete a later round's rows.
create or replace function public.play_again_clear_round(
  p_game_id text,
  p_sessions_played integer,
  p_status text,
  p_claim_token timestamptz,
  p_replace_participants jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_game public.games%rowtype;
  v_host_ids uuid[];
begin
  if p_game_id is null or p_sessions_played is null or p_status is null or p_claim_token is null then
    raise exception 'play_again_clear_round: game id, claimed round, status and claim marker are required';
  end if;
  v_id := upper(p_game_id);
  select * into v_game from public.games where id = v_id for update;
  if not found
     or v_game.sessions_played is distinct from p_sessions_played
     or v_game.status is distinct from p_status
     or v_game.play_again_claimed_at is distinct from p_claim_token then
    return jsonb_build_object('status', 'changed');
  end if;
  -- the same defence in depth as clear_uno_session: nothing is wiped while the finished round's bookkeeping is owed
  if v_game.finish_bookkeeping is not null then
    return jsonb_build_object('status', 'bookkeeping_pending');
  end if;

  if p_replace_participants is not null then
    select coalesce(array_agg(id), '{}'::uuid[]) into v_host_ids
      from public.participants where game_id = v_id and submitted_by_player_id is null;
    update public.players set participant_id = null where game_id = v_id and participant_id = any (v_host_ids);
    delete from public.participants where game_id = v_id and submitted_by_player_id is null;
    insert into public.participants (game_id, name, gender, display_order)
      select v_id, e.value ->> 'name', coalesce(e.value ->> 'gender', 'female'), (e.ordinality - 1)::integer
        from jsonb_array_elements(p_replace_participants) with ordinality as e(value, ordinality);
  end if;

  delete from public.votes where game_id = v_id;
  delete from public.confessions where game_id = v_id;
  delete from public.rounds where game_id = v_id;
  delete from public.wst_quote_pool where game_id = v_id;
  delete from public.player_questions where game_id = v_id;
  delete from public.participants where game_id = v_id and submitted_by_player_id is not null;
  delete from public.hot_seat_submissions where game_id = v_id;
  return jsonb_build_object('status', 'cleared');
end;
$$;

revoke execute on function public.play_again_clear_round(text, integer, text, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.play_again_clear_round(text, integer, text, timestamptz, jsonb) to service_role;
