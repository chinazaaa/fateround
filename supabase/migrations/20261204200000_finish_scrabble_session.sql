-- Finishing a Scrabble (Word Tiles) round, and playing a move, in ONE transaction each.
--
-- A finish used to be several separate statements issued by the app (claim the session row, write the mover's rack / clock, write
-- every player's final score, flip games.status), each of which could be overtaken between two of them: a round published before its
-- scores landed, a host "end game" reporting success while the round was still running, a games flip that failed after the session
-- was saved finished and never got repaired. A move had the same shape in miniature (a session claim followed by a separate mover
-- write). None of those windows exists when the whole step is one transaction under a lock, so these functions are that
-- transaction. The app still computes the winner / tie / final scores in memory exactly as before and passes them as a payload; the
-- functions only VALIDATE and APPLY it.
--
-- Both functions take FOR UPDATE on the games row, then the scrabble_sessions row, then the round's scrabble_player_state rows in id
-- order (the order every function in this file takes: games -> session -> state), and decide against the CURRENT rows.
--
-- LOCK ORDER AND THE LEAVE (accepted limit, tied to slice S2). The leave (removeScrabblePlayer in the app, unchanged here) is not a
-- transaction: it is separate autocommit statements (session update, state delete, games flip, players delete), so it never holds
-- one table's lock while it waits for another's, and the "session before games" order of its statements cannot form a cycle with
-- the games -> session -> state order above. The only statement that touches several tables is the players delete: it holds the
-- leaver's players row and then (a) the games row (the players_touch_game_activity trigger) and (b) rows the ON DELETE actions
-- reach. A finish or move holds the games row first, so the players delete can wait for it; a cycle would need that finish to wait
-- for the leaver's players row in return, which it only does when it writes a foreign key to that player (a winner naming the
-- leaver). It cannot: the leave committed the shrunken rotation (a version bump) BEFORE its players delete, so a finish or move that
-- read an older version is `lost` under the lock (nothing written), one that read the new version names a winner outside the
-- rotation (`invalid`/`winner`, nothing written), and one that passed its checks first holds the session row, which the leave's
-- session update waits for, so the leave's players delete cannot have started. Hence no deadlock, and an aborted statement cannot
-- strand a round (the leave never leaves a state delete without its players delete beyond what dev's own non-atomic leave already
-- does, and the finish completes such a half-done departure itself). Moving the leave into one transaction with this order
-- (re-checking the game status under the lock before it deletes anything) is S2's job.
--
-- finish_scrabble_session():
--   * `p_round` (optional) names the round the caller decided about ({session_started_at, sessions_played, game_duration_seconds}); a
--     mismatch with the games row under the lock -> `lost` with reason `round` (distinct from a stale version), so an expiry decided
--     from a snapshot can never finish a LATER round after a rematch, or one whose time limit was extended.
--   * session already `finished`, or `updated_at` differs from the caller's expected value -> `lost` (the compare-and-swap, inside the
--     function). A finished round is never re-tallied or rewritten. A re-read tells the caller "someone else finished it" (finished and
--     published) from "a play moved the session and the round is still running".
--   * a `waiting` game has no live round -> `invalid` (`game_waiting`); a game that is no longer active (Admin End) accepts only the
--     bare finalization of its session, a gameplay finish is `lost` (`game_ended`).
--   * otherwise, atomically: the session patch AND the final phase (in the SAME update, so a realtime subscriber never sees the final
--     board as a running round), the player state writes (final scores, the mover's rack / clock), the completion of an interrupted
--     departure (the state rows of seats outside the round's rotation are deleted: a leave that committed the shrunken rotation and
--     stopped before deleting the seat can never block a finish retry), and the games-row flip (status finished, finished_at, and the
--     durable finish_bookkeeping marker owed by exactly this finish) -> `finished`.
--   * a malformed payload (a null, mistyped, duplicated or not-in-this-game player id, an unknown key, a rack or bag entry that is
--     not a single tile symbol, a patch that changes the rotation or the clock mode, a total tile count that changes, ...) -> `invalid`
--     with a `reason`, nothing written.
-- jsonb outcome: { status: finished | lost | invalid, games_flipped: bool, finished_at?, reason? }
--
-- apply_scrabble_move() claims the session by version and applies the session patch (bag, board, turn, ...) AND the mover's state
-- row (rack, score, clock) in ONE transaction. Without it a finish or another move could act on the new session version while the
-- player states still held the old rack / score (a round published from pre-move scores, an exchange that committed the bag but not
-- the rack). Outcome: applied | lost (stale version, the round is finished, or the game is not active) | invalid (a malformed
-- payload, an unknown / protected column, a move that tries to set phase `finished` -- only finish_scrabble_session ends a round).
--
-- Execute is revoked from public / anon / authenticated and granted to service_role only. NULL arguments for the required
-- parameters raise. Additive: new functions and a version trigger only, nothing existing is altered.
--
-- DEPLOY: this file contains `revoke execute` statements (on the NEW functions only; no column is revoked, so no installed mobile
-- build loses anything it reads, and none calls these functions). The CI revoke guard matches any `revoke`, so the environment's
-- MOBILE_ROLLOUT_ACK must list 20261204200000 before this migration is applied.
-- The new app image is gated on the result: build-push-image.yml runs scripts/ci/wait-for-db-functions.sh before the redeploy and
-- leaves the previous image running unless finish_scrabble_session AND apply_scrabble_move are both visible to PostgREST
-- (20261204190000, the version trigger, sorts first and is applied by the same `db push`).

-- A JSON number is a usable integer column value only when it is integer syntax AND fits the signed 32-bit range of the database
-- type it is written to (a nine-digit text check wrongly rejects 1000000000, which fits).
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

-- A tile symbol is ONE visible character (a letter of any edition, or '?' for a blank): the empty string, a multi-character string and
-- whitespace cannot be played, drawn or exchanged, so a rack or bag holding one is a malformed payload.
create or replace function public.scrabble_is_tile(p_text text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $fn$
  select coalesce(p_text ~ '^\S$', false)
$fn$;

revoke execute on function public.scrabble_is_tile(text) from public, anon, authenticated;
grant execute on function public.scrabble_is_tile(text) to service_role;

-- A JSON null aimed at a NOT NULL column is a malformed payload: it converts fine, and the UPDATE would then RAISE (outside any
-- handler) instead of answering `invalid`. The functions below reject it first, before writing.
create or replace function public.scrabble_patch_nulls_required_column(p_payload jsonb)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $fn$
  select exists (
    select 1
    from jsonb_each(p_payload) as e(k, v)
    join information_schema.columns c
      on c.table_schema = 'public' and c.table_name = 'scrabble_sessions' and c.column_name = e.k
    where e.v = 'null'::jsonb and c.is_nullable = 'NO'
  )
$fn$;

revoke execute on function public.scrabble_patch_nulls_required_column(jsonb) from public, anon, authenticated;
grant execute on function public.scrabble_patch_nulls_required_column(jsonb) to service_role;

-- The `last_move` the clients read (ScrabbleLastMove): {player_id: string, kind: play|exchange|pass, words: string[], score: integer,
-- tiles: [{row: integer, col: integer}]}. The board does `last_move?.tiles.some(...)`, so an object without `tiles` (or with a
-- mistyped field) crashes every client that renders the table. Every field is required; an unknown extra key is tolerated.
create or replace function public.scrabble_last_move_ok(p_move jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $fn$
  -- a missing key makes its jsonb_typeof / ->> comparison NULL (not false), which the `and` chain would carry out as NULL and
  -- `if not` would let through: coalesce so a missing required field is rejected
  select coalesce(case
    when jsonb_typeof(p_move) is distinct from 'object' then false
    else
      jsonb_typeof(p_move->'player_id') = 'string'
      and p_move->>'kind' in ('play', 'exchange', 'pass') and jsonb_typeof(p_move->'kind') = 'string'
      and case when jsonb_typeof(p_move->'words') = 'array'
           then not exists (select 1 from jsonb_array_elements(p_move->'words') w where jsonb_typeof(w) is distinct from 'string')
           else false end
      and jsonb_typeof(p_move->'score') = 'number' and public.scrabble_is_int4(p_move->>'score')
      and case when jsonb_typeof(p_move->'tiles') = 'array'
           then not exists (
             select 1 from jsonb_array_elements(p_move->'tiles') t
             where jsonb_typeof(t) is distinct from 'object'
                or jsonb_typeof(t->'row') is distinct from 'number' or not public.scrabble_is_int4(t->>'row')
                or jsonb_typeof(t->'col') is distinct from 'number' or not public.scrabble_is_int4(t->>'col'))
           else false end
  end, false)
$fn$;

revoke execute on function public.scrabble_last_move_ok(jsonb) from public, anon, authenticated;
grant execute on function public.scrabble_last_move_ok(jsonb) to service_role;

-- A jsonb column holds ONE shape (an array of tiles, a 15 x 15 grid): a number or a string stored there converts fine and only breaks
-- the next move that reads it. The functions reject a mistyped value as `invalid` before writing.
create or replace function public.scrabble_patch_shapes_ok(p_payload jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $fn$
  select case when jsonb_typeof(p_payload) is distinct from 'object' then true else
    -- the bag holds tile SYMBOLS (a null / number / empty entry would reach a rack and make the move that draws it unplayable)
    (not (p_payload ? 'bag') or case when jsonb_typeof(p_payload->'bag') = 'array' then
          not exists (
            select 1 from jsonb_array_elements(p_payload->'bag') t
            where jsonb_typeof(t) is distinct from 'string' or not public.scrabble_is_tile(t #>> '{}'))
        else false end)
    -- a board is the full 15 x 15 grid (an empty or ragged one makes the next placement read a row / cell that is not there)
    and (not (p_payload ? 'board') or case when jsonb_typeof(p_payload->'board') = 'array' then
          jsonb_array_length(p_payload->'board') = 15
          and not exists (
            select 1 from jsonb_array_elements(p_payload->'board') r
            where case when jsonb_typeof(r) = 'array' then jsonb_array_length(r) <> 15 else true end)
          -- a cell is empty (null) or a tile object with ONE visible letter (the next word read upper-cases it; an occupied square
          -- with an empty or multi-character letter contributes no / the wrong letter to a word) and a BOOLEAN isBlank (a string
          -- "false" is truthy to the client and would draw a normal tile as a blank). A blank on the board names the letter it stands
          -- for: '?' is the UNASSIGNED blank of a rack / the bag, and an occupied square holding it would read as '?' in later words
          and not exists (
            select 1
            from jsonb_array_elements(p_payload->'board') r,
              lateral jsonb_array_elements(case when jsonb_typeof(r) = 'array' then r else '[]'::jsonb end) cell
            where jsonb_typeof(cell) is distinct from 'null'
              and (jsonb_typeof(cell) is distinct from 'object' or jsonb_typeof(cell->'letter') is distinct from 'string'
                   or not public.scrabble_is_tile(cell->>'letter') or cell->>'letter' = '?'
                   or jsonb_typeof(cell->'isBlank') is distinct from 'boolean'))
        else false end)
    -- omitted and an explicit null are valid; an object must carry every field the clients read
    and (not (p_payload ? 'last_move') or jsonb_typeof(p_payload->'last_move') = 'null' or public.scrabble_last_move_ok(p_payload->'last_move'))
  end
$fn$;

revoke execute on function public.scrabble_patch_shapes_ok(jsonb) from public, anon, authenticated;
grant execute on function public.scrabble_patch_shapes_ok(jsonb) to service_role;

-- One state write ({player_id, score?, rack?, clock_ms_remaining?, timed_out?, stats?}) has the right SHAPE: an object with a
-- well-formed uuid player_id, only known keys, and the right type for each (a 32-bit integer score, a rack of tile strings, ...).
-- The shape is checked BEFORE any key scan or uuid cast (OR operands have no guaranteed evaluation order, and jsonb_object_keys /
-- ::uuid raise instead of answering `invalid`).
create or replace function public.scrabble_state_write_malformed(p_elem jsonb)
returns boolean
language plpgsql
immutable
set search_path = public, pg_temp
as $fn$
begin
  if jsonb_typeof(p_elem) is distinct from 'object'
     or jsonb_typeof(p_elem->'player_id') is distinct from 'string'
     or (p_elem->>'player_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return true;
  end if;
  return exists (select 1 from jsonb_object_keys(p_elem) k where k not in ('player_id', 'score', 'rack', 'clock_ms_remaining', 'timed_out', 'stats'))
    or (p_elem ? 'score' and (jsonb_typeof(p_elem->'score') is distinct from 'number' or not public.scrabble_is_int4(p_elem->>'score')))
    -- every tile is a tile symbol: a null / number / empty string would stay in the rack and no letter or blank could ever consume it
    or (p_elem ? 'rack' and case when jsonb_typeof(p_elem->'rack') = 'array'
         then exists (
           select 1 from jsonb_array_elements(p_elem->'rack') r
           where jsonb_typeof(r) is distinct from 'string' or not public.scrabble_is_tile(r #>> '{}'))
         else true end)
    or (p_elem ? 'clock_ms_remaining' and (
         jsonb_typeof(p_elem->'clock_ms_remaining') not in ('number', 'null')
         or (jsonb_typeof(p_elem->'clock_ms_remaining') = 'number' and not public.scrabble_is_int4(p_elem->>'clock_ms_remaining'))))
    or (p_elem ? 'timed_out' and jsonb_typeof(p_elem->'timed_out') is distinct from 'boolean')
    or (p_elem ? 'stats' and jsonb_typeof(p_elem->'stats') is distinct from 'object');
end;
$fn$;

revoke execute on function public.scrabble_state_write_malformed(jsonb) from public, anon, authenticated;
grant execute on function public.scrabble_state_write_malformed(jsonb) to service_role;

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

  -- games first, then the session, then the state rows by id (the order every function takes)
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
  -- round after a rematch): compare the round identity under the same lock.
  if p_round is not null then
    -- Every supplied field is validated BEFORE it is cast or compared (a malformed value is `invalid`, never a cast error); an
    -- omitted key is not compared, an explicit null is compared as NULL.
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
    -- The round identity (a rematch changes it) AND the time limit the expiry was decided with (a host extension changes it): a
    -- decision made about another round / an older limit must not finish this one.
    if (p_round ? 'sessions_played' and v_game.sessions_played is distinct from (p_round->>'sessions_played')::integer)
       or (p_round ? 'session_started_at' and v_game.session_started_at is distinct from (p_round->>'session_started_at')::timestamptz)
       or (p_round ? 'game_duration_seconds' and v_game.game_duration_seconds is distinct from (p_round->>'game_duration_seconds')::integer) then
      return jsonb_build_object('status', 'lost', 'reason', 'round', 'games_flipped', false);
    end if;
  end if;

  -- ---- structural validation of the payload (nothing is written until all of it passes) ----
  if jsonb_typeof(p_session_patch) is distinct from 'object' or jsonb_typeof(p_state_writes) is distinct from 'array' then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape', 'games_flipped', false);
  end if;

  -- the phase and the turn timing are set by the finish itself, and the clock mode is fixed when the round is dealt (changing it
  -- mid-round leaves no time banks / turn start for the new mode); a patch may not name them (or any identity column)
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
  if public.scrabble_patch_nulls_required_column(p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column', 'games_flipped', false);
  end if;
  if not public.scrabble_patch_shapes_ok(p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape', 'games_flipped', false);
  end if;
  -- every state write is a well-formed object and no player appears twice (their existence in THIS game is checked below, against
  -- the locked rows)
  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    if public.scrabble_state_write_malformed(v_elem) then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write', 'games_flipped', false);
    end if;
  end loop;
  if (select count(distinct (e->>'player_id')::uuid) from jsonb_array_elements(p_state_writes) e) <> jsonb_array_length(p_state_writes) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_write_duplicate', 'games_flipped', false);
  end if;

  -- A value that cannot be converted to its column type (a malformed uuid, ...) is `invalid`, never a raised error.
  begin
    v_next := jsonb_populate_record(v_session, p_session_patch);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end;
  -- the rotation is one-dimensional AND one-based (a `[2:3]={..}` array literal keeps its lower bound through jsonb_populate_record,
  -- and the turn logic indexes it from 1)
  if p_session_patch ? 'turn_order'
     and (array_ndims(v_next.turn_order) > 1 or array_lower(v_next.turn_order, 1) is distinct from 1) then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end if;
  -- the pass counter ends the round at its limit, so a supplied negative value could never reach it (zero resets it)
  if p_session_patch ? 'consecutive_passes' and v_next.consecutive_passes < 0 then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end if;

  -- A finish that lost its claim is `lost` (a 409 the caller can retry), never `invalid`: the version is compared BEFORE the checks
  -- below that depend on the current rows (a player who left after the caller read the session has no state row any more, so the same
  -- payload would otherwise fail its target check and surface as a server error). A round that is already finished is never
  -- re-tallied, rewritten or published here: the writer that finished it published it in the same transaction.
  if v_session.phase = 'finished' or v_session.updated_at <> p_expected_updated_at then
    return jsonb_build_object('status', 'lost', 'games_flipped', false);
  end if;
  -- Every state write must name a player with a state row in THIS game (the rows are the locked ones): a write naming a player of
  -- another game (or nobody) is `invalid`.
  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    if not exists (
         select 1 from public.scrabble_player_state st
         where st.game_id = v_id and st.player_id = (v_elem->>'player_id')::uuid
       ) then
      -- (A payload built against an older version never gets here: it was answered `lost` above, so a leaver's missing seat is a lost
      -- claim, not `invalid`. A current-version call keeps the `invalid`.)
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write', 'games_flipped', false);
    end if;
  end loop;

  -- a winner is a player of THIS game (a foreign or unknown id would raise a foreign-key violation at the write instead of `invalid`)
  -- AND a seat of the LOCKED rotation: a leave commits the shrunken rotation before it deletes the leaver's players row, and the
  -- engine ranks only seated players, so a departed seat can never be published as the winner (null, a tie, stays valid)
  if p_session_patch ? 'winner_player_id' and v_next.winner_player_id is not null
     and (not (v_next.winner_player_id = any (coalesce(v_session.turn_order, '{}'::uuid[])))
          or not exists (select 1 from public.players p where p.id = v_next.winner_player_id and p.game_id = v_id)) then
    return jsonb_build_object('status', 'invalid', 'reason', 'winner', 'games_flipped', false);
  end if;

  -- A round that has not been published as started cannot be finished: a `waiting` game has no live round, so a finish here would
  -- publish a winner before the game began.
  if v_game.status = 'waiting' then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_waiting', 'games_flipped', false);
  end if;
  -- A game that is no longer ACTIVE (ended otherwise by Admin End) has published its result: a GAMEPLAY finish (one that carries a
  -- patch or state writes) must not write a new one over it. Only the bare finalization of the session still lands.
  if v_game.status is distinct from 'active'
     and (p_session_patch is distinct from '{}'::jsonb or p_state_writes is distinct from '[]'::jsonb) then
    return jsonb_build_object('status', 'lost', 'reason', 'game_ended', 'games_flipped', false);
  end if;

  -- ---- validation continues (nothing is written until all of it passes; the patch's type conversion already ran above) ----
  -- A finish never changes the round's rotation (compared with the session row LOCKED above, not the caller's earlier read): a
  -- supplied rotation could add, substitute, duplicate or drop a seat. A patch without a rotation is the normal case.
  if p_session_patch ? 'turn_order' and v_next.turn_order is distinct from v_session.turn_order then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order', 'games_flipped', false);
  end if;

  -- (every state write was validated above: well-formed, a player of THIS game, no player twice)
  -- A finish keeps only the LOCKED rotation's state rows (the others are deleted below), so it may write only those: a write to a
  -- seat that already left (its row survives only until this finish deletes it) is `invalid`, never published as a finish.
  if exists (
       select 1 from jsonb_array_elements(p_state_writes) e
       where not ((e->>'player_id')::uuid = any (coalesce(v_session.turn_order, '{}'::uuid[])))
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_write', 'games_flipped', false);
  end if;
  -- the tiles of the round are conserved (bag + board + racks): a payload that creates or drops a tile is a bug, never a finish.
  -- Counted over the racks the finish KEEPS (the rotation's): the rack of a seat about to be deleted is not part of the round.
  if not public.scrabble_tiles_conserved(v_id, v_session, v_next, p_state_writes, true) then
    return jsonb_build_object('status', 'invalid', 'reason', 'tiles', 'games_flipped', false);
  end if;

  -- ---- apply, atomically ----
  -- The final phase rides in the SAME statement as the patch: realtime publishes each row update as it is committed-in-order, so a
  -- separate phase write would let a subscriber render the final board as a live round (running timer) until the second update.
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
  -- seat outside the rotation is not part of the finished round (the caller ranks only the seated players), so its row is deleted
  -- here, in the same transaction. A leave that stopped between its two steps therefore never blocks a finish retry, and the
  -- departing seat's old score is never read by the bookkeeping. (The leave's own later delete finds nothing to delete.)
  -- This recovers an interrupted departure only while the session is still PLAYING: a leave that already wrote phase = 'finished' and
  -- stopped before updating games is answered `lost` above and never reaches this cleanup (an already-finished session with an active
  -- games row stays outside this recovery path, as on dev).
  -- Accepted limit: the knockout scorer (tournament-scoring.ts, dev's) reads the room when the finish is bookkept; a departing seat
  -- whose players row still exists then scores 0, one whose row is already gone is omitted. That treatment follows dev's own leave
  -- (its finishing leave scores the leaver 0 before deleting the row; a later finish omits them); S2 makes the leave one function.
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

-- p_start_turn_clock stamps the NEXT turn's clock under the locks at the moment the move publishes (a standard deadline, or a chess
-- turn start): a deadline the caller computed before waiting for the games lock could already be (partly) spent when the move
-- becomes visible. The mover's own elapsed time is the caller's separate calculation.
create or replace function public.apply_scrabble_move(
  p_game_id text,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb,
  p_state_writes jsonb,
  p_start_turn_clock boolean default false
)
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

  -- games first, then the session, then the state rows by id (the order every function takes)
  select status, timer_seconds into v_game_status, v_timer from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  select * into v_session from public.scrabble_sessions where game_id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_missing');
  end if;
  perform 1 from public.scrabble_player_state where game_id = v_id order by id for update;

  if v_session.phase = 'finished' or v_session.updated_at <> p_expected_updated_at then
    return jsonb_build_object('status', 'lost');
  end if;
  -- a `waiting` game has no live round, so a move on a leftover session is refused instead of being applied to it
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
  -- the turn timing is stamped by this function (p_start_turn_clock), never supplied by the patch; the clock mode is fixed at deal time
  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_patch) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at', 'phase', 'turn_deadline_at', 'turn_started_at', 'clock_mode')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'scrabble_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_column: ' || v_bad);
  end if;
  if public.scrabble_patch_nulls_required_column(p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column');
  end if;
  if not public.scrabble_patch_shapes_ok(p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape');
  end if;
  -- A value that cannot be converted to its column type (a malformed uuid, ...) is `invalid`, never a raised error.
  begin
    v_next := jsonb_populate_record(v_session, p_session_patch);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end;
  -- an array column must be one-dimensional AND one-based (the turn logic indexes it from 1)
  if p_session_patch ? 'turn_order'
     and (array_ndims(v_next.turn_order) > 1 or array_lower(v_next.turn_order, 1) is distinct from 1) then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end if;
  -- the pass counter ends the round at its limit, so a supplied negative value could never reach it (zero resets it)
  if p_session_patch ? 'consecutive_passes' and v_next.consecutive_passes < 0 then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end if;
  -- an ordinary move never replaces the dealt rotation (compared with the session row locked above)
  if v_next.turn_order is distinct from v_session.turn_order then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_order');
  end if;
  -- the resulting turn index must name a seat of the rotation: an index that names no seat leaves a playing session nobody can act on
  if v_next.current_turn_index is null or v_next.current_turn_index < 0
     or v_next.current_turn_index >= coalesce(array_length(v_next.turn_order, 1), 0)
     or exists (select 1 from unnest(v_next.turn_order) t where t is null) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_index');
  end if;

  -- a winner is a player of THIS game (a foreign or unknown id would raise a foreign-key violation at the write instead of `invalid`)
  if p_session_patch ? 'winner_player_id' and v_next.winner_player_id is not null
     and (not (v_next.winner_player_id = any (coalesce(v_session.turn_order, '{}'::uuid[])))
          or not exists (select 1 from public.players p where p.id = v_next.winner_player_id and p.game_id = v_id)) then
    return jsonb_build_object('status', 'invalid', 'reason', 'winner');
  end if;

  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    -- the shape (including the uuid text) is judged in its own statement: OR operands have no guaranteed evaluation order, and the
    -- cast below must never see a malformed player_id
    if public.scrabble_state_write_malformed(v_elem) then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write');
    end if;
    if not exists (
         select 1 from public.scrabble_player_state st
         where st.game_id = v_id and st.player_id = (v_elem->>'player_id')::uuid
       ) then
      return jsonb_build_object('status', 'invalid', 'reason', 'state_write');
    end if;
  end loop;
  if (select count(distinct (e->>'player_id')::uuid) from jsonb_array_elements(p_state_writes) e) <> jsonb_array_length(p_state_writes) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_write_duplicate');
  end if;
  -- A move writes only the rotation's seats (a seat a half-done leave already dropped from the rotation is no part of the round: a
  -- tile moved into its rack would be dropped by the finish), and its tiles are counted over those racks, as the finish counts them.
  if exists (
       select 1 from jsonb_array_elements(p_state_writes) e
       where not ((e->>'player_id')::uuid = any (coalesce(v_session.turn_order, '{}'::uuid[])))
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'state_write');
  end if;
  -- the tiles of the round are conserved (bag + board + racks): a payload that creates or drops a tile is a bug, never a move
  if not public.scrabble_tiles_conserved(v_id, v_session, v_next, p_state_writes, true) then
    return jsonb_build_object('status', 'invalid', 'reason', 'tiles');
  end if;

  -- The state rows are written FIRST and the session row LAST, with the NEXT turn's clock in the SAME update as the turn index:
  -- the deadline starts at the moment the move publishes (a lock wait on a state row never spends the next turn's time), and a
  -- subscriber never receives a new turn paired with the previous turn's deadline.
  for v_elem in select * from jsonb_array_elements(p_state_writes) loop
    update public.scrabble_player_state
      set score = coalesce((v_elem->>'score')::integer, score),
          rack = coalesce(v_elem->'rack', rack),
          clock_ms_remaining = case when v_elem ? 'clock_ms_remaining' then (v_elem->>'clock_ms_remaining')::integer else clock_ms_remaining end,
          timed_out = coalesce((v_elem->>'timed_out')::boolean, timed_out),
          stats = coalesce(v_elem->'stats', stats)
      where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
  end loop;

  -- A turn change ALWAYS stamps the new seat's clock (a caller that moves the index without the flag must not hand the next seat the
  -- previous seat's deadline); the flag also starts it for a handoff that returns to the same seat.
  if coalesce(p_start_turn_clock, false) or v_next.current_turn_index is distinct from v_session.current_turn_index then
    p_session_patch := p_session_patch || jsonb_build_object(
      'turn_deadline_at',
      case when v_next.clock_mode is distinct from 'chess' and coalesce(v_timer, 0) > 0
           then to_jsonb(clock_timestamp() + make_interval(secs => v_timer)) else 'null'::jsonb end,
      'turn_started_at',
      case when v_next.clock_mode = 'chess' then to_jsonb(clock_timestamp()) else 'null'::jsonb end
    );
  end if;
  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  if v_cols is not null then
    execute format(
      'update public.scrabble_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.scrabble_sessions, $1)) where s.game_id = $2',
      v_cols
    ) using p_session_patch, v_id;
  else
    -- an empty patch still advances the version (the move happened)
    update public.scrabble_sessions set updated_at = updated_at where game_id = v_id;
  end if;

  return jsonb_build_object('status', 'applied');
end;
$$;

revoke execute on function public.apply_scrabble_move(text, timestamptz, jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.apply_scrabble_move(text, timestamptz, jsonb, jsonb, boolean) to service_role;

-- The lease-fenced trophy-facts write also refuses a Scrabble round that a LATER finished round has replaced. A bookkeeping run that
-- stalled after its checks can resume once Play Again dealt a new round that finished through a path that does not take the lease
-- (a leave): the lease owner still matches, but the facts it holds describe the new round and would be stored under the old round's
-- `finished_at` (the upsert overwrites the key). A cleared stamp (Play Again reopened the room, the finished state still in place)
-- is NOT a later round and still writes. `superseded` is a settled answer: the caller completes its marker (nothing is retried).
-- Other game types keep the behaviour of 20261203400000 unchanged.
create or replace function public.upsert_round_facts_fenced(
  p_game_id text,
  p_owner uuid,
  p_finished_at timestamptz,
  p_rows jsonb
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_marker jsonb;
  v_type text;
  v_current timestamptz;
begin
  select g.finish_bookkeeping, g.game_type, g.finished_at into v_marker, v_type, v_current
    from public.games g where g.id = p_game_id for update;
  if p_owner is not null and (v_marker is null or v_marker->>'owner' is distinct from p_owner::text) then
    return 'not_owner';
  end if;
  if v_type = 'scrabble' and v_current is not null and v_current is distinct from p_finished_at then
    return 'superseded';
  end if;

  insert into public.round_facts (game_id, player_id, finished_at, facts)
  select p_game_id, (r->>'player_id')::uuid, p_finished_at, coalesce(r->'facts', '{}'::jsonb)
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
  on conflict (game_id, player_id, finished_at) do update set facts = excluded.facts;
  return 'written';
end;
$$;

revoke execute on function public.upsert_round_facts_fenced(text, uuid, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.upsert_round_facts_fenced(text, uuid, timestamptz, jsonb) to service_role;
