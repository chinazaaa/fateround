-- Finishing a UNO round in ONE transaction.
--
-- A finish used to be several separate statements issued by the app (claim the session row, write the final hand rows, add the round's
-- series points, flip games.status), each of which could be overtaken between two of them: a hand written before a claim that then
-- lost (a duplicated card), series points awarded twice by two expiries, a round published before its hands landed, a ranking computed
-- from rows that another request had already changed. None of those windows exists when the whole finish is one transaction under a
-- lock, so this function is that transaction. The app still computes the ranking, hands and points in memory exactly as before and
-- passes the result as a payload; the function only VALIDATES and APPLIES it.
--
-- finish_uno_session() takes FOR UPDATE on the games row and then the uno_sessions row, and decides against the CURRENT rows:
--   * `p_round` (optional) names the round the caller decided about ({session_started_at, sessions_played, game_duration_seconds}); a
--     mismatch with the games row under the lock -> `lost` (reason `round`), so an expiry decided from a snapshot can never finish a
--     LATER round after a rematch or one whose time limit was extended.
--   * session already `finished`  -> `already_finished`. Nothing is re-ranked, no hand is rewritten, no series points are awarded;
--     the only thing completed is the games-row flip, and only for a game that is still `active` (a replayed game is back to
--     `waiting`). This is the repair path for a finish whose games flip failed.
--   * `updated_at` differs from the caller's expected value -> `lost` (the compare-and-swap, now inside the function: a stale caller
--     changes nothing).
--   * a `waiting` game has no live round -> `invalid` (`game_waiting`); a game ended otherwise (Admin End) accepts only the bare
--     finalization of its session, a gameplay finish is `lost` (`game_ended`).
--   * otherwise, atomically: the session patch (+ phase finished, turn_deadline_at null), the final hand rows / stats, the series
--     points (added in SQL, only while scoring is on and no series winner exists), the spectator flags, and the games-row flip (status
--     finished, finished_at, and the durable finish_bookkeeping marker owed by exactly this finish) -> `finished`.
--   * a malformed payload (non-object patch, unknown / protected column, a changed departure list, a hand / series / spectator entry that
--     is null, mistyped, duplicated or not part of THIS game; a stats-only hand entry for a hand that is already gone is not an error) -> `invalid` with a `reason`, nothing written.
-- jsonb outcome: { status: finished | already_finished | lost | invalid, games_flipped: bool, finished_at?, reason? }
--
-- Execute is revoked from public / anon / authenticated and granted to service_role only (the API routes call it with the service
-- role). NULL arguments for the required parameters raise.
--
-- ROLLOUT: this migration and the app release that calls these functions ship together, and the previous release must be
-- drained before this one takes traffic. The previous release wrote a move's session row and its hand rows as separate statements
-- (persistSession, then writeHand), so a finish that loaded a new session version beside not-yet-written hands could rank from
-- pre-draw hands. apply_uno_move() / finish_uno_session() make that pair one transaction, which is why the gap exists only while
-- an old writer still runs next to the new finish (and already existed in the previous expiry path). The ranking is computed by
-- the app; the function validates the payload and the session version, not the winner's hand total.
--
-- Everything here is new functions (finish_uno_session, apply_uno_move and their validation helpers); no existing function or table
-- is changed.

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

-- A jsonb column holds ONE shape (an array of cards, an object): a number or a string stored there converts fine and only
-- breaks the next move that spreads it. The function rejects a mistyped value as `invalid` before writing.
create or replace function public.session_json_shapes_ok(p_table text, p_payload jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $fn$
  select case when jsonb_typeof(p_payload) is distinct from 'object' then true else
    (case p_table
      when 'uno_sessions' then
        (not (p_payload ? 'draw_pile') or (jsonb_typeof(p_payload->'draw_pile') = 'array' and not public.uno_cards_malformed(p_payload->'draw_pile')))
        and (not (p_payload ? 'discard_pile') or (jsonb_typeof(p_payload->'discard_pile') = 'array' and not public.uno_cards_malformed(p_payload->'discard_pile')))
        and (not (p_payload ? 'left_player_ids') or jsonb_typeof(p_payload->'left_player_ids') = 'array')
        and (not (p_payload ? 'last_play_cards') or jsonb_typeof(p_payload->'last_play_cards') = 'null'
             or (jsonb_typeof(p_payload->'last_play_cards') = 'array' and not public.uno_cards_malformed(p_payload->'last_play_cards')))
        -- a non-null top card is a CARD (an object with a string id), judged like a pile entry: a bare `{}` would be copied into the
        -- discard pile by the next Wild and then rejected there, and with both piles empty the next player could not even draw
        and (not (p_payload ? 'top_card') or jsonb_typeof(p_payload->'top_card') = 'null'
             or (jsonb_typeof(p_payload->'top_card') = 'object' and not public.uno_cards_malformed(jsonb_build_array(p_payload->'top_card'))))
        -- the colour columns are CHECK-constrained (uno_sessions_required_color_check, challenge_prev_color): a value outside the
        -- four colours (omitted and JSON null stay accepted) is `invalid` here, not a CHECK violation raised from the session update
        and (not (p_payload ? 'required_color') or jsonb_typeof(p_payload->'required_color') = 'null'
             or (jsonb_typeof(p_payload->'required_color') = 'string'
                 and p_payload->>'required_color' in ('red', 'yellow', 'green', 'blue')))
        and (not (p_payload ? 'challenge_prev_color') or jsonb_typeof(p_payload->'challenge_prev_color') = 'null'
             or (jsonb_typeof(p_payload->'challenge_prev_color') = 'string'
                 and p_payload->>'challenge_prev_color' in ('red', 'yellow', 'green', 'blue')))
        -- pending_wild / draw_penalty_kind are CHECK-constrained too (uno_sessions_pending_wild_check, uno_sessions_draw_penalty_kind_check
        -- in 20260909120000): the Classic and No Mercy values pass, anything else is `invalid` here (omitted and JSON null stay accepted)
        and (not (p_payload ? 'pending_wild') or jsonb_typeof(p_payload->'pending_wild') = 'null'
             or (jsonb_typeof(p_payload->'pending_wild') = 'string'
                 and p_payload->>'pending_wild' in ('wild', 'wild_draw4', 'draw6', 'draw10', 'wild_reverse_draw4', 'wild_color_roulette')))
        and (not (p_payload ? 'draw_penalty_kind') or jsonb_typeof(p_payload->'draw_penalty_kind') = 'null'
             or (jsonb_typeof(p_payload->'draw_penalty_kind') = 'string'
                 and p_payload->>'draw_penalty_kind' in ('draw2', 'wild_draw4', 'draw6', 'draw10', 'wild_reverse_draw4')))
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
  v_patch_winner uuid;
  v_points bigint;
  v_totals jsonb;
  v_total bigint;
  v_flipped boolean;
  v_recipient_held boolean;
  v_refs_held integer;
  v_spec_held integer;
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

  -- A malformed payload is `invalid` and writes nothing, on EVERY path: this runs before the already-finished repair below (which
  -- publishes the game and writes its bookkeeping marker), so a `[]` patch can never publish a repair. The repair stays
  -- independent of old hand rows (the contents checks below read none), so a valid retry can still publish a finished session.
  if jsonb_typeof(p_session_patch) is distinct from 'object' or jsonb_typeof(p_hand_writes) is distinct from 'array'
     or (p_series is not null and jsonb_typeof(p_series) is distinct from 'object') then
    return jsonb_build_object('status', 'invalid', 'reason', 'payload_shape', 'games_flipped', false);
  end if;

  -- The CONTENTS of the payload (patch keys, value shapes, hand-write entries) are validated before the already-finished repair too:
  -- the repair publishes the game and writes its bookkeeping marker, so a payload that a live session would reject as `invalid`
  -- (an unknown column, a malformed entry) must not publish one. Nothing here reads a hand row.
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
  -- the rotation is one-dimensional AND one-based (a `[2:3]={..}` array literal keeps its lower bound through jsonb_populate_record,
  -- and the turn logic indexes it from 1)
  if p_session_patch ? 'turn_order'
     and (array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).turn_order) > 1
          or array_lower((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).turn_order, 1) is distinct from 1) then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end if;
  -- the other array columns must be flat too: PostgreSQL stores a nested `{{x}}` literal in a text[] / uuid[] column, and the turn
  -- logic builds a Set whose member is an array, so it never recognises the id (empty and flat lists stay valid)
  if (p_session_patch ? 'eliminated_player_ids'
      and array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).eliminated_player_ids) > 1)
     or (p_session_patch ? 'finish_order'
      and array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).finish_order) > 1) then
    return jsonb_build_object('status', 'invalid', 'reason', 'patch_value', 'games_flipped', false);
  end if;

  -- the direction column only holds 1 or -1 (uno_sessions_direction_check): a patch naming anything else is `invalid` before any
  -- write (an omitted direction keeps the current value). It reads no table and runs BEFORE the already-finished repair below, so
  -- a payload that a live session rejects as `invalid/direction` cannot publish a repair either.
  if p_session_patch ? 'direction'
     and (jsonb_populate_record(v_session, p_session_patch)).direction not in (1, -1) then
    return jsonb_build_object('status', 'invalid', 'reason', 'direction', 'games_flipped', false);
  end if;

  -- The spectator list is checked for SHAPE here too (a one-dimensional list without a NULL or a repeated id), before the repair
  -- below can publish anything, so a payload a live session rejects as `invalid/spectators` cannot publish a repair either. It reads
  -- no table: the membership check stays on the path that writes the flags, so a repair never depends on old player rows.
  if p_spectator_ids is not null and (
       array_ndims(p_spectator_ids) > 1
       or exists (select 1 from unnest(p_spectator_ids) sid where sid is null)
       or (select count(distinct sid) from unnest(p_spectator_ids) sid) <> cardinality(p_spectator_ids)
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'spectators', 'games_flipped', false);
  end if;

  -- Every hand write is checked for SHAPE here, before the repair below can publish anything: an object, a non-null uuid-shaped
  -- player_id, only known keys, well-formed cards / stats, and no player twice. These checks read no table, so a repair stays
  -- independent of whether old hand rows still exist.
  for v_elem in select * from jsonb_array_elements(p_hand_writes) loop
    -- shape first: the element is an object with a well-formed player_id BEFORE any key scan or uuid cast (OR operands have no
    -- guaranteed evaluation order, and jsonb_object_keys / ::uuid raise instead of answering `invalid`)
    if jsonb_typeof(v_elem) is distinct from 'object'
       or (v_elem->>'player_id') is null
       or jsonb_typeof(v_elem->'player_id') <> 'string'
       or (v_elem->>'player_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'hand_write', 'games_flipped', false);
    end if;
    if exists (select 1 from jsonb_object_keys(v_elem) k where k not in ('player_id', 'cards', 'stats'))
       or (v_elem ? 'cards' and jsonb_typeof(v_elem->'cards') <> 'array')
       or (v_elem ? 'cards' and public.uno_cards_malformed(v_elem->'cards'))
       or (v_elem ? 'stats' and jsonb_typeof(v_elem->'stats') <> 'object') then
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
  end if;
  -- ACCEPTED LIMIT (review finding "reject a changed departure list before the repair"): the repair below publishes only the games flip
  -- and its marker, and writes nothing from the patch, so a departure list in a repair call is never published. The
  -- `departures_changed` check stays AFTER it on purpose: it compares against the locked row, and a repair is by definition a retry
  -- of a finish whose session a terminal leave (which writes its own departure list) already published, so rejecting a differing
  -- list here would strand the game `active` with a finished session that nothing else flips.
  -- Already finished: never re-rank / re-award / rewrite.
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
    return jsonb_build_object('status', 'already_finished', 'games_flipped', v_flipped,
      'finished_at', case when v_flipped then v_now else null end);
  end if;

  if v_session.updated_at <> p_expected_updated_at then
    return jsonb_build_object('status', 'lost', 'games_flipped', false);
  end if;

  -- A round that has not been published as started cannot be finished: a `waiting` game has no live round (the start
  -- deals and activates in one transaction), so a finish here would publish a winner before the game began.
  if v_game.status = 'waiting' then
    return jsonb_build_object('status', 'invalid', 'reason', 'game_waiting', 'games_flipped', false);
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
  -- (the top-level payload shape was checked above, before the already-finished repair)

  -- A knockout this finish ADDS to `eliminated_player_ids` names a seat of THIS round (the locked rotation): a later last-card finish
  -- counts every entry as a knockout worth series points. Entries already stored are kept as they are (a knocked-out player who
  -- later left is no longer in the rotation), so only additions are judged; a spelling that differs only in case still names its seat.
  if p_session_patch ? 'eliminated_player_ids'
     and exists (
       select 1 from unnest((jsonb_populate_record(v_session, p_session_patch)).eliminated_player_ids) x
       where x is null
          or (x <> all (coalesce(v_session.eliminated_player_ids, array[]::text[]))
              and lower(x) <> all (array(select t::text from unnest(coalesce(v_session.turn_order, array[]::uuid[])) t)))
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'eliminated_ids', 'games_flipped', false);
  end if;

  -- only a CARDS write needs its hand row to exist (locked and re-counted below): a stats-only credit (e.g. a Colour Roulette
  -- caster's) whose hand a concurrent leave already deleted updates zero rows, as it did before this RPC, and must not block a terminal reveal
  if exists (
    select 1 from jsonb_array_elements(p_hand_writes) e
     where e ? 'cards' and not exists (
       select 1 from public.uno_player_hands h where h.game_id = v_id and h.player_id = (e->>'player_id')::uuid
     )
  ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'hand_write', 'games_flipped', false);
  end if;
  -- The CARDS writes land on rows that are LOCKED here, as apply_uno_move locks them (order: games -> session -> hands): a draw that
  -- spends the last cards on a missed-UNO penalty writes the penalised seat's hand, and a leave that deletes that hand (without moving
  -- the session version) must not slip in between this check and the write, where the UPDATE would hit zero rows and the result would
  -- still be published. A row that is already gone is `invalid`; one that exists stays locked until the write below commits.
  if (select count(*) from (
        select 1 from public.uno_player_hands h
         where h.game_id = v_id
           and h.player_id in (select (e->>'player_id')::uuid from jsonb_array_elements(p_hand_writes) e where e ? 'cards')
         for update
      ) locked)
     <> (select count(*) from jsonb_array_elements(p_hand_writes) e where e ? 'cards') then
    return jsonb_build_object('status', 'invalid', 'reason', 'hand_write', 'games_flipped', false);
  end if;

  if p_series is not null then
    -- The awarded seat must still hold a hand row only when the award WILL be applied below (scoring on, no series winner yet): a
    -- finish with scoring off, or after the series is decided, never reads the recipient, so a leave that deleted an unused award's
    -- hand must not reject it. For an applied award the ranking is stale (the recipient left after the caller read the hands): a lost
    -- claim, so the caller ranks again, not a malformed payload.
    -- The recipient's hand row is LOCKED (as the cards writes above are) when the award will apply, so a leave that deletes it
    -- (without moving the session version) either lands first, answered `lost` below, or waits until this finish commits: the
    -- award is never applied to a seat whose hand vanishes between this check and the write. A scoring-off finish takes no lock.
    v_recipient_held := false;
    if v_game.uno_series_scoring = true and v_game.uno_series_winner_id is null then
      perform 1 from public.uno_player_hands h where h.game_id = v_id and h.player_id = v_winner_uuid for update;
      v_recipient_held := found;
    end if;
    if v_game.uno_series_scoring = true and v_game.uno_series_winner_id is null and not v_recipient_held then
      -- a recipient that belongs to THIS round (still a player of the game, or in the stored rotation / finish order) lost its hand
      -- after the ranking was read: stale. Anyone else (another game's player, a made-up id) is a malformed payload.
      if exists (select 1 from public.players p where p.id = v_winner_uuid and p.game_id = v_id)
         or v_winner_uuid = any (coalesce(v_session.turn_order, array[]::uuid[]))
         or v_winner_uuid = any (coalesce(v_session.finish_order, array[]::uuid[])) then
        return jsonb_build_object('status', 'lost', 'reason', 'award_recipient', 'games_flipped', false);
      end if;
      return jsonb_build_object('status', 'invalid', 'reason', 'series', 'games_flipped', false);
    end if;
    -- The award follows the published round winner: a patch that EXPLICITLY sets winner_player_id must name the awarded seat (or a
    -- seat with no hand row any more: the round winner left after going out and the award went to the next finisher, which is what
    -- the application sends). An explicit draw (null) awards nobody. An omitted key leaves the winner to the stored row.
    if p_session_patch ? 'winner_player_id' then
      v_patch_winner := (jsonb_populate_record(v_session, p_session_patch)).winner_player_id;
      if v_patch_winner is null
         or (v_patch_winner <> v_winner_uuid
             and exists (select 1 from public.uno_player_hands h where h.game_id = v_id and h.player_id = v_patch_winner)) then
        return jsonb_build_object('status', 'invalid', 'reason', 'series', 'games_flipped', false);
      end if;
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
  -- the published winner must be a player of THIS game: the foreign key only proves the player exists, and without a series award no
  -- later check looks at it, so a patch could publish another room's player as the winner (an omitted key and an explicit null, a
  -- draw, are unchanged)
  if p_session_patch ? 'winner_player_id'
     and (jsonb_populate_record(v_session, p_session_patch)).winner_player_id is not null
     and not exists (
       select 1 from public.players p
       where p.id = (jsonb_populate_record(v_session, p_session_patch)).winner_player_id and p.game_id = v_id
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'winner', 'games_flipped', false);
  end if;
  -- the two player references on the session (uno_pending_player, wd4_player_id) must name a player of THIS game: the foreign key only
  -- proves the player exists, and a well-formed uuid naming nobody would pass the cast and raise from the session update instead of
  -- answering `invalid`. An omitted key and an explicit null are unchanged.
  if exists (
    select 1 from unnest(array[
      case when p_session_patch ? 'uno_pending_player' then (jsonb_populate_record(v_session, p_session_patch)).uno_pending_player end,
      case when p_session_patch ? 'wd4_player_id' then (jsonb_populate_record(v_session, p_session_patch)).wd4_player_id end
    ]) as t(ref)
    where ref is not null and not exists (select 1 from public.players p where p.id = ref and p.game_id = v_id)
  ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'player_ref', 'games_flipped', false);
  end if;
  -- A gameplay finish never writes departure markers: a patch that named a seat in left_player_ids would publish that seat as departed
  -- although it never left, and the cleanup that follows a departure reads a marker as a committed one. An omitted or unchanged list
  -- is the normal case.
  if p_session_patch ? 'left_player_ids'
     and (jsonb_populate_record(v_session, p_session_patch)).left_player_ids is distinct from v_session.left_player_ids then
    return jsonb_build_object('status', 'invalid', 'reason', 'departures_changed', 'games_flipped', false);
  end if;

  -- The player rows the patch publishes (winner_player_id, uno_pending_player, wd4_player_id) are key-share locked here, SKIP LOCKED,
  -- instead of by the foreign-key check of the update below. A leave's `delete from players` holds that row's lock and then waits for the
  -- GAMES row in the activity trigger, while this transaction already holds the games row (order games -> session -> hands): letting the
  -- foreign key wait on the deleting leave would close a cycle (the lock manager aborts one of the two, and an aborted leave keeps the
  -- hand delete it had already committed). A row that is locked by such a delete (or gone) answers `lost` (reason `player_leaving`)
  -- before anything is written, so this transaction releases the games row and the leave completes. The key-share lock is the one the
  -- foreign key would take anyway, taken after every hand lock above, so no new lock order is introduced. The caller ranks again.
  select count(*) into v_refs_held from (
    select 1 from public.players p
     where p.game_id = v_id
       and p.id in (
         select ref from unnest(array[
           case when p_session_patch ? 'winner_player_id' then (jsonb_populate_record(v_session, p_session_patch)).winner_player_id end,
           case when p_session_patch ? 'uno_pending_player' then (jsonb_populate_record(v_session, p_session_patch)).uno_pending_player end,
           case when p_session_patch ? 'wd4_player_id' then (jsonb_populate_record(v_session, p_session_patch)).wd4_player_id end
         ]) as t(ref) where ref is not null)
     for key share skip locked
  ) held;
  if v_refs_held <> (select count(distinct ref) from unnest(array[
       case when p_session_patch ? 'winner_player_id' then (jsonb_populate_record(v_session, p_session_patch)).winner_player_id end,
       case when p_session_patch ? 'uno_pending_player' then (jsonb_populate_record(v_session, p_session_patch)).uno_pending_player end,
       case when p_session_patch ? 'wd4_player_id' then (jsonb_populate_record(v_session, p_session_patch)).wd4_player_id end
     ]) as t(ref) where ref is not null) then
    return jsonb_build_object('status', 'lost', 'reason', 'player_leaving', 'games_flipped', false);
  end if;
  -- The spectator targets are locked the same way (NO KEY UPDATE, the lock the spectator update below takes, SKIP LOCKED): a target
  -- that is not one of the references above (and has no hand write) would otherwise be waited for by that update while this
  -- transaction holds the games row, and a concurrent delete of it waits for the games row in the activity trigger (a cycle the lock
  -- manager resolves by aborting one side). A target that is busy or gone answers `lost` before anything is written; the validation
  -- above already proved each target is a player of THIS game, so a missing one is a delete that just committed.
  if p_spectator_ids is not null then
    select count(*) into v_spec_held from (
      select 1 from public.players p where p.game_id = v_id and p.id = any (p_spectator_ids) for no key update skip locked
    ) held;
    if v_spec_held <> cardinality(p_spectator_ids) then
      return jsonb_build_object('status', 'lost', 'reason', 'player_leaving', 'games_flipped', false);
    end if;
  end if;

  -- ---- apply, atomically ----
  -- The final phase rides in the SAME statement as the patch: realtime publishes each row update as it is committed-in-order, so a
  -- separate phase write would let a subscriber render the final board as a live round (running timer) until the second update.
  p_session_patch := p_session_patch || jsonb_build_object('phase', 'finished', 'turn_deadline_at', null);
  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_session_patch) as k;
  execute format(
    'update public.uno_sessions s set (%1$s) = (select %1$s from jsonb_populate_record(null::public.uno_sessions, $1)) where s.game_id = $2',
    v_cols
  ) using p_session_patch, v_id;

  for v_elem in select * from jsonb_array_elements(p_hand_writes) loop
    update public.uno_player_hands
      set cards = coalesce(v_elem->'cards', cards),
          stats = coalesce(v_elem->'stats', stats)
      where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
  end loop;

  -- Series points: added here, against the CURRENT totals, only while scoring is on and no series winner exists.
  if p_series is not null and v_game.uno_series_scoring = true and v_game.uno_series_winner_id is null then
    v_winner := v_winner_uuid::text;
    -- bigint accumulator: a stored total near the integer limit plus the award must not overflow (the target comparison is unchanged)
    v_points := (p_series->>'points')::bigint;
    v_totals := coalesce(v_game.uno_series_scores, '{}'::jsonb);
    v_total := coalesce((v_totals->>v_winner)::bigint, 0) + v_points;
    v_totals := jsonb_set(v_totals, array[v_winner], to_jsonb(v_total));
    update public.games
      set uno_series_scores = v_totals,
          uno_series_winner_id = case when v_total >= v_game.uno_series_target then v_winner else uno_series_winner_id end
      where id = v_id;
  end if;

  if p_spectator_ids is not null then
    update public.players set spectator = true where game_id = v_id and id = any (p_spectator_ids);
  end if;

  -- the instant the result is PUBLISHED: taken after the final row writes (scores, hands), right before the games write
  v_now := clock_timestamp();
  update public.games
    set status = 'finished',
        finished_at = v_now,
        -- the durable marker owed by exactly this finish (the same tracked mechanism game-finish.ts / settle_host_leave use): the
        -- post-finish bookkeeping (room points, round facts, tournament work) runs under it
        finish_bookkeeping = jsonb_build_object('finished_at', v_now, 'attempts', 0)
    where id = v_id and status = 'active';
  v_flipped := found;

  -- the publication time of THIS call only when it published the game; otherwise the time already stored on the game row
  return jsonb_build_object('status', 'finished', 'games_flipped', v_flipped,
    'finished_at', case when v_flipped then v_now else (select g.finished_at from public.games g where g.id = v_id) end);
end;
$$;

revoke execute on function public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], jsonb) from public, anon, authenticated;
grant execute on function public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], jsonb) to service_role;

-- A NON-finishing UNO move in ONE transaction.
--
-- A move used to write the session row and then, in separate statements, the hand rows, the stats and the out-player's spectator flag,
-- so the new session version was visible while its hands were still the old ones: a finish or the next move that read that
-- window ranked or dealt from hands that predate the move. apply_uno_move() is the single transaction under the games lock and
-- then the session lock (the order every function takes): the version claim (compare-and-swap on `updated_at`, decided on the
-- LOCKED row), the session patch, the hand / stats writes, the spectator flags and (optionally) the next turn's deadline.
-- Results (jsonb): { status: applied | lost | invalid, reason? }. `lost`: the version changed, the round is finished, or the game is
-- not `active` any more (the caller writes nothing and answers 409); `invalid`: a malformed payload, nothing written.
-- A move never finishes the round (phase `finished` is refused: finish_uno_session owns that), never changes the rotation
-- (turn_order) or the departure markers (left_player_ids), and must leave a seat on turn.
-- p_restart_turn_timer stamps the next deadline under the locks at the moment the move publishes; p_best_effort_stats makes a
-- stats-only write (the standalone UNO call) best-effort, every other write commits with the move or rolls it back.
create or replace function public.apply_uno_move(
  p_game_id text,
  p_expected_updated_at timestamptz,
  p_session_patch jsonb,
  p_hand_writes jsonb,
  p_spectator_ids uuid[] default null,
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
  v_spec_held integer;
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
  -- the other array columns must be flat too (a nested `{{x}}` literal is stored by PostgreSQL in a text[] / uuid[] column; the turn
  -- logic builds a Set whose member is an array and never recognises the id). Judged on what the patch WRITES, so a stored row
  -- is never what rejects an unrelated move; empty and flat lists stay valid.
  if (p_session_patch ? 'eliminated_player_ids'
      and array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).eliminated_player_ids) > 1)
     or (p_session_patch ? 'finish_order'
      and array_ndims((jsonb_populate_record(null::public.uno_sessions, p_session_patch)).finish_order) > 1) then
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
  -- the direction column only holds 1 or -1 (uno_sessions_direction_check): a patch naming anything else is rejected here, before
  -- any hand is written, instead of raising from the session update (an omitted direction keeps the current value)
  if v_next.direction is null or v_next.direction not in (1, -1) then
    return jsonb_build_object('status', 'invalid', 'reason', 'direction');
  end if;
  -- a published winner must be a player of THIS game (same rule as finish_uno_session): a well-formed uuid naming nobody would pass
  -- the cast and then raise from the session update's foreign key instead of answering `invalid`. An omitted key and an explicit
  -- null are unchanged.
  if p_session_patch ? 'winner_player_id'
     and v_next.winner_player_id is not null
     and not exists (select 1 from public.players p where p.id = v_next.winner_player_id and p.game_id = v_id) then
    return jsonb_build_object('status', 'invalid', 'reason', 'winner');
  end if;
  -- the two player references on the session (uno_pending_player, wd4_player_id) must name a player of THIS game: the foreign key only
  -- proves the player exists, and a well-formed uuid naming nobody would pass the cast and raise from the session update instead of
  -- answering `invalid`. An omitted key and an explicit null are unchanged.
  if exists (
    select 1 from unnest(array[
      case when p_session_patch ? 'uno_pending_player' then v_next.uno_pending_player end,
      case when p_session_patch ? 'wd4_player_id' then v_next.wd4_player_id end
    ]) as t(ref)
    where ref is not null and not exists (select 1 from public.players p where p.id = ref and p.game_id = v_id)
  ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'player_ref');
  end if;
  if p_session_patch->>'phase' = 'finished' then
    return jsonb_build_object('status', 'invalid', 'reason', 'phase_finished');
  end if;
  -- an unknown phase is `invalid` here, not a uno_sessions_phase_check violation raised from the session update (an omitted phase keeps
  -- the current one; `finished` is reserved for finish_uno_session, above)
  if v_next.phase is null
     or v_next.phase not in ('playing', 'choose_color', 'challenge_window', 'swap_target', 'team_leave_decision', 'color_roulette') then
    return jsonb_build_object('status', 'invalid', 'reason', 'phase');
  end if;
  -- A move never changes the round's rotation (only the turn index moves within it; a leave compacts it elsewhere): a substituted rotation could name a uuid with no seat in the game, leaving nobody on turn. Compared with the
  -- session row locked above.
  if v_next.turn_order is distinct from v_session.turn_order then
    return jsonb_build_object('status', 'invalid', 'reason', 'rotation_changed');
  end if;
  -- A move never creates or removes a DEPARTURE marker either (left_player_ids): turn selection skips a marked seat and the cleanup
  -- function reads a marker as a committed departure, so a marker is written only by a departure. Compared with the
  -- session row locked above (an unchanged or omitted list is the normal case).
  if v_next.left_player_ids is distinct from v_session.left_player_ids then
    return jsonb_build_object('status', 'invalid', 'reason', 'departures_changed');
  end if;
  -- A knockout is recorded once: a list this move WRITES must not repeat an id (a later last-card finish counts every entry, so
  -- [B, B] would award two knockouts for one). Judged only when the list changed, so a stored list is never what rejects an
  -- unrelated move (no round can be stranded by an old row); empty and distinct lists are valid.
  -- Ids this move writes are in the canonical lowercase uuid text the turn selection compares them in (turn_order is uuid[], read
  -- as text below): another spelling of a seat would pass the knockout check and count as a second entry.
  if v_next.eliminated_player_ids is distinct from v_session.eliminated_player_ids
     and exists (
       select 1 from unnest(v_next.eliminated_player_ids) x
       where x is null or x !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'eliminated_ids');
  end if;
  if v_next.eliminated_player_ids is distinct from v_session.eliminated_player_ids
     and (select count(distinct x) from unnest(v_next.eliminated_player_ids) x)
         <> coalesce(cardinality(v_next.eliminated_player_ids), 0) then
    return jsonb_build_object('status', 'invalid', 'reason', 'eliminated_duplicate');
  end if;
  -- ... and every id this move ADDS names a seat of THIS round (the locked rotation), or a later last-card finish would count it as a
  -- knockout worth series points. Stored entries are never re-judged (a knocked-out player who later left is out of the rotation).
  if v_next.eliminated_player_ids is distinct from v_session.eliminated_player_ids
     and exists (
       select 1 from unnest(v_next.eliminated_player_ids) x
       where x <> all (coalesce(v_session.eliminated_player_ids, array[]::text[]))
         and x <> all (array(select t::text from unnest(coalesce(v_session.turn_order, array[]::uuid[])) t))
     ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'eliminated_ids');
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
    -- `required` (a boolean) marks a STATS-ONLY credit that commits only with the move: its hand row must still exist (see below)
    if exists (select 1 from jsonb_object_keys(v_elem) k where k not in ('player_id', 'cards', 'stats', 'required'))
       or (v_elem ? 'cards' and jsonb_typeof(v_elem->'cards') <> 'array')
       or (v_elem ? 'cards' and public.uno_cards_malformed(v_elem->'cards'))
       or (v_elem ? 'stats' and jsonb_typeof(v_elem->'stats') <> 'object')
       or (v_elem ? 'required' and jsonb_typeof(v_elem->'required') <> 'boolean') then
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
  -- A CARDS write must land on a seat that can still hold them: not a departed seat (a Team-Up leave records the departure before it
  -- deletes the hand, so a swap with that seat would write the mover's old cards into a row that is about to vanish, or the leave's
  -- cleanup would delete the cards just handed over), and a row that still exists (the rows are locked here, so a delete cannot slip
  -- in before the write: an UPDATE of zero rows would report success with only half of an exchange written). A stats-only write is
  -- unaffected: it never moves cards, and a departed penalty setter's counters are still credited.
  if exists (
    select 1 from jsonb_array_elements(p_hand_writes) e
     where e ? 'cards' and coalesce(v_next.left_player_ids, '[]'::jsonb) ? (((e->>'player_id')::uuid)::text)
  ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'hand_write_departed');
  end if;
  if (select count(*) from (
        select 1 from public.uno_player_hands h
         where h.game_id = v_id
           and h.player_id in (select (e->>'player_id')::uuid from jsonb_array_elements(p_hand_writes) e where e ? 'cards')
         for update
      ) locked)
     <> (select count(*) from jsonb_array_elements(p_hand_writes) e where e ? 'cards') then
    return jsonb_build_object('status', 'invalid', 'reason', 'hand_write_missing');
  end if;
  -- A REQUIRED stats-only credit (a Wild colour choice credits its caster) needs its hand row under lock before the move applies: a
  -- leave that deleted the row without moving the session version would otherwise let the UPDATE match nothing while the colour
  -- choice still hands the turn on. A gone row is a lost claim (the caller reads again). Optional credits (a departed penalty
  -- setter's counters, the standalone UNO call) carry no marker and keep skipping a gone row.
  if (select count(*) from (
        select 1 from public.uno_player_hands h
         where h.game_id = v_id
           and h.player_id in (select (e->>'player_id')::uuid from jsonb_array_elements(p_hand_writes) e
                                where not (e ? 'cards') and e->>'required' = 'true')
         for update
      ) locked)
     <> (select count(*) from jsonb_array_elements(p_hand_writes) e where not (e ? 'cards') and e->>'required' = 'true') then
    return jsonb_build_object('status', 'lost', 'reason', 'stats_row');
  end if;
  -- Every spectator target is a player of THIS game (a NULL element matches no player, so it is rejected by the same test), as
  -- finish_uno_session judges it: an id from another game would update zero rows and the move would still be reported `applied`.
  if p_spectator_ids is not null
     and (array_ndims(p_spectator_ids) > 1
          or (select count(distinct sid) from unnest(p_spectator_ids) sid) <> cardinality(p_spectator_ids)
          or exists (
            select 1 from unnest(p_spectator_ids) sid
            where not exists (select 1 from public.players p where p.id = sid and p.game_id = v_id)
          )) then
    return jsonb_build_object('status', 'invalid', 'reason', 'spectators');
  end if;
  -- The targets are locked without waiting (see finish_uno_session), BEFORE any write: a target whose delete is in flight waits for
  -- the games row this transaction holds, so the spectator update below must never wait for it. A busy or gone target answers
  -- `lost` with nothing written; the caller reads again.
  if p_spectator_ids is not null then
    select count(*) into v_spec_held from (
      select 1 from public.players p where p.game_id = v_id and p.id = any (p_spectator_ids) for no key update skip locked
    ) held;
    if v_spec_held <> cardinality(p_spectator_ids) then
      return jsonb_build_object('status', 'lost');
    end if;
  end if;

  -- The seat that ends up on turn must be able to act in the RESULTING state: with cards in its hand once these writes land (a
  -- write's `cards` replaces the stored hand; an omitted one leaves it). An index naming a seat the same move emptied would leave a
  -- playing session whose draw is rejected ("out of the game") and, without a turn timer, nobody to expire it.
  -- The check judges the RESULTING state, so it applies unless the move touches neither the turn nor the seat on turn's hand: a
  -- patch that keeps the turn index and phase and writes no cards for the seat on turn (the standalone UNO call, which keeps
  -- the deadline) must still work while a Team-Up leave pause leaves the turn on a leaver's seat whose hand is gone. Every
  -- move that changes the turn, leaves the playing phase or rewrites that seat's hand is still judged.
  if v_next.current_turn_index is distinct from v_session.current_turn_index
     or v_next.phase is distinct from v_session.phase
     or exists (
       select 1 from jsonb_array_elements(p_hand_writes) e
        where e ? 'cards' and (e->>'player_id')::uuid = v_next.turn_order[v_next.current_turn_index + 1]) then
    -- LOCK the seat on turn's hand row for the judgement (order: games -> session -> hands, after the writes' own locks): a pass
    -- sends no hand write, so nothing above locked it, and a leave that deletes that hand without moving the session version could
    -- otherwise commit between this read and the publish, leaving a turn on a seat with no hand. A row that is already gone is not
    -- found by the check below, so the handoff is rejected; a present one stays locked until this move commits.
    perform 1 from public.uno_player_hands h
     where h.game_id = v_id and h.player_id = v_next.turn_order[v_next.current_turn_index + 1]
     for update;
  end if;
  if (v_next.current_turn_index is distinct from v_session.current_turn_index
      or v_next.phase is distinct from v_session.phase
      or exists (
        select 1 from jsonb_array_elements(p_hand_writes) e
         where e ? 'cards' and (e->>'player_id')::uuid = v_next.turn_order[v_next.current_turn_index + 1]))
     and not exists (
    select 1
      from public.uno_player_hands h
      left join lateral (
        select e->'cards' as cards from jsonb_array_elements(p_hand_writes) e
         where (e->>'player_id')::uuid = h.player_id and e ? 'cards' limit 1
      ) w on true
     where h.game_id = v_id
       and h.player_id = v_next.turn_order[v_next.current_turn_index + 1]
       and jsonb_array_length(coalesce(w.cards, h.cards)) > 0
  ) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_seat_without_hand');
  end if;
  -- ... and it must not be a seat the RESULTING elimination list knocked out: a patch that hands the turn to B and adds B to
  -- `eliminated_player_ids` in the same move passes the hand check while B still holds cards, and would leave a playing round whose
  -- seat on turn is watching (in an untimed round nobody can advance it). Judged when the move changes the turn, the phase or the
  -- elimination list, so the standalone UNO call (which keeps all three) stays valid during a Team-Up leave pause.
  if (v_next.current_turn_index is distinct from v_session.current_turn_index
      or v_next.phase is distinct from v_session.phase
      or v_next.eliminated_player_ids is distinct from v_session.eliminated_player_ids)
     and v_next.turn_order[v_next.current_turn_index + 1]::text = any (coalesce(v_next.eliminated_player_ids, array[]::text[])) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_seat_eliminated');
  end if;
  -- ... nor a seat that has DEPARTED (left_player_ids, which a move cannot change): a producer working from a snapshot that
  -- predates a leave could hand the turn to a seat that can no longer act. Same judgement condition as above, minus the
  -- elimination list (a departure list that changed was rejected earlier).
  if (v_next.current_turn_index is distinct from v_session.current_turn_index
      or v_next.phase is distinct from v_session.phase)
     and coalesce(v_next.left_player_ids, '[]'::jsonb) ? (v_next.turn_order[v_next.current_turn_index + 1])::text then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_seat_departed');
  end if;
  -- ... nor a seat this same move makes a SPECTATOR (p_spectator_ids): the spectator write would leave that seat on turn while it
  -- watches (an untimed round then has no seat that can act). Judged for EVERY move, a kept turn included: a move that keeps B on
  -- turn must not list B either (the application's standalone UNO call sends no spectator ids at all).
  if v_next.turn_order[v_next.current_turn_index + 1] = any (coalesce(p_spectator_ids, array[]::uuid[])) then
    return jsonb_build_object('status', 'invalid', 'reason', 'turn_seat_spectator');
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
        -- The row is locked with SKIP LOCKED first, so a busy row (a concurrent leave or writer) is skipped, never waited for: a wait
        -- that reaches statement_timeout raises query_canceled, which no handler here catches and which would abort the whole call
        -- before it records `uno_called`. Only this optional lock skips; every required lock above and every ordinary stats write waits.
        perform 1 from public.uno_player_hands h
         where h.game_id = v_id and h.player_id = (v_elem->>'player_id')::uuid
         for update skip locked;
        if found then
          update public.uno_player_hands
            set stats = coalesce(v_elem->'stats', stats)
            where game_id = v_id and player_id = (v_elem->>'player_id')::uuid;
        else
          raise warning 'apply_uno_move: stats write for % skipped (row busy or gone)', v_elem->>'player_id';
        end if;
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

  -- The hand rows and spectator flags are written FIRST and the session row LAST, with the NEXT turn's deadline in the SAME
  -- update as the turn index: the deadline starts at the moment the move publishes (a lock wait on a hand row never spends the
  -- next turn's time), and a subscriber never receives a new turn paired with the previous turn's deadline (every committed
  -- row version of uno_sessions is consistent; realtime delivers each change after commit).
  if coalesce(p_restart_turn_timer, false) then
    p_session_patch := p_session_patch || jsonb_build_object(
      'turn_deadline_at',
      -- rounded UP to a whole millisecond: the server compares deadlines as JavaScript dates (millisecond precision), so a
      -- sub-millisecond deadline would read as passed up to a millisecond early; rounding up never shortens a turn
      case when coalesce(v_timer, 0) > 0
           then to_jsonb(date_trunc('milliseconds', clock_timestamp() + make_interval(secs => v_timer) + interval '999 microseconds'))
           else 'null'::jsonb end
    );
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


  return jsonb_build_object('status', 'applied');
end;
$$;

revoke execute on function public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean) from public, anon, authenticated;
grant execute on function public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean) to service_role;
