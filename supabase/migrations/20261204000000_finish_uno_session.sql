-- Finishing an Uno round in ONE transaction.
--
-- A finish used to be several separate statements issued by the app (claim the session row, write the final
-- hand rows, add the round's series points, flip games.status, delete a leaver's rows), each of which could be
-- overtaken between two of them: a hand written before a claim that then lost (a duplicated card), series points
-- awarded twice by two expiries, a round published before its hands landed, a ranking computed from rows that
-- another request had already changed. None of those windows exists when the whole finish is one transaction
-- under a lock, so this function is that transaction. The app still computes the ranking, hands and points in
-- memory exactly as before and passes the result as a payload; the function only VALIDATES and APPLIES it.
--
-- finish_uno_session() takes FOR UPDATE on the games row and then the uno_sessions row, and decides against the
-- CURRENT rows:
--   * `p_round` (optional) names the round the caller decided about ({session_started_at, sessions_played}); a
--     mismatch with the games row under the lock -> `lost` (reason `round`), so an expiry decided from a snapshot can never finish a
--     LATER round after a rematch.
--   * session already `finished`  -> `already_finished`. Nothing is re-ranked, no hand is rewritten, no series
--     points are awarded, and NO player is removed from the published result; the only thing completed is the
--     games-row flip, and only for a game that is still `active` (a replayed game is back to `waiting`). This is
--     the repair path for a finish whose games flip failed.
--   * `updated_at` differs from the caller's expected value -> `lost` (the compare-and-swap, now inside the
--     function: a stale caller changes nothing).
--   * otherwise, atomically: the session patch (+ phase finished, turn_deadline_at null), the final hand rows /
--     stats, the series points (added in SQL, only while scoring is on and no series winner exists), the
--     spectator flags, the optional removal of a leaver's hand row, and the games-row flip (status
--     finished, finished_at, and the durable finish_bookkeeping marker owed by exactly this finish, the same
--     tracked mechanism game-finish.ts / settle_host_leave use) -> `finished`. A leaver's SEAT (the players row) is
--     NOT deleted here: the post-finish bookkeeping (room points, round facts) reads players to find the room members
--     to credit, so the seat is carried in that marker (`leaver`) and deleted together with it, see the end of this file.
--   * a malformed payload (non-object patch, unknown / protected column, a hand / series / spectator / removal entry
--     that is null, mistyped, duplicated or not part of THIS game) -> `invalid` with a `reason`, nothing written.
-- jsonb outcome: { status: finished | already_finished | lost | invalid, games_flipped: bool, finished_at?, reason? }
--
-- Execute is revoked from public / anon / authenticated and granted to service_role only (the API routes call it
-- with the service role). NULL arguments for the required parameters raise.
--
-- A NON-finishing move is the same shape in miniature, and so the same atomicity applies: apply_uno_move() claims the
-- session by version, applies the session patch AND the move's hand / stats rows AND the out player's spectator flag in
-- ONE transaction. Without it a move was a session claim followed by separate hand writes, and another request (a finish
-- computing its award, a leave, the next player's move) could act on the new session version while the hands still held
-- the old cards. Outcome: applied | lost (stale version, or the round is already finished) | invalid (malformed payload,
-- unknown / protected column, a move that tries to set phase `finished` -- only finish_uno_session ends a round).
-- A hand write for a player who has since left matches no row and is ignored (the move is not rejected for it);
-- null / mistyped / duplicated ids are rejected exactly as in the finish function.
--
-- Everything here is new functions, except complete_finish_bookkeeping / fail_finish_bookkeeping, which are re-created at the end of
-- this file (unchanged unless the marker carries a `leaver`).

-- A JSON null aimed at a NOT NULL column is a malformed payload: it converts fine, and the UPDATE / INSERT would then
-- RAISE (outside any handler) instead of answering `invalid`. The functions below reject it first, before writing.
create or replace function public.session_payload_nulls_required_column(p_table text, p_payload jsonb)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $fn$
  select exists (
    select 1
    from jsonb_each(p_payload) as e(k, v)
    join information_schema.columns c
      on c.table_schema = 'public' and c.table_name = p_table and c.column_name = e.k
    where e.v = 'null'::jsonb and c.is_nullable = 'NO'
  )
$fn$;

revoke execute on function public.session_payload_nulls_required_column(text, jsonb) from public, anon, authenticated;
grant execute on function public.session_payload_nulls_required_column(text, jsonb) to service_role;

-- A hand is an array of card OBJECTS that each carry a string id: `[null]` or `[1]` stores fine and breaks the next card lookup.
create or replace function public.uno_cards_malformed(p_cards jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $fn$
  select case when jsonb_typeof(p_cards) = 'array' then
    exists (select 1 from jsonb_array_elements(p_cards) c where jsonb_typeof(c) is distinct from 'object' or jsonb_typeof(c->'id') is distinct from 'string')
  else false end
$fn$;

revoke execute on function public.uno_cards_malformed(jsonb) from public, anon, authenticated;
grant execute on function public.uno_cards_malformed(jsonb) to service_role;

-- A jsonb column holds ONE shape (an array of tiles / cards, an object): a number or a string stored there converts fine and only
-- breaks the next move that spreads it. The functions reject a mistyped value as `invalid` before writing.
create or replace function public.session_json_shapes_ok(p_table text, p_payload jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $fn$
  select case when jsonb_typeof(p_payload) is distinct from 'object' then true else
    (case p_table
      when 'scrabble_sessions' then
        -- the bag holds tile STRINGS (a null / number entry would reach a rack and make the move that draws it unplayable)
        (not (p_payload ? 'bag') or case when jsonb_typeof(p_payload->'bag') = 'array' then
              not exists (select 1 from jsonb_array_elements(p_payload->'bag') t where jsonb_typeof(t) is distinct from 'string')
            else false end)
        -- a board is the full 15 x 15 grid (an empty or ragged one makes the next placement read a row / cell that is not there)
        and (not (p_payload ? 'board') or case when jsonb_typeof(p_payload->'board') = 'array' then
              jsonb_array_length(p_payload->'board') = 15
              and not exists (
                select 1 from jsonb_array_elements(p_payload->'board') r
                where case when jsonb_typeof(r) = 'array' then jsonb_array_length(r) <> 15 else true end)
              -- a cell is empty (null) or a tile object with a STRING letter (the next word read upper-cases it)
              and not exists (
                select 1
                from jsonb_array_elements(p_payload->'board') r,
                  lateral jsonb_array_elements(case when jsonb_typeof(r) = 'array' then r else '[]'::jsonb end) cell
                where jsonb_typeof(cell) is distinct from 'null'
                  and (jsonb_typeof(cell) is distinct from 'object' or jsonb_typeof(cell->'letter') is distinct from 'string'))
            else false end)
        and (not (p_payload ? 'last_move') or jsonb_typeof(p_payload->'last_move') in ('object', 'null'))
      when 'uno_sessions' then
        (not (p_payload ? 'draw_pile') or (jsonb_typeof(p_payload->'draw_pile') = 'array' and not public.uno_cards_malformed(p_payload->'draw_pile')))
        and (not (p_payload ? 'discard_pile') or (jsonb_typeof(p_payload->'discard_pile') = 'array' and not public.uno_cards_malformed(p_payload->'discard_pile')))
        and (not (p_payload ? 'left_player_ids') or jsonb_typeof(p_payload->'left_player_ids') = 'array')
        and (not (p_payload ? 'last_play_cards') or jsonb_typeof(p_payload->'last_play_cards') in ('array', 'null'))
        and (not (p_payload ? 'top_card') or jsonb_typeof(p_payload->'top_card') in ('object', 'null'))
      else true end)
  end
$fn$;

revoke execute on function public.session_json_shapes_ok(text, jsonb) from public, anon, authenticated;
grant execute on function public.session_json_shapes_ok(text, jsonb) to service_role;

create or replace function public.finish_uno_session(
  p_game_id text,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb,
  p_hand_writes jsonb,
  p_series jsonb default null,
  p_spectator_ids uuid[] default null,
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
  v_session public.uno_sessions%rowtype;
  v_now timestamptz;
  v_bad text;
  v_cols text;
  v_elem jsonb;
  v_winner text;
  v_winner_uuid uuid;
  v_points integer;
  v_totals jsonb;
  v_total integer;
  v_flipped boolean;
  v_markers jsonb;
begin
  if p_game_id is null or p_expected_updated_at is null or p_session_patch is null or p_hand_writes is null then
    raise exception 'finish_uno_session: game id, expected version, session patch and hand writes are required';
  end if;
  v_id := upper(p_game_id);

  select * into v_game from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing', 'games_flipped', false);
  end if;
  select * into v_session from public.uno_sessions where game_id = v_id for update;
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
            or (jsonb_typeof(p_round->'sessions_played') = 'number' and (p_round->>'sessions_played') ~ '^-?[0-9]{1,9}$')))
       or (p_round ? 'game_duration_seconds' and not (
            jsonb_typeof(p_round->'game_duration_seconds') = 'null'
            or (jsonb_typeof(p_round->'game_duration_seconds') = 'number' and (p_round->>'game_duration_seconds') ~ '^-?[0-9]{1,9}$')))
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

  -- Already finished: never re-rank / re-award / rewrite, and never remove a player from a published result.
  -- Only complete the flip of a game that is still ACTIVE (a replayed game is back to `waiting` and keeps this
  -- finished session row until it is re-dealt: a stale request must not finish it again).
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
  -- A game that was ended otherwise (Admin End) while this leave was pending: the result is published, so the leaver keeps
  -- the seat. The caller decides the seat again through the lobby function, which retains it. A finish WITHOUT a removal still
  -- lands on the session (the game row is simply not flipped).
  if p_remove_player_id is not null and v_game.status = 'finished' then
    return jsonb_build_object('status', 'retained', 'games_flipped', false);
  end if;
  -- A game that is no longer ACTIVE (ended otherwise by Admin End) has published its result: a GAMEPLAY finish (one that carries a
  -- patch, hand writes, series points or spectator flags) must not write a new one over it. Only the bare finalization of the
  -- session (nothing but the phase) still lands, without flipping the game.
  if v_game.status is distinct from 'active'
     and (p_session_patch is distinct from '{}'::jsonb or p_hand_writes is distinct from '[]'::jsonb
          or p_series is not null or p_spectator_ids is not null) then
    return jsonb_build_object('status', 'lost', 'reason', 'game_ended', 'games_flipped', false);
  end if;

  -- ---- validation (nothing is written until all of it passes) ----
  if jsonb_typeof(p_session_patch) <> 'object' or jsonb_typeof(p_hand_writes) <> 'array' then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape', 'games_flipped', false);
  end if;

  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_patch) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at', 'phase')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'uno_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_column: ' || v_bad, 'games_flipped', false);
  end if;
  if public.session_payload_nulls_required_column('uno_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column', 'games_flipped', false);
  end if;
  if not public.session_json_shapes_ok('uno_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape', 'games_flipped', false);
  end if;
  -- A value that cannot be converted to its column type (a malformed uuid, ...) is `invalid`, never a raised error.
  begin
    perform jsonb_populate_record(null::public.uno_sessions, p_session_patch);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end;
  -- an array column must be one-dimensional (array_remove and the turn logic assume it)
  if p_session_patch ? 'turn_order'
     and array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).turn_order) > 1 then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end if;

  -- Every hand write: an object, a non-null uuid-shaped player_id that holds a hand row in THIS game, only known keys,
  -- and no player twice.
  for v_elem in select * from jsonb_array_elements(p_hand_writes) loop
    -- shape first: the element is an object with a well-formed player_id BEFORE any key scan or uuid cast (OR operands have no
    -- guaranteed evaluation order, and jsonb_object_keys / ::uuid raise instead of answering `invalid`)
    if jsonb_typeof(v_elem) is distinct from 'object'
       or (v_elem->>'player_id') is null
       or jsonb_typeof(v_elem->'player_id') <> 'string'
       or (v_elem->>'player_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'hand_write', 'games_flipped', false);
    end if;
    if false
       or exists (select 1 from jsonb_object_keys(v_elem) k where k not in ('player_id', 'cards', 'stats'))
       or (v_elem ? 'cards' and jsonb_typeof(v_elem->'cards') <> 'array')
       or (v_elem ? 'cards' and public.uno_cards_malformed(v_elem->'cards'))
       or (v_elem ? 'stats' and jsonb_typeof(v_elem->'stats') <> 'object')
       or not exists (
         select 1 from public.uno_player_hands h where h.game_id = v_id and h.player_id = (v_elem->>'player_id')::uuid
       ) then
      return jsonb_build_object('status', 'invalid', 'reason', 'hand_write', 'games_flipped', false);
    end if;
  end loop;
  if (select count(distinct (e->>'player_id')::uuid) from jsonb_array_elements(p_hand_writes) e) <> jsonb_array_length(p_hand_writes) then
    return jsonb_build_object('status', 'invalid', 'reason', 'hand_write_duplicate', 'games_flipped', false);
  end if;

  if p_series is not null then
    -- IS DISTINCT FROM: a missing key makes jsonb_typeof() NULL, and a plain `<>` would let that through.
    if jsonb_typeof(p_series) is distinct from 'object'
       or jsonb_typeof(p_series->'winner_id') is distinct from 'string'
       or coalesce(p_series->>'winner_id', '') = ''
       or jsonb_typeof(p_series->'points') is distinct from 'number'
       or (p_series->>'points') !~ '^[0-9]{1,9}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'series', 'games_flipped', false);
    end if;
    -- The winner is parsed ONCE: membership is compared as a uuid and the canonical text is the score key, so two
    -- spellings of one player (upper / lower case) can neither be rejected nor accumulate under two keys.
    begin
      v_winner_uuid := (p_series->>'winner_id')::uuid;
    exception when others then
      return jsonb_build_object('status', 'invalid', 'reason', 'series', 'games_flipped', false);
    end;
    if not exists (select 1 from public.uno_player_hands h where h.game_id = v_id and h.player_id = v_winner_uuid) then
      return jsonb_build_object('status', 'invalid', 'reason', 'series', 'games_flipped', false);
    end if;
  end if;

  -- A NULL element matches no player, so it is rejected by the same test.
  if p_spectator_ids is not null and (
       array_ndims(p_spectator_ids) > 1
       or (select count(distinct sid) from unnest(p_spectator_ids) sid) <> cardinality(p_spectator_ids)
       or exists (
         select 1 from unnest(p_spectator_ids) sid
         where not exists (select 1 from public.players p where p.id = sid and p.game_id = v_id)
       )
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'spectators', 'games_flipped', false);
  end if;
  if p_remove_player_id is not null
     and not exists (select 1 from public.players p where p.id = p_remove_player_id and p.game_id = v_id) then
    return jsonb_build_object('status', 'invalid', 'reason', 'remove_player', 'games_flipped', false);
  end if;

  -- A TEAM-UP departure that ends the round keeps the locked rotation exactly (team membership is seat parity and the published result
  -- reads its teams from it): a patch that changes it is rejected before anything is written, as leave_uno_seat does. An ordinary
  -- finishing leave may compact the rotation.
  if p_remove_player_id is not null
     and coalesce(v_game.uno_team_mode, false) and coalesce(v_game.uno_mode, 'classic') <> 'no_mercy'
     and p_session_patch ? 'turn_order'
     and (jsonb_populate_record(v_session, p_session_patch)).turn_order is distinct from v_session.turn_order then
    return jsonb_build_object('status', 'invalid', 'reason', 'seat_not_removed', 'games_flipped', false);
  end if;

  -- ...and its departure markers are exactly the locked ones plus the departing seat's own (the same rule as leave_uno_seat): a marker
  -- for any other seat would let the later cleanup delete a retained seat, a dropped marker would orphan an earlier departure. A patch
  -- that OMITS the markers keeps the locked ones, which must then already name the departing seat: the rule never depends on the key.
  if p_remove_player_id is not null
     and coalesce(v_game.uno_team_mode, false) and coalesce(v_game.uno_mode, 'classic') <> 'no_mercy' then
    v_markers := case when p_session_patch ? 'left_player_ids' then p_session_patch->'left_player_ids'
                      else v_session.left_player_ids end;
    -- the markers are a JSON array of strings (a JSON null element is no marker: the membership scan below would skip it),
    -- checked BEFORE any element scan
    if jsonb_typeof(v_markers) is distinct from 'array'
       or exists (select 1 from jsonb_array_elements(v_markers) e where jsonb_typeof(e) is distinct from 'string')
       or not (v_markers ? p_remove_player_id::text)
       or not (v_markers @> coalesce(v_session.left_player_ids, '[]'::jsonb))
       or exists (
         select 1 from jsonb_array_elements_text(v_markers) m
         where m <> p_remove_player_id::text and not (coalesce(v_session.left_player_ids, '[]'::jsonb) ? m)
       ) then
      return jsonb_build_object('status', 'invalid', 'reason', 'seat_not_removed', 'games_flipped', false);
    end if;
  end if;

  -- Only the validated Team-Up finishing leave (above) may write a departure marker. Any other finish keeps the LOCKED markers: a
  -- gameplay finish that named a seat in left_player_ids would publish that seat as departed although it never left, and the cleanup
  -- that follows the bookkeeping reads a marker as a committed departure and deletes the seat and its hand. An omitted or unchanged
  -- list is the normal case.
  if p_session_patch ? 'left_player_ids'
     and not (p_remove_player_id is not null
              and coalesce(v_game.uno_team_mode, false) and coalesce(v_game.uno_mode, 'classic') <> 'no_mercy')
     and (jsonb_populate_record(v_session, p_session_patch)).left_player_ids is distinct from v_session.left_player_ids then
    return jsonb_build_object('status', 'invalid', 'reason', 'departures_changed', 'games_flipped', false);
  end if;

  -- ---- apply, atomically ----
  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  if v_cols is not null then
    execute format(
      'update public.uno_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.uno_sessions, $1)) where s.game_id = $2',
      v_cols
    ) using p_session_patch, v_id;
  end if;
  update public.uno_sessions set phase = 'finished', turn_deadline_at = null where game_id = v_id;

  for v_elem in select * from jsonb_array_elements(p_hand_writes) loop
    update public.uno_player_hands
      set cards = coalesce(v_elem->'cards', cards),
          stats = coalesce(v_elem->'stats', stats)
      where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
  end loop;

  -- Series points: added here, against the CURRENT totals, only while scoring is on and no series winner exists.
  if p_series is not null and v_game.uno_series_scoring = true and v_game.uno_series_winner_id is null then
    v_winner := v_winner_uuid::text;
    v_points := (p_series->>'points')::integer;
    v_totals := coalesce(v_game.uno_series_scores, '{}'::jsonb);
    v_total := coalesce((v_totals->>v_winner)::integer, 0) + v_points;
    v_totals := jsonb_set(v_totals, array[v_winner], to_jsonb(v_total));
    update public.games
      set uno_series_scores = v_totals,
          uno_series_winner_id = case when v_total >= v_game.uno_series_target then v_winner else uno_series_winner_id end
      where id = v_id;
  end if;

  if p_spectator_ids is not null then
    update public.players set spectator = true where game_id = v_id and id = any (p_spectator_ids);
  end if;

  if p_remove_player_id is not null then
    -- An ordinary round compacts: the published rotation never lists the removed seat, whatever the patch said. A TEAM-UP round
    -- keeps the leaver's position (team membership is seat parity and the published result reads its teams from the rotation);
    -- the departure stays marked in left_player_ids and only the rows go.
    if not (coalesce(v_game.uno_team_mode, false) and coalesce(v_game.uno_mode, 'classic') <> 'no_mercy') then
      update public.uno_sessions set turn_order = array_remove(turn_order, p_remove_player_id) where game_id = v_id;
    end if;
    -- The leaver's hand goes with the finish (the ranking never counted it), but the SEAT (the players row) is still the leaver's
    -- room credit: awardRoomGamePoints / the trophy snapshot read players to find the room members to credit. It is therefore
    -- deleted by the bookkeeping that reads it, in the same statement that clears the owed marker (see below).
    delete from public.uno_player_hands where game_id = v_id and player_id = p_remove_player_id;
  end if;

  -- the instant the result is PUBLISHED: taken after the final row writes (scores, hands, the leaver's hand), right before the games write
  v_now := clock_timestamp();
  update public.games
    set status = 'finished',
        finished_at = v_now,
        -- the departing seat travels in the marker owed by exactly this finish: complete_finish_bookkeeping / fail_finish_bookkeeping
        -- delete it, under the games lock and the lease, once the bookkeeping no longer needs it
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

revoke execute on function public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], uuid, jsonb) from public, anon, authenticated;
grant execute on function public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], uuid, jsonb) to service_role;

create or replace function public.apply_uno_move(
  p_game_id text,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb,
  p_hand_writes jsonb,
  p_spectator_ids uuid[] default null
,
  p_restart_turn_timer boolean default false,
  -- true ONLY for the standalone UNO call: its stats-only credit is best-effort (a failed counter write must not undo the call).
  -- Every other stats-only write (a Wild colour choice credits uno_color_changes) commits with its move or rolls it back.
  p_best_effort_stats boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_next public.uno_sessions%rowtype;
  v_timer integer;
  v_id text;
  v_session public.uno_sessions%rowtype;
  v_game_status text;
  v_bad text;
  v_cols text;
  v_elem jsonb;
begin
  if p_game_id is null or p_expected_updated_at is null or p_session_patch is null or p_hand_writes is null then
    raise exception 'apply_uno_move: game id, expected version, session patch and hand writes are required';
  end if;
  v_id := upper(p_game_id);

  -- games first, then the session (the order every function takes). A move is applied only to an ACTIVE game: a game that was
  -- ended otherwise (Admin End) with a still-`playing` session has published its result, and a `waiting` game has no live
  -- round (a legacy orphan session).
  select status, timer_seconds into v_game_status, v_timer from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  select * into v_session from public.uno_sessions where game_id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'session_missing');
  end if;
  if v_session.phase = 'finished' or v_session.updated_at <> p_expected_updated_at then
    return jsonb_build_object('status', 'lost');
  end if;
  if v_game_status = 'waiting' then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_waiting');
  end if;
  if v_game_status is distinct from 'active' then
    return jsonb_build_object('status', 'lost');
  end if;

  if jsonb_typeof(p_session_patch) is distinct from 'object' or jsonb_typeof(p_hand_writes) is distinct from 'array' then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape');
  end if;
  select string_agg(k, ',') into v_bad
    from jsonb_object_keys(p_session_patch) as k
    where k in ('id', 'game_id', 'created_at', 'updated_at')
       or not exists (
         select 1 from information_schema.columns c
         where c.table_schema = 'public' and c.table_name = 'uno_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_column: ' || v_bad);
  end if;
  if public.session_payload_nulls_required_column('uno_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column');
  end if;
  if not public.session_json_shapes_ok('uno_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape');
  end if;
  -- A value that cannot be converted to its column type (a malformed uuid, ...) is `invalid`, never a raised error.
  begin
    perform jsonb_populate_record(null::public.uno_sessions, p_session_patch);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end;
  -- an array column must be one-dimensional (array_remove and the turn logic assume it)
  if p_session_patch ? 'turn_order'
     and array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).turn_order) > 1 then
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
  if p_session_patch->>'phase' = 'finished' then
    return jsonb_build_object('status', 'invalid', 'reason', 'phase_finished');
  end if;
  -- A move never changes the round's rotation (only the turn index moves within it; the separate leave function compacts the
  -- rotation): a substituted rotation could name a uuid with no seat in the game, leaving nobody on turn. Compared with the
  -- session row locked above.
  if v_next.turn_order is distinct from v_session.turn_order then
    return jsonb_build_object('status', 'invalid', 'reason', 'rotation_changed');
  end if;
  -- A move never creates or removes a DEPARTURE marker either (left_player_ids): turn selection skips a marked seat and the cleanup
  -- function reads a marker as a committed departure, so a marker is written only by the departure functions. Compared with the
  -- session row locked above (an unchanged or omitted list is the normal case).
  if v_next.left_player_ids is distinct from v_session.left_player_ids then
    return jsonb_build_object('status', 'invalid', 'reason', 'departures_changed');
  end if;

  for v_elem in select * from jsonb_array_elements(p_hand_writes) loop
    -- shape first: the element is an object with a well-formed player_id BEFORE any key scan or uuid cast (OR operands have no
    -- guaranteed evaluation order, and jsonb_object_keys / ::uuid raise instead of answering `invalid`)
    if jsonb_typeof(v_elem) is distinct from 'object'
       or (v_elem->>'player_id') is null
       or jsonb_typeof(v_elem->'player_id') <> 'string'
       or (v_elem->>'player_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'hand_write');
    end if;
    if false
       or exists (select 1 from jsonb_object_keys(v_elem) k where k not in ('player_id', 'cards', 'stats'))
       or (v_elem ? 'cards' and jsonb_typeof(v_elem->'cards') <> 'array')
       or (v_elem ? 'cards' and public.uno_cards_malformed(v_elem->'cards'))
       or (v_elem ? 'stats' and jsonb_typeof(v_elem->'stats') <> 'object') then
      return jsonb_build_object('status', 'invalid', 'reason', 'hand_write');
    end if;
  end loop;
  if (select count(distinct (e->>'player_id')::uuid) from jsonb_array_elements(p_hand_writes) e) <> jsonb_array_length(p_hand_writes) then
    return jsonb_build_object('status', 'invalid', 'reason', 'hand_write_duplicate');
  end if;
  if p_spectator_ids is not null
     and (array_ndims(p_spectator_ids) > 1
          or (select count(distinct sid) from unnest(p_spectator_ids) sid) <> cardinality(p_spectator_ids)
          or exists (select 1 from unnest(p_spectator_ids) sid where sid is null)) then
    return jsonb_build_object('status', 'invalid', 'reason', 'spectators');
  end if;

  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  if v_cols is not null then
    execute format(
      'update public.uno_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.uno_sessions, $1)) where s.game_id = $2',
      v_cols
    ) using p_session_patch, v_id;
  else
    -- an empty patch still advances the version (the move happened)
    update public.uno_sessions set updated_at = updated_at where game_id = v_id;
  end if;

  for v_elem in select * from jsonb_array_elements(p_hand_writes) loop
    if v_elem ? 'cards' then
      update public.uno_player_hands
        set cards = coalesce(v_elem->'cards', cards),
            stats = coalesce(v_elem->'stats', stats)
        where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
    elsif coalesce(p_best_effort_stats, false) then
      -- A STATS-ONLY write of the standalone UNO call (the caller says so) is best-effort: the counters were read under this very
      -- version claim, so they cannot be stale, but a failure of the counter write itself must never undo the call it rides on.
      -- Any other stats-only write (a Wild colour choice) is not: its failure rolls the whole move back so the caller can retry it.
      begin
        update public.uno_player_hands
          set stats = coalesce(v_elem->'stats', stats)
          where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
      exception when others then
        raise warning 'apply_uno_move: stats write for % skipped: %', v_elem->>'player_id', sqlerrm;
      end;
    else
      update public.uno_player_hands
        set stats = coalesce(v_elem->'stats', stats)
        where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
    end if;
  end loop;

  if p_spectator_ids is not null then
    update public.players set spectator = true where game_id = v_id and id = any (p_spectator_ids);
  end if;

  -- The NEXT turn's deadline starts HERE, under the locks, at the moment the move publishes: a deadline the caller computed before
  -- waiting for the games lock could already be (partly) spent when the move becomes visible.
  if coalesce(p_restart_turn_timer, false) then
    update public.uno_sessions
      set turn_deadline_at = case when coalesce(v_timer, 0) > 0 then clock_timestamp() + make_interval(secs => v_timer) end
      where game_id = v_id;
  end if;
  -- (stamped LAST, after every row write that can block on a lock, so a lock wait never spends the next turn's time)

  return jsonb_build_object('status', 'applied');
end;
$$;

revoke execute on function public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean) from public, anon, authenticated;
grant execute on function public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean) to service_role;

-- STARTING a UNO round (a first start or a rematch) is ONE transaction under the games row lock: any previous deal's hands
-- and session are replaced, the new session and every hand are inserted, AND the games row is flipped to `active`,
-- together. There is no half-started room: a failed start changes nothing (the next start simply deals again), so a
-- start never needs a "resume" and a stale-deal cleanup can never delete a deal another start just made; a flip can
-- never be applied late to a round it did not deal. A start that reaches the lock when the game is no longer `waiting`
-- (another start won, or the game is over) answers `not_waiting` and writes nothing. A seat whose player row is gone is
-- `invalid` (roster_changed) before anything is written.
--
-- This is also the guard of the previous round's POST-FINISH BOOKKEEPING (room points, the trophy snapshot, a finishing leaver's
-- seat), which reads that round's session and hands by game id: under the games lock, BEFORE any write, a start answers
-- `bookkeeping_pending` while `games.finish_bookkeeping` is owed, and `round_changed` when the round counter is not the one the
-- caller authorized the start against. A check made before the lock (a read, then a deal) could be overtaken by a start that ran
-- and finished a whole round in between; this one cannot, because it is decided on the locked row the deal itself replaces.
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
  -- (one-dimensional AND one-based: a `[2:3]={..}` array literal keeps its lower bound through jsonb_populate_record, which the
  -- unnest below would hide, and the first move would then answer `turn_index`)
  if array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_row)).turn_order) > 1
     or coalesce(array_lower((jsonb_populate_record(null::public.uno_sessions, p_session_row)).turn_order, 1), 1) <> 1 then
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

-- A Team-Up leave commits the departure (membership in left_player_ids) BEFORE it deletes the leaver's rows. If that
-- cleanup failed, a repeat leave on the finished round completes it here, in ONE transaction that checks, under the
-- same games / session locks, that the marked departure still belongs to the finished round it validated: a rematch
-- replaces the session (the marker is gone), so cleanup never deletes a new round's hand or seat. Unmarked players
-- (finishers, winners) are never touched.
create or replace function public.complete_uno_departure(
  p_game_id text,
  p_player_id uuid,
  p_observed_finished_at timestamptz default null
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
  v_finished_at timestamptz;
  v_session public.uno_sessions%rowtype;
begin
  if p_game_id is null or p_player_id is null then
    raise exception 'complete_uno_departure: game id and player id are required';
  end if;
  v_id := upper(p_game_id);

  select status, finish_bookkeeping, finished_at into v_status, v_pending, v_finished_at from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'none', 'reason', 'game_missing');
  end if;
  -- The caller authorized this cleanup against the finished round it OBSERVED (its finish time). Under the games lock, a different
  -- finish time (a rematch started and even finished meanwhile, or the lobby was reopened) means the request is about another
  -- round: nothing is decided from the new round's seat, the caller retries on a fresh read. A caller that observed no finish time
  -- (NULL) binds nothing; a seat that is unmarked in the SAME finished round still answers `none` (retained) below.
  if p_observed_finished_at is not null and v_finished_at is distinct from p_observed_finished_at then
    return jsonb_build_object('status', 'not_published', 'reason', 'round');
  end if;
  select * into v_session from public.uno_sessions where game_id = v_id for update;
  -- a finishing leave records its leaver only in the finish marker (not in left_player_ids): while that bookkeeping is still owed the
  -- seat stays and the caller must run / wait for it, never be told the seat is merely retained
  if v_status = 'finished' and v_pending is not null and v_pending->>'leaver' = p_player_id::text
     and exists (select 1 from public.players p where p.id = p_player_id and p.game_id = v_id) then
    return jsonb_build_object('status', 'bookkeeping_pending');
  end if;
  if not found or jsonb_typeof(v_session.left_player_ids) is distinct from 'array'
     or not (v_session.left_player_ids ? p_player_id::text) then
    -- no marked departure for this player: in a still PUBLISHED round that is an ordinary (retained) seat; in any other state
    -- (a rematch replaced or reopened the round) the caller's view of a published result is stale
    -- (a finishing leaver whose owed bookkeeping just ran has no seat any more: that is a completed departure, not a retained seat)
    if v_status = 'finished' and not exists (select 1 from public.players p where p.id = p_player_id and p.game_id = v_id) then
      return jsonb_build_object('status', 'already_removed');
    end if;
    return jsonb_build_object('status', case when v_status = 'finished' then 'none' else 'not_published' end);
  end if;
  -- a marker identifies its round while that round is the PUBLISHED one or the RUNNING one (a start replaces the whole session, so a
  -- marker in an active game is that round's own). A `waiting` game keeps the previous round's marked session until the next deal:
  -- its seat may already be a lobby seat, which must never be deleted here
  if v_status not in ('finished', 'active') then
    return jsonb_build_object('status', 'not_published');
  end if;
  if not exists (select 1 from public.players p where p.id = p_player_id and p.game_id = v_id) then
    -- a marked departure whose seat is already gone: a concurrent repeat leave completed it
    return jsonb_build_object('status', 'already_removed');
  end if;
  -- the finished round's post-finish bookkeeping still reads this seat's rows: nothing is deleted until it has run
  if v_pending is not null then
    return jsonb_build_object('status', 'bookkeeping_pending');
  end if;

  delete from public.uno_player_hands where game_id = v_id and player_id = p_player_id;
  delete from public.players where id = p_player_id and game_id = v_id;
  return jsonb_build_object('status', 'completed');
end;
$$;

revoke execute on function public.complete_uno_departure(text, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.complete_uno_departure(text, uuid, timestamptz) to service_role;

-- A non-finishing leave (ordinary or Team-Up): the session claim, the patch AND the leaver's hand / seat rows are ONE
-- transaction under the games + session locks. The old shape committed the turn_order change first and deleted the rows
-- afterwards with unconditional deletes, so a rematch that dealt the same (not yet deleted) player in between lost its new
-- hand and seat to the delayed deletes.
create or replace function public.leave_uno_seat(
  p_game_id text,
  p_player_id uuid,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb
,
  p_restart_turn_timer boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_timer integer;
  v_id text;
  v_session public.uno_sessions%rowtype;
  v_next public.uno_sessions%rowtype;
  v_bad text;
  v_cols text;
  v_team boolean;
  v_game_status text;
begin
  if p_game_id is null or p_player_id is null or p_expected_updated_at is null or p_session_patch is null then
    raise exception 'leave_uno_seat: game id, player id, expected version and session patch are required';
  end if;
  v_id := upper(p_game_id);

  -- Team-Up is effective only outside No Mercy (initializeUnoGame disables it there): the same rule the app applies
  select (uno_team_mode and coalesce(uno_mode, 'classic') <> 'no_mercy'), status, timer_seconds into v_team, v_game_status, v_timer
    from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  -- A `waiting` game has no live round (an old deal that never activated is an orphan): its seat is a LOBBY seat. The caller
  -- removes it through remove_uno_lobby_seat; a live-leave patch is never applied to an orphan session.
  if v_game_status = 'waiting' then
    return jsonb_build_object('status', 'waiting');
  end if;
  -- A game ended otherwise (Admin End) while this leave was pending: the result is published and the seat is retained.
  if v_game_status = 'finished' then
    return jsonb_build_object('status', 'retained');
  end if;
  select * into v_session from public.uno_sessions where game_id = v_id for update;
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
         where c.table_schema = 'public' and c.table_name = 'uno_sessions' and c.column_name = k
           and c.is_generated = 'NEVER'
       );
  if v_bad is not null then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_column: ' || v_bad);
  end if;
  if public.session_payload_nulls_required_column('uno_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'null_required_column');
  end if;
  if not public.session_json_shapes_ok('uno_sessions', p_session_patch) then
    return jsonb_build_object('status', 'invalid', 'reason', 'json_shape');
  end if;
  if p_session_patch->>'phase' = 'finished' then
    return jsonb_build_object('status', 'invalid', 'reason', 'phase_finished');
  end if;
  begin
    perform jsonb_populate_record(null::public.uno_sessions, p_session_patch);
  exception when others then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value');
  end;
  -- an array column must be one-dimensional (array_remove and the turn logic assume it)
  if p_session_patch ? 'turn_order'
     and array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).turn_order) > 1 then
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

  -- The resulting session must NOT keep the deleted player in the rotation: an ordinary leave removes the seat from
  -- turn_order; a Team-Up leave (Team-Up games only) keeps it there (seat parity) but MARKS it in left_player_ids in the
  -- same patch. In an ordinary game a marker is not a departure: the seat would stay in the rotation without its rows.
  v_next := jsonb_populate_record(v_session, p_session_patch);
  if coalesce(v_team, false) and p_player_id = any (v_session.turn_order) then
    -- Team-Up: a seat of the live rotation STAYS in it (seat parity) and is marked departed; removing it would shift the
    -- remaining seats' parity mid-round
    -- (the rotation itself must be unchanged too: a reordered rotation would flip the teams)
    if not coalesce(p_player_id = any (v_next.turn_order)
                    and v_next.turn_order is not distinct from v_session.turn_order
                    and jsonb_typeof(v_next.left_player_ids) = 'array'
                    and v_next.left_player_ids ? p_player_id::text
                    -- every departure already marked stays marked
                    and (jsonb_typeof(v_session.left_player_ids) is distinct from 'array'
                         or v_next.left_player_ids @> v_session.left_player_ids)
                    -- ...and the ONLY marker it may add is the departing seat's own
                    -- a JSON null (or any non-string) is not a marker: the membership scan below would skip it
                    and not exists (select 1 from jsonb_array_elements(v_next.left_player_ids) e where jsonb_typeof(e) is distinct from 'string')
                    and not exists (
                      select 1 from jsonb_array_elements_text(v_next.left_player_ids) m
                      where m <> p_player_id::text
                        and not (case when jsonb_typeof(v_session.left_player_ids) = 'array'
                                      then v_session.left_player_ids ? m else false end)
                    ), false) then
      return jsonb_build_object('status', 'invalid', 'reason', 'seat_not_removed');
    end if;
    -- a PLAYING round must not leave the turn on the departing (or an already departed) seat: its rows are deleted below, so
    -- nobody could act (the team_leave_decision phase, which hands the choice to the teammate, is not affected)
    if v_next.phase = 'playing'
       and (v_next.turn_order[v_next.current_turn_index + 1] = p_player_id
            or (jsonb_typeof(v_next.left_player_ids) = 'array'
                and v_next.left_player_ids ? (v_next.turn_order[v_next.current_turn_index + 1])::text)) then
      return jsonb_build_object('status', 'invalid', 'reason', 'turn_on_departed');
    end if;
  elsif p_player_id = any (v_next.turn_order) then
    return jsonb_build_object('status', 'invalid', 'reason', 'seat_not_removed');
  elsif v_next.turn_order is distinct from array_remove(v_session.turn_order, p_player_id) then
    -- every OTHER seat keeps its place, once, in order: a seat dropped from the rotation would keep its rows but never get a turn
    return jsonb_build_object('status', 'invalid', 'reason', 'rotation_changed');
  elsif v_next.left_player_ids is distinct from v_session.left_player_ids then
    -- an ORDINARY leave never writes departure markers (only the Team-Up branch above does): a marker for another seat would make the
    -- next-turn selection skip a seat that is still playing
    return jsonb_build_object('status', 'invalid', 'reason', 'departures_changed');
  end if;

  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  if v_cols is not null then
    execute format(
      'update public.uno_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.uno_sessions, $1)) where s.game_id = $2',
      v_cols
    ) using p_session_patch, v_id;
  else
    update public.uno_sessions set updated_at = updated_at where game_id = v_id;
  end if;

  delete from public.uno_player_hands where game_id = v_id and player_id = p_player_id;
  delete from public.players where id = p_player_id and game_id = v_id;
  -- The NEXT turn's deadline starts HERE, under the locks, at the moment the move publishes: a deadline the caller computed before
  -- waiting for the games lock could already be (partly) spent when the move becomes visible.
  if coalesce(p_restart_turn_timer, false) then
    update public.uno_sessions
      set turn_deadline_at = case when coalesce(v_timer, 0) > 0 then clock_timestamp() + make_interval(secs => v_timer) end
      where game_id = v_id;
  end if;
  -- (stamped LAST, after every row write that can block on a lock, so a lock wait never spends the next turn's time)

  return jsonb_build_object('status', 'left');
end;
$$;

revoke execute on function public.leave_uno_seat(text, uuid, timestamptz, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.leave_uno_seat(text, uuid, timestamptz, jsonb, boolean) to service_role;

-- A leave that is NOT a live-round leave (no session yet, a spectator, a seat that is not in the turn order, a reopened
-- lobby): the rows go, and a reopened lobby's stale turn_order entry with them, in ONE transaction under the games lock.
-- `live`: a round that is not finished still lists the player (nothing is deleted; the caller takes the live path).
-- `retained`: a PUBLISHED result (finished, game not `waiting`) keeps its seats, unless the departure is marked; so does a
-- player who already went out (finish_order) of a round that is still running. Retention is decided HERE, from the locked
-- games row and session row together, never by the caller from two earlier reads.
create or replace function public.remove_uno_lobby_seat(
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
  v_session public.uno_sessions%rowtype;
  v_exists boolean;
  v_listed boolean;
begin
  if p_game_id is null or p_player_id is null then
    raise exception 'remove_uno_lobby_seat: game id and player id are required';
  end if;
  v_id := upper(p_game_id);

  select status, finish_bookkeeping into v_status, v_pending from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_missing');
  end if;
  select * into v_session from public.uno_sessions where game_id = v_id for update;
  v_exists := found;
  v_listed := v_exists and p_player_id = any (v_session.turn_order);
  -- A player who already went out keeps the placement locked in finish_order (published game only).
  if v_exists and p_player_id = any (v_session.finish_order) and v_status is distinct from 'waiting' then
    return jsonb_build_object('status', 'retained');
  end if;
  -- a `waiting` game has no live round (an old deal that never activated is an orphan): its listed seat is a lobby seat
  if v_listed and v_session.phase <> 'finished' and v_status is distinct from 'waiting' then
    return jsonb_build_object('status', 'live');
  end if;
  -- A PUBLISHED result keeps every seat that is not a MARKED departure, whether or not the roster lists it: a viewer whose leave read
  -- `active` and lost the race to the finish is in neither turn_order nor finish_order, yet a fresh leave against the same published
  -- game retains it. The decision is the locked games status and the departure markers, never roster membership alone.
  -- (a seat that is not listed is retained only while its row still exists, and never when it is the FINISHING leaver the owed
  -- bookkeeping is about to remove: a repeat leave of an already removed seat stays an idempotent `removed`, and the leaver waits
  -- for the bookkeeping below)
  if v_status is distinct from 'waiting'
     and not (v_exists and jsonb_typeof(v_session.left_player_ids) = 'array' and v_session.left_player_ids ? p_player_id::text)
     and (v_listed
          or (v_status = 'finished'
              and v_pending->>'leaver' is distinct from p_player_id::text
              and exists (select 1 from public.players p where p.id = p_player_id and p.game_id = v_id))) then
    return jsonb_build_object('status', 'retained');
  end if;

  -- The finished round's post-finish bookkeeping (placements, facts, stats) still has to read the hand rows: removing a seat of
  -- a reopened lobby now would delete the row it reads. Nothing is removed; the caller runs the owed bookkeeping and retries.
  if v_pending is not null and v_exists and v_session.phase = 'finished' then
    return jsonb_build_object('status', 'bookkeeping_pending');
  end if;

  if v_listed and v_status = 'waiting' then
    update public.uno_sessions set turn_order = array_remove(turn_order, p_player_id) where game_id = v_id;
  end if;
  delete from public.uno_player_hands where game_id = v_id and player_id = p_player_id;
  delete from public.players where id = p_player_id and game_id = v_id;
  return jsonb_build_object('status', 'removed');
end;
$$;

revoke execute on function public.remove_uno_lobby_seat(text, uuid) from public, anon, authenticated;
grant execute on function public.remove_uno_lobby_seat(text, uuid) to service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- A finishing LEAVE must not take the leaver's seat away from the bookkeeping that credits the round.
--
-- Room points and the trophy snapshot find the room members to credit through the game's `players` rows. A leave that ends the
-- round used to delete its leaver's seat inside the finish transaction, i.e. BEFORE that bookkeeping ran, so the leaver lost
-- the room credit they had always received (the old order was: hand row, flip + bookkeeping, then the seat). The seat is now
-- carried in the marker the finish writes in the same statement that flips the game (`finish_bookkeeping.leaver`), and is
-- deleted by whichever function ends that marker: complete_finish_bookkeeping (the bookkeeping ran) or fail_finish_bookkeeping
-- when it gives up (nothing reads the seat any more). Both already lock the games row and require the lease owner, so:
--   * the locked marker decides, never an earlier read of the caller: a runner that lost its lease (`not_owner`) or finds the
--     marker gone (`none`) deletes nothing;
--   * the marker belongs to exactly one finish (it is replaced by the next one and no rematch can start while it is owed), and the
--     delete is scoped to this game and applies while the game is `finished` or has been reopened to `waiting` (Play Again): a
--     leave that already answered success must not leave its seat behind because the lobby reopened before the marker settled (an
--     `active` game is a new round: the seat is never touched there);
--   * lock order stays games row, then players (the session row is not touched).
-- Every other marker key is carried unchanged by claim / renew / release / fail-retry (they only merge keys into it).
-- ---------------------------------------------------------------------------------------------------------------------
create or replace function public.finish_bookkeeping_remove_leaver(p_game_id text, p_marker jsonb)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_removed boolean;
begin
  -- the caller holds the games row lock (it read the marker FOR UPDATE); a marker without a well-formed leaver deletes nothing
  if p_marker is null or jsonb_typeof(p_marker->'leaver') is distinct from 'string'
     or (p_marker->>'leaver') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  delete from public.players p
    where p.id = (p_marker->>'leaver')::uuid and p.game_id = p_game_id
      and exists (select 1 from public.games g where g.id = p_game_id and g.status in ('finished', 'waiting'));
  v_removed := found;
  return v_removed;
end;
$$;

revoke execute on function public.finish_bookkeeping_remove_leaver(text, jsonb) from public, anon, authenticated, service_role;

-- The bookkeeping ran to completion: delete the finishing leaver's seat (if the marker carries one) and clear the marker, in ONE
-- transaction. 'completed', 'none' or 'not_owner'.
create or replace function public.complete_finish_bookkeeping(p_game_id text, p_owner uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_marker jsonb;
begin
  select g.finish_bookkeeping into v_marker from public.games g where g.id = p_game_id for update;
  if v_marker is null then
    return 'none';
  end if;
  -- a NULL token never settles anything (a marker without an owner is unclaimed)
  if p_owner is null or v_marker->>'owner' is distinct from p_owner::text then
    return 'not_owner';
  end if;
  perform public.finish_bookkeeping_remove_leaver(p_game_id, v_marker);
  update public.games set finish_bookkeeping = null where id = p_game_id;
  return 'completed';
end;
$$;

-- The bookkeeping did not complete: hand the lease back and count the attempt so it is retried (the seat stays: the retry still
-- reads it). After p_max_attempts the failure is recorded in finish_bookkeeping_failures and the marker is dropped together with the
-- leaver's seat ('gave_up'). 'retry', 'gave_up', 'none' or 'not_owner'.
create or replace function public.fail_finish_bookkeeping(p_game_id text, p_owner uuid, p_max_attempts integer)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_marker jsonb;
  v_attempts integer;
begin
  select g.finish_bookkeeping into v_marker from public.games g where g.id = p_game_id for update;
  if v_marker is null then
    return 'none';
  end if;
  -- a NULL token never settles anything (a marker without an owner is unclaimed)
  if p_owner is null or v_marker->>'owner' is distinct from p_owner::text then
    return 'not_owner';
  end if;
  v_attempts := coalesce((v_marker->>'attempts')::integer, 0) + 1;
  if v_attempts >= greatest(p_max_attempts, 1) then
    insert into public.finish_bookkeeping_failures (game_id, finished_at, attempts)
    values (p_game_id, (v_marker->>'finished_at')::timestamptz, v_attempts)
    on conflict (game_id, finished_at) do update set attempts = excluded.attempts, failed_at = now();
    -- nothing will read the seat again: a leaver's seat must not outlive the marker that was the only thing keeping it
    perform public.finish_bookkeeping_remove_leaver(p_game_id, v_marker);
    update public.games set finish_bookkeeping = null where id = p_game_id;
    return 'gave_up';
  end if;
  update public.games
     set finish_bookkeeping = (v_marker - 'lease_until' - 'owner') || jsonb_build_object('attempts', v_attempts)
   where id = p_game_id;
  return 'retry';
end;
$$;

revoke execute on function public.complete_finish_bookkeeping(text, uuid) from public, anon, authenticated;
grant execute on function public.complete_finish_bookkeeping(text, uuid) to service_role;
revoke execute on function public.fail_finish_bookkeeping(text, uuid, integer) from public, anon, authenticated;
grant execute on function public.fail_finish_bookkeeping(text, uuid, integer) to service_role;
