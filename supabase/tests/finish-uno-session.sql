-- Repeatable test for public.finish_uno_session() (supabase/migrations/20261204000000_finish_uno_session.sql).
--
--   psql "$DB" -v ON_ERROR_STOP=1 -f supabase/tests/finish-uno-session.sql
-- One transaction, rolled back at the end. Any failed assertion raises and exits non-zero. Run against a fully
-- migrated database (supabase db reset, or every migration applied in order).
--
-- Cases: a normal finish applies the whole payload atomically; a repeat is `already_finished`, awards nothing
-- again and only completes the games flip; a stale version is `lost` and changes nothing; malformed payloads are
-- `invalid` and change nothing; NULL arguments raise; privileges (anon / authenticated denied, service_role
-- allowed). The concurrent double finish is in finish-session-locks.sh.

begin;

create function pg_temp.assert_eq(label text, got anyelement, want anyelement) returns void language plpgsql as $$
begin
  if got is distinct from want then
    raise exception 'FAIL %: got %, want %', label, got, want;
  end if;
end $$;

create function pg_temp.pid(n int) returns uuid language sql as $$ select ('00000000-0000-0000-0000-000000000' || lpad(n::text, 3, '0'))::uuid $$;

-- A live Uno game GU<n>: players 1..3 (ids pid(n*10+1..3)), a session at version t0, three one-card hands.
create function pg_temp.mk(gid text, n int, series boolean default false) returns timestamptz language plpgsql as $$
declare
  t0 timestamptz := '2026-01-01T00:00:00.123456Z';
begin
  insert into public.games (id, title, host_token, game_type, status, uno_series_scoring, uno_series_target)
    values (gid, 'finish test', 'tok-' || gid, 'uno', 'waiting', series, 100);
  insert into public.players (id, game_id, name) values
    (pg_temp.pid(n * 10 + 1), gid, 'A'), (pg_temp.pid(n * 10 + 2), gid, 'B'), (pg_temp.pid(n * 10 + 3), gid, 'C');
  -- Seats are inserted while the game is `waiting` and the game is activated AFTERWARDS: a seat insert into an ACTIVE uno round is
  -- refused (error code UF409), it is NOT converted into a spectator (see 6m3, which tests both the refusal and an explicit spectator).
  update public.games set status = 'active' where id = gid;
  insert into public.uno_sessions (game_id, turn_order, phase, draw_pile, status_message, updated_at)
    values (gid, array[pg_temp.pid(n * 10 + 1), pg_temp.pid(n * 10 + 2), pg_temp.pid(n * 10 + 3)], 'playing',
            '[{"id":"w1"}]'::jsonb, 'playing', t0);
  -- a RUNNING turn deadline, so a finish that stops clearing it is visible
  update public.uno_sessions set turn_deadline_at = now() + interval '1 hour' where game_id = gid;
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values
    (gid, pg_temp.pid(n * 10 + 1), '[{"id":"a1"}]', 0), (gid, pg_temp.pid(n * 10 + 2), '[{"id":"b1"}]', 1),
    (gid, pg_temp.pid(n * 10 + 3), '[{"id":"c1"}]', 2);
  -- the version trigger strictly advances updated_at on every update; read back the stored value
  return (select updated_at from public.uno_sessions where game_id = gid);
end $$;

create function pg_temp.sess(gid text) returns public.uno_sessions language sql as $$ select * from public.uno_sessions where game_id = gid $$;
create function pg_temp.g(gid text) returns public.games language sql as $$ select * from public.games where id = gid $$;
create function pg_temp.hand(gid text, n int, k int) returns jsonb language sql as $$
  select cards from public.uno_player_hands where game_id = gid and player_id = pg_temp.pid(n * 10 + k) $$;

-- 1. Normal finish: everything lands in one go.
do $$
declare
  v_v timestamptz := pg_temp.mk('GU1', 1, true);
  v_out jsonb;
begin
  v_out := public.finish_uno_session(
    'GU1', v_v,
    jsonb_build_object('winner_player_id', pg_temp.pid(11), 'status_message', 'A wins', 'draw_pile', '[]'::jsonb),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(11), 'cards', '[{"id":"w1"},{"id":"a1"}]'::jsonb,
                                         'stats', '{"uno_uno_calls":1}'::jsonb)),
    jsonb_build_object('winner_id', pg_temp.pid(11)::text, 'points', 40),
    array[pg_temp.pid(12)], null);
  perform pg_temp.assert_eq('1 status', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('1 flipped', v_out->>'games_flipped', 'true');
  perform pg_temp.assert_eq('1 phase', (pg_temp.sess('GU1')).phase, 'finished');
  perform pg_temp.assert_eq('1 winner', (pg_temp.sess('GU1')).winner_player_id, pg_temp.pid(11));
  perform pg_temp.assert_eq('1 pile patched', (pg_temp.sess('GU1')).draw_pile, '[]'::jsonb);
  perform pg_temp.assert_eq('1 deadline cleared', (pg_temp.sess('GU1')).turn_deadline_at is null, true);
  perform pg_temp.assert_eq('1 hand written', pg_temp.hand('GU1', 1, 1), '[{"id":"w1"},{"id":"a1"}]'::jsonb);
  perform pg_temp.assert_eq('1 stats written', (select stats from public.uno_player_hands where game_id = 'GU1' and player_id = pg_temp.pid(11)), '{"uno_uno_calls":1}'::jsonb);
  perform pg_temp.assert_eq('1 other hand untouched', pg_temp.hand('GU1', 1, 2), '[{"id":"b1"}]'::jsonb);
  perform pg_temp.assert_eq('1 series points', (pg_temp.g('GU1')).uno_series_scores, jsonb_build_object(pg_temp.pid(11)::text, 40));
  perform pg_temp.assert_eq('1 series winner not yet (40 < 100)', (pg_temp.g('GU1')).uno_series_winner_id, null::text);
  perform pg_temp.assert_eq('1 spectator flag', (select spectator from public.players where id = pg_temp.pid(12)), true);
  perform pg_temp.assert_eq('1 game finished', (pg_temp.g('GU1')).status, 'finished');
  perform pg_temp.assert_eq('1 finished_at', (pg_temp.g('GU1')).finished_at is not null, true);
  perform pg_temp.assert_eq('1 bookkeeping marker owed by this finish', ((pg_temp.g('GU1')).finish_bookkeeping->>'finished_at')::timestamptz, (pg_temp.g('GU1')).finished_at);
end $$;

-- 2. A second call is already_finished: no re-award, no rewrite, flip completed idempotently.
do $$
declare
  v_v timestamptz := (pg_temp.sess('GU1')).updated_at;
  v_out jsonb;
  v_scores jsonb := (pg_temp.g('GU1')).uno_series_scores;
  v_hand jsonb := pg_temp.hand('GU1', 1, 1);
begin
  v_out := public.finish_uno_session('GU1', v_v, '{"status_message":"second"}'::jsonb,
    '[{"player_id":"00000000-0000-0000-0000-000000000011","cards":[]}]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(11)::text, 'points', 40), null, null);
  perform pg_temp.assert_eq('2 status', v_out->>'status', 'already_finished');
  perform pg_temp.assert_eq('2 nothing to flip', v_out->>'games_flipped', 'false');
  perform pg_temp.assert_eq('2 points awarded exactly once', (pg_temp.g('GU1')).uno_series_scores, v_scores);
  perform pg_temp.assert_eq('2 hand not rewritten', pg_temp.hand('GU1', 1, 1), v_hand);
  perform pg_temp.assert_eq('2 session not rewritten', (pg_temp.sess('GU1')).status_message, 'A wins');
end $$;

-- 3. Session finished but the games row still active (a flip that failed): already_finished completes the flip.
do $$
declare
  v_v timestamptz := pg_temp.mk('GU3', 3, true);
  v_out jsonb;
begin
  update public.uno_sessions set phase = 'finished' where game_id = 'GU3';
  v_out := public.finish_uno_session('GU3', v_v, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(31)::text, 'points', 500), null, null);
  perform pg_temp.assert_eq('3 status', v_out->>'status', 'already_finished');
  perform pg_temp.assert_eq('3 flip completed', v_out->>'games_flipped', 'true');
  perform pg_temp.assert_eq('3 game finished', (pg_temp.g('GU3')).status, 'finished');
  perform pg_temp.assert_eq('3 no points awarded on already_finished', (pg_temp.g('GU3')).uno_series_scores, '{}'::jsonb);
  perform pg_temp.assert_eq('3 marker written', (pg_temp.g('GU3')).finish_bookkeeping is not null, true);
  -- and a repeat flips nothing
  perform pg_temp.assert_eq('3 repeat', public.finish_uno_session('GU3', v_v, '{}'::jsonb, '[]'::jsonb)->>'games_flipped', 'false');
end $$;

-- 4. Stale version: lost, nothing written.
do $$
declare
  v_v timestamptz := pg_temp.mk('GU4', 4, true);
  v_out jsonb;
begin
  v_out := public.finish_uno_session('GU4', v_v - interval '1 microsecond', '{"status_message":"stale"}'::jsonb,
    '[{"player_id":"00000000-0000-0000-0000-000000000041","cards":[]}]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(41)::text, 'points', 10), array[pg_temp.pid(42)], pg_temp.pid(43));
  perform pg_temp.assert_eq('4 status', v_out->>'status', 'lost');
  perform pg_temp.assert_eq('4 phase', (pg_temp.sess('GU4')).phase, 'playing');
  perform pg_temp.assert_eq('4 message', (pg_temp.sess('GU4')).status_message, 'playing');
  perform pg_temp.assert_eq('4 hand', pg_temp.hand('GU4', 4, 1), '[{"id":"a1"}]'::jsonb);
  perform pg_temp.assert_eq('4 points', (pg_temp.g('GU4')).uno_series_scores, '{}'::jsonb);
  perform pg_temp.assert_eq('4 spectator', (select spectator from public.players where id = pg_temp.pid(42)), false);
  perform pg_temp.assert_eq('4 leaver kept', (select count(*) from public.players where id = pg_temp.pid(43)), 1::bigint);
  perform pg_temp.assert_eq('4 game active', (pg_temp.g('GU4')).status, 'active');
end $$;

-- 5. Malformed payloads: invalid, nothing written (not even the valid parts).
do $$
declare
  v_v timestamptz := pg_temp.mk('GU5', 5, true);
  v_ok_hand jsonb := '[{"player_id":"00000000-0000-0000-0000-000000000051","cards":[]}]';
  v_out jsonb;
begin
  v_out := public.finish_uno_session('GU5', v_v, '{"game_id":"X"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('5a protected column', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{"phase":"playing"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('5b phase is not patchable', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{"updated_at":"2020-01-01"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('5c version is not patchable', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{"no_such_column":1}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('5d unknown column', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '[]'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('5e patch not an object', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{}'::jsonb, '{}'::jsonb);
  perform pg_temp.assert_eq('5f hands not an array', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{"status_message":"x"}'::jsonb, '[{"player_id":"nope"}]'::jsonb);
  perform pg_temp.assert_eq('5g bad player id', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{}'::jsonb, '[{"player_id":"00000000-0000-0000-0000-000000000051","owner":"x"}]'::jsonb);
  perform pg_temp.assert_eq('5h unknown hand key', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{}'::jsonb, '[{"player_id":"00000000-0000-0000-0000-000000000051","cards":"x"}]'::jsonb);
  perform pg_temp.assert_eq('5i cards not an array', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{}'::jsonb, v_ok_hand, '{"winner_id":"","points":1}'::jsonb);
  perform pg_temp.assert_eq('5j series winner', v_out->>'status', 'invalid');
  v_out := public.finish_uno_session('GU5', v_v, '{}'::jsonb, v_ok_hand, '{"winner_id":"00000000-0000-0000-0000-000000000051","points":-3}'::jsonb);
  perform pg_temp.assert_eq('5k series points', v_out->>'status', 'invalid');
  perform pg_temp.assert_eq('5 still active', (pg_temp.g('GU5')).status, 'active');
  perform pg_temp.assert_eq('5 session version unchanged', (pg_temp.sess('GU5')).updated_at, v_v);
  -- the rejected calls also carried a valid write that clears player 51's hand: none of it landed
  perform pg_temp.assert_eq('5 rejected series calls wrote no hand', (pg_temp.hand('GU5', 5, 1))::text, '[{"id": "a1"}]');
  -- a missing game / session is reported, not raised
  perform pg_temp.assert_eq('5l missing game', public.finish_uno_session('NOPE', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
end $$;

-- 5m. Control for 5k: the same seated winner with valid points is a finish, so 5k fails ONLY on the negative points;
-- duplicate spectator ids are invalid (the contract), distinct seated ones are accepted.
do $$
declare
  v_v timestamptz := pg_temp.mk('GU5M', 19, true);
begin
  perform pg_temp.assert_eq('5m duplicate spectator ids', public.finish_uno_session('GU5M', v_v, '{}'::jsonb, '[]'::jsonb, null,
    array[pg_temp.pid(191), pg_temp.pid(191)])->>'status', 'invalid');
  perform pg_temp.assert_eq('5m nothing written', (pg_temp.sess('GU5M')).phase, 'playing');
  perform pg_temp.assert_eq('5m seated winner, valid points', public.finish_uno_session('GU5M', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(191)::text, 'points', 3), array[pg_temp.pid(191), pg_temp.pid(192)])->>'status', 'finished');
end $$;

-- 5n. The series winner is parsed once as a uuid: an UPPERCASE spelling of a seated player is that player, and the score
-- is keyed by the canonical (lower-case) text, so two spellings can never accumulate under two keys.
do $$
declare
  v_v timestamptz := pg_temp.mk('GU5N', 20, true);
begin
  -- a player whose uuid has HEX LETTERS (an all-digit uuid reads the same upper and lower case)
  -- fixture: a seat inserted into a round that is already active (the join guard is for real joins)
  alter table public.players disable trigger players_seat_only_while_waiting;
  insert into public.players (id, game_id, name) values ('abcdef00-0000-0000-0000-0000000000ab', 'GU5N', 'Hex');
  alter table public.players enable trigger players_seat_only_while_waiting;
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('GU5N', 'abcdef00-0000-0000-0000-0000000000ab', '[]', 9);
  update public.games set uno_series_scores = jsonb_build_object('abcdef00-0000-0000-0000-0000000000ab', 10) where id = 'GU5N';
  perform pg_temp.assert_eq('5n uppercase winner spelling', public.finish_uno_session('GU5N', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', 'ABCDEF00-0000-0000-0000-0000000000AB', 'points', 5))->>'status', 'finished');
  perform pg_temp.assert_eq('5n one key, accumulated', (select uno_series_scores from public.games where id = 'GU5N'),
    jsonb_build_object('abcdef00-0000-0000-0000-0000000000ab', 15));
end $$;

-- 6. Reaching the series target records the series winner; a leaver's hand is removed in the same step (the SEAT is carried in the
--    marker owed by the finish and deleted with it: see 6aa).
do $$
declare
  v_v timestamptz := pg_temp.mk('GU6', 6, true);
  v_out jsonb;
begin
  update public.games set uno_series_scores = jsonb_build_object(pg_temp.pid(61)::text, 80) where id = 'GU6';
  v_out := public.finish_uno_session('GU6', v_v, '{"status_message":"B left"}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(61)::text, 'points', 30), null, pg_temp.pid(62));
  perform pg_temp.assert_eq('6 status', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('6 total', (pg_temp.g('GU6')).uno_series_scores->>(pg_temp.pid(61)::text), '110');
  perform pg_temp.assert_eq('6 series winner', (pg_temp.g('GU6')).uno_series_winner_id, pg_temp.pid(61)::text);
  perform pg_temp.assert_eq('6 leaver seat awaits the bookkeeping that credits it', (select count(*) from public.players where id = pg_temp.pid(62)), 1::bigint);
  perform pg_temp.assert_eq('6 the marker carries the leaver', (pg_temp.g('GU6')).finish_bookkeeping->>'leaver', pg_temp.pid(62)::text);
  perform pg_temp.assert_eq('6 leaver hand removed', (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(62)), 0::bigint);
  -- a series that is already won is not extended
  perform pg_temp.mk('GU7', 7, true);
  update public.games set uno_series_winner_id = 'someone', uno_series_scores = '{"x":5}' where id = 'GU7';
  v_out := public.finish_uno_session('GU7', (pg_temp.sess('GU7')).updated_at, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(71)::text, 'points', 50));
  perform pg_temp.assert_eq('7 series already won: a valid finish, not a rejected one', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('7 series already won: untouched', (pg_temp.g('GU7')).uno_series_scores, '{"x":5}'::jsonb);
  -- series scoring off: no points
  perform pg_temp.mk('GU8', 8, false);
  v_out := public.finish_uno_session('GU8', (pg_temp.sess('GU8')).updated_at, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(81)::text, 'points', 50));
  perform pg_temp.assert_eq('8 scoring off: a valid finish, not a rejected one', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('8 scoring off: no points', (pg_temp.g('GU8')).uno_series_scores, '{}'::jsonb);
  -- series points are validated as integers BEFORE the cast: a fractional / out-of-range value is `invalid`, not an error
  perform pg_temp.mk('GUG', 16, true);
  perform pg_temp.assert_eq('8b fractional points', public.finish_uno_session('GUG', (pg_temp.sess('GUG')).updated_at, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(161)::text, 'points', 1.5))->>'status', 'invalid');
  perform pg_temp.assert_eq('8b huge points', public.finish_uno_session('GUG', (pg_temp.sess('GUG')).updated_at, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(161)::text, 'points', 99999999999))->>'status', 'invalid');
  perform pg_temp.assert_eq('8b nothing written', (pg_temp.sess('GUG')).phase, 'playing');
end $$;

-- 6b. An already finished round never removes anyone from the published result, and re-awards nothing.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUA', 0, true);
  v_out jsonb;
begin
  update public.uno_sessions set phase = 'finished' where game_id = 'GUA';
  v_out := public.finish_uno_session('GUA', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(1)::text, 'points', 500), null, pg_temp.pid(2));
  perform pg_temp.assert_eq('6b status', v_out->>'status', 'already_finished');
  perform pg_temp.assert_eq('6b leaver kept in the published result', (select count(*) from public.players where id = pg_temp.pid(2)), 1::bigint);
  perform pg_temp.assert_eq('6b leaver hand kept', (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(2)), 1::bigint);
  perform pg_temp.assert_eq('6b no points', (pg_temp.g('GUA')).uno_series_scores, '{}'::jsonb);
end $$;

-- 6c. Payload identity hardening: a JSON null / non-string / duplicated / foreign player id is invalid and writes nothing.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUB', 12, true);
  v_other timestamptz := pg_temp.mk('GUC', 11, false);
begin
  -- player 121 holds NON-EMPTY stats: the rejected duplicate payload would overwrite them with {} if it were applied
  update public.uno_player_hands set stats = '{"uno_hs_knockouts": 3}'::jsonb where game_id = 'GUB' and player_id = pg_temp.pid(121);
  perform pg_temp.assert_eq('6c null player id', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[{"player_id":null,"cards":[]}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c numeric player id', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[{"player_id":5,"cards":[]}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c duplicate player id', public.finish_uno_session('GUB', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(121), 'cards', '[]'::jsonb), jsonb_build_object('player_id', pg_temp.pid(121), 'stats', '{}'::jsonb)))->>'status', 'invalid');
  -- a player id with hex letters, so its lower- and upper-case spellings really differ as text
  -- fixture: a seat inserted into a round that is already active (the join guard is for real joins)
  alter table public.players disable trigger players_seat_only_while_waiting;
  insert into public.players (id, game_id, name) values ('abcdef00-0000-0000-0000-00000000abcd', 'GUB', 'Hex');
  alter table public.players enable trigger players_seat_only_while_waiting;
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('GUB', 'abcdef00-0000-0000-0000-00000000abcd', '[]', 9);
  perform pg_temp.assert_eq('6c duplicate player id, mixed case', public.finish_uno_session('GUB', v_v, '{}'::jsonb,
    '[{"player_id":"abcdef00-0000-0000-0000-00000000abcd","cards":[]},{"player_id":"ABCDEF00-0000-0000-0000-00000000ABCD","stats":{}}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series without points', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(121)::text))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series without winner', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, '{"points":1}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series with zero points is valid', public.finish_uno_session('GUC', (pg_temp.sess('GUC')).updated_at, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(111)::text, 'points', 0))->>'status', 'finished');
  perform pg_temp.assert_eq('6c player of another game', public.finish_uno_session('GUB', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'cards', '[]'::jsonb)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series winner of another game', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(111)::text, 'points', 1))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series winner not a string', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, '{"winner_id":7,"points":1}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series points not a number', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(121)::text, 'points', '5'))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c null spectator', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, null, array[null]::uuid[])->>'status', 'invalid');
  perform pg_temp.assert_eq('6c spectator of another game', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, null, array[pg_temp.pid(111)])->>'status', 'invalid');
  perform pg_temp.assert_eq('6c removal of another game player', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, null, null, pg_temp.pid(111))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c nothing written', (pg_temp.sess('GUB')).phase, 'playing');
  perform pg_temp.assert_eq('6c game still active', (pg_temp.g('GUB')).status, 'active');
  -- every entity the rejected batches could have written: the other game's hand, seat and spectator flag, and this game's
  -- own hand / stats / rows named by the duplicate-write payload
  perform pg_temp.assert_eq('6c the other game''s player is untouched', ((pg_temp.hand('GUC', 11, 1))::text,
    (select count(*) from public.players where id = pg_temp.pid(111)), (select spectator from public.players where id = pg_temp.pid(111)))::text, '("[{""id"": ""a1""}]",1,f)');
  perform pg_temp.assert_eq('6c this game''s rows are untouched', ((pg_temp.hand('GUB', 12, 1))::text,
    (select count(*) from public.players where game_id = 'GUB' and spectator = true),
    (select stats from public.uno_player_hands where game_id = 'GUB' and player_id = pg_temp.pid(121))::text)::text, '("[{""id"": ""a1""}]",0,"{""uno_hs_knockouts"": 3}")');
end $$;

-- 6d. Round identity: a finish decided about another round is lost; a replayed (waiting) game is never re-finished.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUD', 13, true);
begin
  update public.games set session_started_at = '2026-02-01T00:00:00Z', sessions_played = 3, game_duration_seconds = 120 where id = 'GUD';
  perform pg_temp.assert_eq('6d other round (started_at)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null,
    '{"session_started_at":"2026-01-01T00:00:00Z"}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d other round (sessions_played)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null,
    '{"sessions_played":2}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d round mismatch is flagged as such', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"sessions_played":2}'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6d round shape', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"x":1}'::jsonb)->>'status', 'invalid');
  -- malformed fields are `invalid` (never a cast error); a valid value naming another round / limit stays `lost`
  perform pg_temp.assert_eq('6d text sessions_played', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"sessions_played":"bad"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d fractional sessions_played', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"sessions_played":1.5}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d huge sessions_played', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"sessions_played":99999999999}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d unparsable started_at', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"session_started_at":"not a date"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d numeric started_at', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"session_started_at":5}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d text duration', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"game_duration_seconds":"x"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d explicit null is compared (game has a value)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"sessions_played":null}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d older time limit (extension happened)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"game_duration_seconds":60}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d older time limit reason', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '{"game_duration_seconds":60}'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6d finish: bad patch value', public.finish_uno_session('GUD', v_v, '{"winner_player_id":"not-a-uuid"}'::jsonb, '[]'::jsonb, null, null, null,
    '{"sessions_played":3,"session_started_at":"2026-02-01T00:00:00Z","game_duration_seconds":120}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d finish: 2-d spectators (distinct, seated: only the dimension check can reject)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null,
    array[[pg_temp.pid(131)], [pg_temp.pid(132)]]::uuid[], null,
    '{"sessions_played":3,"session_started_at":"2026-02-01T00:00:00Z","game_duration_seconds":120}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d nothing written', (pg_temp.sess('GUD')).phase, 'playing');
  -- the round check also guards the already-finished branch
  update public.uno_sessions set phase = 'finished' where game_id = 'GUD';
  perform pg_temp.assert_eq('6d already finished but another round', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null,
    '{"sessions_played":2}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d game untouched', (pg_temp.g('GUD')).status, 'active');
  -- matching round: finishes (here: repairs the flip)
  perform pg_temp.assert_eq('6d matching round', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null,
    '{"sessions_played":3,"session_started_at":"2026-02-01T00:00:00Z","game_duration_seconds":120}'::jsonb)->>'status', 'already_finished');
  perform pg_temp.assert_eq('6d flipped', (pg_temp.g('GUD')).status, 'finished');
  -- a replayed game (waiting) with the finished session row left over is NOT flipped again
  update public.games set status = 'waiting', finished_at = null, finish_bookkeeping = null where id = 'GUD';
  perform pg_temp.assert_eq('6d replay: no flip', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb)->>'games_flipped', 'false');
  perform pg_temp.assert_eq('6d replay: still waiting', (pg_temp.g('GUD')).status, 'waiting');
end $$;

-- 6e. A game that was already ended otherwise (admin kill-switch) keeps its finished_at: the finish still lands on the
--     session but flips nothing.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUE', 14, false);
  v_out jsonb;
begin
  update public.games set status = 'finished', finished_at = '2026-03-01T00:00:00Z' where id = 'GUE';
  v_out := public.finish_uno_session('GUE', v_v, '{}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6e status', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('6e no flip', v_out->>'games_flipped', 'false');
  perform pg_temp.assert_eq('6e the session did finish', (pg_temp.sess('GUE')).phase, 'finished');
  perform pg_temp.assert_eq('6e finished_at kept', (pg_temp.g('GUE')).finished_at, '2026-03-01T00:00:00Z'::timestamptz);
end $$;

-- 6e2. A GAMEPLAY finish (a patch, hand writes, series points) on a game that is no longer active writes nothing.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXE2', 66, false);
  v_out jsonb;
begin
  update public.games set status = 'finished', finished_at = '2026-03-01T00:00:00Z' where id = 'GXE2';
  -- each guard on its OWN: a patch-only finish and a hand-only finish are each refused after the Admin End (a function that stopped
  -- checking either field would otherwise still be refused by the other one)
  v_out := public.finish_uno_session('GXE2', v_v, '{"status_message":"late"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6e2 patch only: lost', (v_out->>'status', v_out->>'reason')::text, '(lost,game_ended)');
  perform pg_temp.assert_eq('6e2 patch only: nothing written', ((pg_temp.sess('GXE2')).phase, (pg_temp.sess('GXE2')).updated_at = v_v, (pg_temp.sess('GXE2')).status_message is distinct from 'late')::text, '(playing,t,t)');
  v_out := public.finish_uno_session('GXE2', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(661), 'cards', '[]'::jsonb)));
  perform pg_temp.assert_eq('6e2 hand only: lost', (v_out->>'status', v_out->>'reason')::text, '(lost,game_ended)');
  perform pg_temp.assert_eq('6e2 hand only: the published hand is unchanged', ((pg_temp.sess('GXE2')).phase, pg_temp.hand('GXE2', 66, 1))::text, '(playing,"[{""id"": ""a1""}]")');
  v_out := public.finish_uno_session('GXE2', v_v, '{"status_message":"late"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(661), 'cards', '[]'::jsonb)));
  perform pg_temp.assert_eq('6e2 lost', (v_out->>'status', v_out->>'reason')::text, '(lost,game_ended)');
  perform pg_temp.assert_eq('6e2 nothing written', ((pg_temp.sess('GXE2')).phase, (pg_temp.sess('GXE2')).updated_at = v_v, pg_temp.hand('GXE2', 66, 1))::text, '(playing,t,"[{""id"": ""a1""}]")');
  update public.games set status = 'active' where id = 'GXE2';
  perform pg_temp.assert_eq('6e2 control: active', public.finish_uno_session('GXE2', v_v, '{"status_message":"late"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(661), 'cards', '[]'::jsonb)))->>'status', 'finished');
end $$;


-- 6e3. A gameplay finish cannot publish a departure marker: only the validated Team-Up finishing leave writes one.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXE3', 67, false);
  v_out jsonb;
begin
  v_out := public.finish_uno_session('GXE3', v_v,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(672)::text), 'status_message', 'x'), '[]'::jsonb);
  perform pg_temp.assert_eq('6e3 a marker without a departing seat is invalid', (v_out->>'status', v_out->>'reason')::text, '(invalid,departures_changed)');
  perform pg_temp.assert_eq('6e3 nothing written', ((pg_temp.sess('GXE3')).phase, (pg_temp.sess('GXE3')).updated_at = v_v, (pg_temp.sess('GXE3')).left_player_ids)::text, '(playing,t,[])');
  -- an ordinary finishing leave (not Team-Up) cannot write one either
  v_out := public.finish_uno_session('GXE3', v_v, jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(672)::text)),
    '[]'::jsonb, null, null, pg_temp.pid(672));
  perform pg_temp.assert_eq('6e3 an ordinary leave writes no marker', (v_out->>'status', v_out->>'reason')::text, '(invalid,departures_changed)');
  -- control: an omitted marker list, and an unchanged one, are ordinary
  perform pg_temp.assert_eq('6e3 control: unchanged list', public.finish_uno_session('GXE3', v_v,
    jsonb_build_object('left_player_ids', (pg_temp.sess('GXE3')).left_player_ids, 'status_message', 'ok'), '[]'::jsonb)->>'status', 'finished');
end $$;


-- 6f. apply_uno_move: the session claim, the hands / stats and the spectator flag commit together.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUF', 15, false);
  v_v2 timestamptz;
  v_out jsonb;
begin
  v_out := public.apply_uno_move('GUF', v_v, '{"status_message":"moved","current_turn_index":1,"phase":"choose_color"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(151), 'cards', '[{"id":"z"}]'::jsonb, 'stats', '{"k":1}'::jsonb),
                      jsonb_build_object('player_id', pg_temp.pid(152), 'stats', '{"k":2}'::jsonb)),
    array[pg_temp.pid(153)]);
  perform pg_temp.assert_eq('6f applied', v_out->>'status', 'applied');
  perform pg_temp.assert_eq('6f session', ((pg_temp.sess('GUF')).status_message, (pg_temp.sess('GUF')).current_turn_index, (pg_temp.sess('GUF')).phase)::text, '(moved,1,choose_color)');
  perform pg_temp.assert_eq('6f version advanced', (pg_temp.sess('GUF')).updated_at > v_v, true);
  perform pg_temp.assert_eq('6f hand A', pg_temp.hand('GUF', 15, 1), '[{"id":"z"}]'::jsonb);
  perform pg_temp.assert_eq('6f stats A', (select stats from public.uno_player_hands where game_id = 'GUF' and player_id = pg_temp.pid(151)), '{"k":1}'::jsonb);
  perform pg_temp.assert_eq('6f hand B untouched, stats set', (pg_temp.hand('GUF', 15, 2), (select stats from public.uno_player_hands where game_id = 'GUF' and player_id = pg_temp.pid(152)))::text, '("[{""id"": ""b1""}]","{""k"": 2}")');
  perform pg_temp.assert_eq('6f spectator', (select spectator from public.players where id = pg_temp.pid(153)), true);
  v_v2 := (pg_temp.sess('GUF')).updated_at;
  perform pg_temp.assert_eq('6f empty patch', public.apply_uno_move('GUF', v_v2, '{}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6f empty patch advances the version', (pg_temp.sess('GUF')).updated_at > v_v2, true);
  -- stale version: lost, nothing written
  perform pg_temp.assert_eq('6f stale', public.apply_uno_move('GUF', v_v, '{"status_message":"stale"}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(151), 'cards', '[]'::jsonb)))->>'status', 'lost');
  perform pg_temp.assert_eq('6f stale: nothing written', pg_temp.hand('GUF', 15, 1), '[{"id":"z"}]'::jsonb);
  -- malformed (none of these may advance the session version)
  perform set_config('t.guf_version', (pg_temp.sess('GUF')).updated_at::text, false);
  perform pg_temp.assert_eq('6f phase finished', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{"phase":"finished"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6f protected column', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{"updated_at":"2020-01-01"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6f unknown column', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{"nope":1}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6f null player id', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[{"player_id":null,"cards":[]}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6f bad key', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(151), 'owner', 'x')))->>'status', 'invalid');
  perform pg_temp.assert_eq('6f duplicate (mixed case)', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb,
    '[{"player_id":"abcdef00-0000-0000-0000-00000000abcd","cards":[]},{"player_id":"ABCDEF00-0000-0000-0000-00000000ABCD","stats":{}}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6f null spectator', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb, array[null]::uuid[])->>'status', 'invalid');
  perform pg_temp.assert_eq('6f malformed: nothing written', pg_temp.hand('GUF', 15, 1), '[{"id":"z"}]'::jsonb);
  perform pg_temp.assert_eq('6f malformed: the version did not advance', (pg_temp.sess('GUF')).updated_at::text, current_setting('t.guf_version'));
  -- a hand write for a player who left is ignored, not rejected
  perform pg_temp.assert_eq('6f departed player ignored', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'cards', '[]'::jsonb)))->>'status', 'applied');
  perform pg_temp.assert_eq('6f departed player: the other game''s hand is untouched', pg_temp.hand('GUC', 11, 1), '[{"id":"a1"}]'::jsonb);
  -- a patch value that cannot be converted is `invalid`, not a raised error; valid uuids and empty patches stay accepted
  perform pg_temp.assert_eq('6f bad patch value', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{"winner_player_id":"not-a-uuid"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6f valid uuid patch value', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, jsonb_build_object('winner_player_id', pg_temp.pid(151)), '[]'::jsonb)->>'status', 'applied');
  -- a multidimensional spectator array is `invalid` (never an array-dimension error), a flat valid one is accepted
  perform pg_temp.assert_eq('6f 2-d spectators (distinct, seated: only the dimension check can reject)', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb, array[[pg_temp.pid(151)], [pg_temp.pid(152)]]::uuid[])->>'status', 'invalid');
  perform pg_temp.assert_eq('6f the same ids as a flat array are accepted', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb, array[pg_temp.pid(151), pg_temp.pid(152)])->>'status', 'applied');
  -- a finished round accepts no move
  update public.uno_sessions set phase = 'finished' where game_id = 'GUF';
  perform pg_temp.assert_eq('6f finished round', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6f unknown game', public.apply_uno_move('NOPE', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  begin perform public.apply_uno_move(null, v_v, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 6f: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_uno_move('GUF', null, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 6f: null version accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_uno_move('GUF', v_v, null, '[]'::jsonb); raise exception 'FAIL 6f: null patch accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_uno_move('GUF', v_v, '{}'::jsonb, null); raise exception 'FAIL 6f: null hands accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

-- 7. NULL arguments raise (the required ones).
do $$
declare
  v_v timestamptz := pg_temp.mk('GU9', 9);
begin
  begin perform public.finish_uno_session(null, v_v, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 9a: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_uno_session('GU9', null, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 9b: null version accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_uno_session('GU9', v_v, null, '[]'::jsonb); raise exception 'FAIL 9c: null patch accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_uno_session('GU9', v_v, '{}'::jsonb, null); raise exception 'FAIL 9d: null hands accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  perform pg_temp.assert_eq('9 nothing written', (pg_temp.sess('GU9')).phase, 'playing');
end $$;

-- 8. Privileges: anon / authenticated denied, service_role allowed.
select pg_temp.assert_eq('priv anon', has_function_privilege('anon', 'public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], uuid, jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv authenticated', has_function_privilege('authenticated', 'public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], uuid, jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv public', has_function_privilege('public', 'public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], uuid, jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv service_role', has_function_privilege('service_role', 'public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], uuid, jsonb)', 'execute'), true);

select pg_temp.assert_eq('priv move anon', has_function_privilege('anon', 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv move authenticated', has_function_privilege('authenticated', 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv move service_role', has_function_privilege('service_role', 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)', 'execute'), true);

-- 6h. complete_uno_departure: finishes a COMMITTED (marked) departure whose rows are still there, nothing else.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUH', 17, false);
  v_out jsonb;
begin
  -- unmarked: nothing is touched, in any phase. In a game that is not (or no longer) a PUBLISHED result the answer is
  -- `not_published` (the caller's view of a published result is stale), in a published one `none` (a retained seat)
  perform pg_temp.assert_eq('6h unmarked seat in a live game', public.complete_uno_departure('GUH', pg_temp.pid(172))->>'status', 'not_published');
  update public.games set status = 'finished' where id = 'GUH';
  perform pg_temp.assert_eq('6h unmarked seat stays', public.complete_uno_departure('GUH', pg_temp.pid(172))->>'status', 'none');
  update public.games set status = 'active' where id = 'GUH';
  perform pg_temp.assert_eq('6h unmarked rows untouched', (select count(*) from public.players where id = pg_temp.pid(172)), 1::bigint);
  perform pg_temp.assert_eq('6h unknown game', public.complete_uno_departure('NOPE', pg_temp.pid(171))->>'status', 'none');
  perform pg_temp.assert_eq('6h unknown game reason', public.complete_uno_departure('NOPE', pg_temp.pid(171))->>'reason', 'game_missing');
  -- a marker identifies its round while it is the PUBLISHED or the RUNNING one; in a reopened lobby (`waiting`: the marked session is kept
  -- until the next deal) the seat may already be a lobby seat and is never deleted here
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(172)::text) where game_id = 'GUH';
  update public.games set status = 'waiting' where id = 'GUH';
  perform pg_temp.assert_eq('6h marked in a reopened lobby', public.complete_uno_departure('GUH', pg_temp.pid(172))->>'status', 'not_published');
  perform pg_temp.assert_eq('6h reopened lobby: the seat is kept', (select count(*) from public.players where id = pg_temp.pid(172)), 1::bigint);
  -- a departure committed in the running round whose cleanup failed is completed by the repeat leave (the seat still belongs to the round)
  update public.games set status = 'active' where id = 'GUH';
  perform pg_temp.assert_eq('6h marked on a running round', public.complete_uno_departure('GUH', pg_temp.pid(172))->>'status', 'completed');
  perform pg_temp.assert_eq('6h running round: the seat is gone', (select count(*) from public.players where id = pg_temp.pid(172)), 0::bigint);
  perform pg_temp.assert_eq('6h running round: repeat is idempotent', public.complete_uno_departure('GUH', pg_temp.pid(172))->>'status', 'already_removed');
  update public.games set status = 'finished' where id = 'GUH';
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(171)::text), phase = 'finished' where game_id = 'GUH';
  v_out := public.complete_uno_departure('GUH', pg_temp.pid(171));
  perform pg_temp.assert_eq('6h completed', v_out->>'status', 'completed');
  perform pg_temp.assert_eq('6h seat removed', (select count(*) from public.players where id = pg_temp.pid(171)), 0::bigint);
  perform pg_temp.assert_eq('6h hand removed', (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(171)), 0::bigint);
  perform pg_temp.assert_eq('6h others untouched', (select count(*) from public.uno_player_hands where game_id = 'GUH'), 1::bigint);
  perform pg_temp.assert_eq('6h repeat is a no-op', public.complete_uno_departure('GUH', pg_temp.pid(171))->>'status', 'already_removed');
  -- a rematch re-dealt the SAME (previously marked) player: the replacement session carries no marker, so a stale cleanup
  -- deletes nothing of the new round, even though the new session is finished
  -- fixture: a seat inserted into a round that is already active (the join guard is for real joins)
  alter table public.players disable trigger players_seat_only_while_waiting;
  insert into public.players (id, game_id, name) values (pg_temp.pid(171), 'GUH', 'A');
  alter table public.players enable trigger players_seat_only_while_waiting;
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('GUH', pg_temp.pid(171), '[{"id":"new"}]', 0);
  update public.uno_sessions set left_player_ids = '[]'::jsonb, phase = 'finished' where game_id = 'GUH';
  update public.games set status = 'finished' where id = 'GUH';
  -- the PUBLISHED replacement round carries no marker for this player: nothing of its new seat or hand is touched
  perform pg_temp.assert_eq('6h replaced round', public.complete_uno_departure('GUH', pg_temp.pid(171))->>'status', 'none');
  perform pg_temp.assert_eq('6h replaced round: the new seat and hand remain', ((select count(*) from public.players where id = pg_temp.pid(171)),
    (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(171)))::text, '(1,1)');
  update public.games set status = 'finished' where id = 'GUH';
  -- a marked departure is not deleted while the finished round's bookkeeping is still owed
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(171)::text) where game_id = 'GUH';
  update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GUH';
  perform pg_temp.assert_eq('6h bookkeeping owed', public.complete_uno_departure('GUH', pg_temp.pid(171))->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6h bookkeeping owed: rows kept', ((select count(*) from public.players where id = pg_temp.pid(171)),
    (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(171)))::text, '(1,1)');
  update public.games set finish_bookkeeping = null where id = 'GUH';
  perform pg_temp.assert_eq('6h once settled the same marked seat is deleted', public.complete_uno_departure('GUH', pg_temp.pid(171))->>'status', 'completed');
  begin perform public.complete_uno_departure(null, pg_temp.pid(173)); raise exception 'FAIL 6h: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.complete_uno_departure('GUH', null); raise exception 'FAIL 6h: null player id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

-- 6h2. complete_uno_departure is bound to the finished round the request OBSERVED (its finish time): round A is observed as finished,
-- a rematch B starts and finishes before the call, so the seat in B is not decided from A's authorization.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUHI', 56, false);
  v_a timestamptz := '2026-03-01T10:00:00.123456Z';
  v_b timestamptz := '2026-03-01T11:00:00.654321Z';
begin
  update public.games set status = 'finished', finished_at = v_b where id = 'GUHI';
  update public.uno_sessions set phase = 'finished' where game_id = 'GUHI';
  -- an unmarked seat in the SAME finished round stays retained (`none`)
  perform pg_temp.assert_eq('6h2 same round, unmarked seat', public.complete_uno_departure('GUHI', pg_temp.pid(562), v_b)->>'status', 'none');
  -- ... in another finished round (the observed finish is A's) the request is refused as stale, not answered `none`
  perform pg_temp.assert_eq('6h2 another finished round', public.complete_uno_departure('GUHI', pg_temp.pid(562), v_a)->>'status', 'not_published');
  perform pg_temp.assert_eq('6h2 another finished round: reason', public.complete_uno_departure('GUHI', pg_temp.pid(562), v_a)->>'reason', 'round');
  -- a reopened lobby cleared the finish time: an observed finish no longer matches
  update public.games set status = 'waiting', finished_at = null where id = 'GUHI';
  perform pg_temp.assert_eq('6h2 reopened lobby', public.complete_uno_departure('GUHI', pg_temp.pid(562), v_b)->>'reason', 'round');
  -- a marked departure of the same round completes; one observed against another round deletes nothing
  update public.games set status = 'finished', finished_at = v_b where id = 'GUHI';
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(561)::text) where game_id = 'GUHI';
  perform pg_temp.assert_eq('6h2 marked, another round: refused', public.complete_uno_departure('GUHI', pg_temp.pid(561), v_a)->>'status', 'not_published');
  perform pg_temp.assert_eq('6h2 marked, another round: nothing deleted', ((select count(*) from public.players where id = pg_temp.pid(561)),
    (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(561)))::text, '(1,1)');
  perform pg_temp.assert_eq('6h2 marked, the observed round: completed', public.complete_uno_departure('GUHI', pg_temp.pid(561), v_b)->>'status', 'completed');
  -- a caller that observed no finish time binds nothing (the legacy call shape)
  perform pg_temp.assert_eq('6h2 no observed finish', public.complete_uno_departure('GUHI', pg_temp.pid(562))->>'status', 'none');
end $$;

-- 6j. leave_uno_seat: claim + patch + the leaver's rows in ONE step.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUJ', 21, false);
begin
  perform pg_temp.assert_eq('6j stale version', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v - interval '1 second', '{"status_message":"x"}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6j stale: nothing deleted', (select count(*) from public.players where game_id = 'GUJ'), 3::bigint);
  perform pg_temp.assert_eq('6j phase finished', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v, '{"phase":"finished"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6j protected column', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v, '{"updated_at":"2020-01-01"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6j unknown column', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v, '{"nope":1}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6j unconvertible value', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v, '{"winner_player_id":"not-a-uuid"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6j 2-d turn_order', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v, jsonb_build_object('turn_order', jsonb_build_array(jsonb_build_array(pg_temp.pid(212), pg_temp.pid(213)))))->>'status', 'invalid');
  perform pg_temp.assert_eq('6j empty patch keeps the leaver in turn_order', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v, '{}'::jsonb)->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6j a patch that keeps the leaver', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v, jsonb_build_object('status_message', 'x'))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6j rejected: nothing changed', ((select count(*) from public.players where game_id = 'GUJ'), (pg_temp.sess('GUJ')).updated_at = v_v)::text, '(3,t)');
  perform pg_temp.assert_eq('6j left', public.leave_uno_seat('GUJ', pg_temp.pid(211), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(212), pg_temp.pid(213)), 'status_message', 'A left'))->>'status', 'left');
  perform pg_temp.assert_eq('6j patch applied, rows gone, version advanced', ((pg_temp.sess('GUJ')).status_message,
    (pg_temp.sess('GUJ')).turn_order = array[pg_temp.pid(212), pg_temp.pid(213)], (select count(*) from public.players where id = pg_temp.pid(211)),
    (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(211)), (pg_temp.sess('GUJ')).updated_at > v_v)::text, '("A left",t,0,0,t)');
  perform pg_temp.assert_eq('6j other seats intact', (select count(*) from public.uno_player_hands where game_id = 'GUJ'), 2::bigint);
  -- a marker is not a departure in an ORDINARY game: the seat would stay in the rotation without its rows
  perform pg_temp.assert_eq('6j marker in an ordinary game', public.leave_uno_seat('GUJ', pg_temp.pid(212), (pg_temp.sess('GUJ')).updated_at,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(212)::text)))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6j marker rejected: rows intact', (select count(*) from public.players where id = pg_temp.pid(212)), 1::bigint);
  update public.games set uno_team_mode = true where id = 'GUJ';
  -- Team-Up: the leaver stays in turn_order (seat parity) but is MARKED in the same patch: accepted
  -- Team-Up: a live seat may not simply LEAVE the rotation (the remaining seats' parity would shift), marked or not
  perform pg_temp.assert_eq('6j team-up: unmarked removal from the rotation', public.leave_uno_seat('GUJ', pg_temp.pid(212), (pg_temp.sess('GUJ')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(213))))->>'reason', 'seat_not_removed');
  -- ...and the rotation must be exactly the locked one: a reordered rotation flips the teams even when the leaver is marked
  perform pg_temp.assert_eq('6j team-up: reordered rotation', public.leave_uno_seat('GUJ', pg_temp.pid(212), (pg_temp.sess('GUJ')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(213), pg_temp.pid(212)), 'left_player_ids', jsonb_build_array(pg_temp.pid(212)::text)))->>'reason', 'seat_not_removed');
  -- a PLAYING round must not keep the turn on the departing seat (index 0 is 212): nobody could act once its rows are gone
  perform pg_temp.assert_eq('6j team-up: turn left on the departing seat', public.leave_uno_seat('GUJ', pg_temp.pid(212), (pg_temp.sess('GUJ')).updated_at,
    jsonb_build_object('current_turn_index', 0, 'left_player_ids', jsonb_build_array(pg_temp.pid(212)::text)))->>'reason', 'turn_on_departed');
  perform pg_temp.assert_eq('6j team-up departure (marked)', public.leave_uno_seat('GUJ', pg_temp.pid(212), (pg_temp.sess('GUJ')).updated_at,
    jsonb_build_object('current_turn_index', 1, 'left_player_ids', jsonb_build_array(pg_temp.pid(212)::text)))->>'status', 'left');
  perform pg_temp.assert_eq('6j team-up: seat kept, rows gone', (array_length((pg_temp.sess('GUJ')).turn_order, 1),
    (select count(*) from public.players where id = pg_temp.pid(212)))::text, '(2,0)');
  -- a later Team-Up leave must KEEP the earlier departure's marker: a patch that drops it is refused, one carrying both is accepted
  perform pg_temp.assert_eq('6j team-up: turn on an already departed seat', public.leave_uno_seat('GUJ', pg_temp.pid(213), (pg_temp.sess('GUJ')).updated_at,
    jsonb_build_object('current_turn_index', 0, 'left_player_ids', jsonb_build_array(pg_temp.pid(212)::text, pg_temp.pid(213)::text)))->>'reason', 'turn_on_departed');
  perform pg_temp.assert_eq('6j team-up: the earlier marker may not be dropped', public.leave_uno_seat('GUJ', pg_temp.pid(213), (pg_temp.sess('GUJ')).updated_at,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(213)::text)))->>'reason', 'seat_not_removed');
  -- the team_leave_decision phase (the teammate decides) is not a playing turn: it is unaffected
  perform pg_temp.assert_eq('6j team-up: both markers', public.leave_uno_seat('GUJ', pg_temp.pid(213), (pg_temp.sess('GUJ')).updated_at,
    jsonb_build_object('phase', 'team_leave_decision', 'left_player_ids', jsonb_build_array(pg_temp.pid(212)::text, pg_temp.pid(213)::text)))->>'status', 'left');
  perform pg_temp.assert_eq('6j other game intact', (select count(*) from public.players where id = pg_temp.pid(111)), 1::bigint);
  begin perform public.leave_uno_seat(null, pg_temp.pid(212), v_v, '{}'::jsonb); raise exception 'FAIL 6j: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

-- 6k. remove_uno_lobby_seat: live / retained / removed, decided under the games lock.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUK', 22, false);
begin
  perform pg_temp.assert_eq('6k live round lists the player', public.remove_uno_lobby_seat('GUK', pg_temp.pid(221))->>'status', 'live');
  perform pg_temp.assert_eq('6k live: nothing deleted', (select count(*) from public.players where game_id = 'GUK'), 3::bigint);
  -- a player who already went out keeps the placement locked in finish_order while the round runs (published game only)
  update public.uno_sessions set finish_order = array[pg_temp.pid(221)] where game_id = 'GUK';
  perform pg_temp.assert_eq('6k finisher of a running round is retained', public.remove_uno_lobby_seat('GUK', pg_temp.pid(221))->>'status', 'retained');
  update public.games set status = 'waiting' where id = 'GUK';
  update public.uno_sessions set finish_order = array[pg_temp.pid(223)] where game_id = 'GUK';
  perform pg_temp.assert_eq('6k finisher placement is not retained in a waiting game', public.remove_uno_lobby_seat('GUK', pg_temp.pid(223))->>'status', 'removed');
  update public.games set status = 'active' where id = 'GUK';
  update public.uno_sessions set finish_order = '{}' where game_id = 'GUK';
  update public.uno_sessions set phase = 'finished' where game_id = 'GUK';
  -- the result is PUBLISHED only when the game row says so as well: an `active` game with a finished session is not a
  -- reopened lobby either, and a regression that retains for active games only would delete result seats
  update public.games set status = 'finished' where id = 'GUK';
  perform pg_temp.assert_eq('6k published result keeps the seat', public.remove_uno_lobby_seat('GUK', pg_temp.pid(221))->>'status', 'retained');
  perform pg_temp.assert_eq('6k retained: rows intact', ((select count(*) from public.players where game_id = 'GUK'), (select count(*) from public.uno_player_hands where game_id = 'GUK'))::text, '(2,2)');
  -- a marked departure is not a result seat
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(221)::text) where game_id = 'GUK';
  perform pg_temp.assert_eq('6k marked departure is removed', public.remove_uno_lobby_seat('GUK', pg_temp.pid(221))->>'status', 'removed');
  perform pg_temp.assert_eq('6k marked: rows gone', (select count(*) from public.players where id = pg_temp.pid(221)), 0::bigint);
  -- a viewer in NEITHER turn_order nor finish_order of a PUBLISHED game (its leave read `active` and the finish won the race) is
  -- retained exactly like a fresh leave would be: the locked finished status decides, not roster membership
  insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(225), 'GUK', 'V', true);
  perform pg_temp.assert_eq('6k unlisted viewer of a published game is retained', public.remove_uno_lobby_seat('GUK', pg_temp.pid(225))->>'status', 'retained');
  perform pg_temp.assert_eq('6k unlisted viewer: row intact', (select count(*) from public.players where id = pg_temp.pid(225)), 1::bigint);
  -- ... while the same viewer of a running (active) game is removed as before
  update public.games set status = 'active' where id = 'GUK';
  update public.uno_sessions set phase = 'playing' where game_id = 'GUK';
  perform pg_temp.assert_eq('6k unlisted viewer of an active game is removed', public.remove_uno_lobby_seat('GUK', pg_temp.pid(225))->>'status', 'removed');
  update public.uno_sessions set phase = 'finished' where game_id = 'GUK';
  update public.games set status = 'finished' where id = 'GUK';
  -- a reopened lobby (game waiting): the seat leaves the stale turn order too
  -- (also an ORPHAN playing session under a waiting game: its listed seat is a lobby seat, never `live`)
  update public.uno_sessions set phase = 'playing', turn_order = array[pg_temp.pid(222), pg_temp.pid(223)], finish_order = '{}' where game_id = 'GUK';
  update public.games set status = 'waiting' where id = 'GUK';
  perform pg_temp.assert_eq('6k orphan playing session under a waiting game', public.remove_uno_lobby_seat('GUK', pg_temp.pid(222))->>'status', 'removed');
  perform pg_temp.assert_eq('6k orphan: seat gone from the rotation', (pg_temp.sess('GUK')).turn_order = array[pg_temp.pid(223)], true);
  -- a fresh seat in the reopened lobby (finished session still listing it): it exists before, and is gone after
  -- the game is `waiting` here, so the seat is inserted normally (the join guard allows it)
  insert into public.players (id, game_id, name) values (pg_temp.pid(224), 'GUK', 'D');
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('GUK', pg_temp.pid(224), '[{"id":"d1"}]', 3);
  update public.uno_sessions set phase = 'finished', turn_order = array[pg_temp.pid(223), pg_temp.pid(224)] where game_id = 'GUK';
  update public.games set status = 'waiting' where id = 'GUK';
  perform pg_temp.assert_eq('6k reopened lobby: the seat exists before', ((select count(*) from public.players where id = pg_temp.pid(224)),
    (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(224)), pg_temp.pid(224) = any ((pg_temp.sess('GUK')).turn_order))::text, '(1,1,t)');
  perform pg_temp.assert_eq('6k reopened lobby', public.remove_uno_lobby_seat('GUK', pg_temp.pid(224))->>'status', 'removed');
  perform pg_temp.assert_eq('6k reopened lobby: both rows and the rotation entry gone', ((select count(*) from public.players where id = pg_temp.pid(224)),
    (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(224)), pg_temp.pid(224) = any ((pg_temp.sess('GUK')).turn_order),
    (pg_temp.sess('GUK')).turn_order = array[pg_temp.pid(223)])::text, '(0,0,f,t)');
  perform pg_temp.assert_eq('6k unknown game', public.remove_uno_lobby_seat('NOPE', pg_temp.pid(222))->>'status', 'invalid');
  begin perform public.remove_uno_lobby_seat(null, pg_temp.pid(222)); raise exception 'FAIL 6k: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

-- 6m. start_uno_game: the deal AND the activation are ONE transaction under the games lock.
do $$
declare
  v_row jsonb;
  v_hands jsonb;
  v_out jsonb;
begin
  insert into public.games (id, title, host_token, game_type, status, replay_pending, timer_seconds) values ('GUS', 'start test', 'tok-GUS', 'uno', 'waiting', true, 0);
  insert into public.players (id, game_id, name) values (pg_temp.pid(311), 'GUS', 'A'), (pg_temp.pid(312), 'GUS', 'B');
  insert into public.games (id, title, host_token, game_type, status) values ('GUT', 'other', 'tok-GUT', 'uno', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(321), 'GUT', 'X');
  v_row := jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(311), pg_temp.pid(312)), 'current_turn_index', 0, 'direction', 1,
    'phase', 'playing', 'draw_pile', '[{"id":"d1"}]'::jsonb, 'status_message', 'dealt', 'finish_order', '[]'::jsonb);
  v_hands := jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(311), 'cards', '[{"id":"a1"}]'::jsonb, 'player_order', 0),
    jsonb_build_object('player_id', pg_temp.pid(312), 'cards', '[{"id":"b1"}]'::jsonb, 'player_order', 1));
  -- malformed starts change nothing (the game stays waiting, no session, no hands)
  perform pg_temp.assert_eq('6m hand without a turn_order seat', public.start_uno_game('GUS', v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(311))), v_hands)->>'reason', 'turn_order_mismatch');
  perform pg_temp.assert_eq('6m turn_order seat without a hand', public.start_uno_game('GUS', v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(311), pg_temp.pid(312), pg_temp.pid(311))), v_hands)->>'reason', 'turn_order_mismatch');
  perform pg_temp.assert_eq('6m a player who is not seated in this game is a roster conflict', public.start_uno_game('GUS', v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(321))),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(321), 'cards', '[]'::jsonb, 'player_order', 0)))->>'reason', 'roster_changed');
  perform pg_temp.assert_eq('6m malformed hand data stays hand_row', public.start_uno_game('GUS', v_row, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(311), 'cards', 'x', 'player_order', 0), v_hands->1))->>'reason', 'hand_row');
  perform pg_temp.assert_eq('6m duplicate hands', public.start_uno_game('GUS', v_row, v_hands || v_hands)->>'reason', 'hand_row_duplicate');
  perform pg_temp.assert_eq('6m hand rows that are not an array', public.start_uno_game('GUS', v_row, '{}'::jsonb)->>'reason', 'payload_shape');
  perform pg_temp.assert_eq('6m phase must be playing', public.start_uno_game('GUS', v_row || '{"phase":"finished"}'::jsonb, v_hands)->>'status', 'invalid');
  perform pg_temp.assert_eq('6m protected column', public.start_uno_game('GUS', v_row || '{"game_id":"X"}'::jsonb, v_hands)->>'status', 'invalid');
  perform pg_temp.assert_eq('6m unknown column', public.start_uno_game('GUS', v_row || '{"nope":1}'::jsonb, v_hands)->>'status', 'invalid');
  perform pg_temp.assert_eq('6m unconvertible value', public.start_uno_game('GUS', v_row || '{"winner_player_id":"not-a-uuid"}'::jsonb, v_hands)->>'status', 'invalid');
  perform pg_temp.assert_eq('6m hand with a non-array cards', public.start_uno_game('GUS', v_row,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(311), 'cards', '{}'::jsonb, 'player_order', 0), v_hands->1))->>'reason', 'hand_row');
  perform pg_temp.assert_eq('6m failed starts changed nothing', ((select status from public.games where id = 'GUS'),
    (select count(*) from public.uno_sessions where game_id = 'GUS'), (select count(*) from public.uno_player_hands where game_id = 'GUS'))::text, '(waiting,0,0)');
  -- the deck / seating were built from settings that CHANGED after they were read: refused, nothing written
  perform pg_temp.assert_eq('6m stale mode', public.start_uno_game('GUS', v_row, v_hands, 'no_mercy', false)->>'status', 'settings_changed');
  perform pg_temp.assert_eq('6m stale team mode', public.start_uno_game('GUS', v_row, v_hands, 'classic', true)->>'status', 'settings_changed');
  update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GUS';
  perform pg_temp.assert_eq('6m the previous round''s bookkeeping is still owed', public.start_uno_game('GUS', v_row, v_hands, 'classic', false)->>'status', 'bookkeeping_pending');
  update public.games set finish_bookkeeping = null where id = 'GUS';
  -- a player whose join committed after the roster was built is left out of the deal: refused, nothing written
  insert into public.players (id, game_id, name) values (pg_temp.pid(313), 'GUS', 'Late');
  perform pg_temp.assert_eq('6m a seated player missing from the deal', public.start_uno_game('GUS', v_row, v_hands)->>'reason', 'roster_changed');
  perform pg_temp.assert_eq('6m roster refusal changed nothing', ((select status from public.games where id = 'GUS'),
    (select count(*) from public.uno_sessions where game_id = 'GUS'))::text, '(waiting,0)');
  -- a spectator needs no hand, and may NOT be dealt one (the start route deals to non-spectators only)
  update public.players set spectator = true where id = pg_temp.pid(313);
  perform pg_temp.assert_eq('6m a hand for a spectator', public.start_uno_game('GUS',
    v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(311), pg_temp.pid(312), pg_temp.pid(313))),
    v_hands || jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(313), 'cards', '[]'::jsonb, 'player_order', 2)))->>'reason', 'roster_changed');
  -- a valid start deals and activates together
  v_out := public.start_uno_game('GUS', v_row, v_hands, 'classic', false);
  perform pg_temp.assert_eq('6m started', v_out->>'status', 'started');
  perform pg_temp.assert_eq('6m untimed room: no deadline', ((pg_temp.sess('GUS')).turn_deadline_at is null), true);
  perform pg_temp.assert_eq('6m activated with the deal', (select (status, session_started_at is not null, current_round_number, rounds_count, replay_pending)::text
    from public.games where id = 'GUS'), '(active,t,1,1,f)');
  perform pg_temp.assert_eq('6m session and hands', ((pg_temp.sess('GUS')).status_message, array_length((pg_temp.sess('GUS')).turn_order, 1),
    (select count(*) from public.uno_player_hands where game_id = 'GUS'), (pg_temp.hand('GUS', 31, 1))::text)::text, '(dealt,2,2,"[{""id"": ""a1""}]")');
  perform pg_temp.assert_eq('6m other game untouched', ((select status from public.games where id = 'GUT'), (select count(*) from public.uno_sessions where game_id = 'GUT'))::text, '(waiting,0)');
  -- a second start finds the game no longer waiting: refused, nothing is re-dealt
  perform pg_temp.assert_eq('6m second start refused', public.start_uno_game('GUS', v_row || '{"status_message":"again"}'::jsonb, v_hands)->>'status', 'not_waiting');
  perform pg_temp.assert_eq('6m second start: nothing re-dealt', (pg_temp.sess('GUS')).status_message, 'dealt');
  -- a rematch (Play Again: game back to waiting, finished session and hands still there) replaces the previous deal
  update public.uno_sessions set phase = 'finished' where game_id = 'GUS';
  update public.uno_player_hands set cards = '[{"id":"old"}]' where game_id = 'GUS';
  update public.games set status = 'waiting' where id = 'GUS';
  perform pg_temp.assert_eq('6m rematch', public.start_uno_game('GUS', v_row || '{"status_message":"round 2"}'::jsonb, v_hands)->>'status', 'started');
  perform pg_temp.assert_eq('6m rematch replaced the deal', ((pg_temp.sess('GUS')).phase, (pg_temp.sess('GUS')).status_message,
    (select count(*) from public.uno_player_hands where game_id = 'GUS'), (select status from public.games where id = 'GUS'))::text, '(playing,"round 2",2,active)');
  perform pg_temp.assert_eq('6m rematch hands are new', (pg_temp.hand('GUS', 31, 1))::text, '[{"id": "a1"}]');
  -- a `waiting` game never has a live round: an orphan session under it is replaced, not resumed
  update public.games set status = 'waiting' where id = 'GUS';
  perform pg_temp.assert_eq('6m orphan replaced', public.start_uno_game('GUS', v_row || '{"status_message":"orphan"}'::jsonb, v_hands)->>'status', 'started');
  perform pg_temp.assert_eq('6m orphan replaced: one session', ((pg_temp.sess('GUS')).status_message, (select count(*) from public.uno_sessions where game_id = 'GUS'))::text, '(orphan,1)');
  perform pg_temp.assert_eq('6m unknown game', public.start_uno_game('NOPE', v_row, v_hands)->>'status', 'invalid');
  begin perform public.start_uno_game(null, v_row, v_hands); raise exception 'FAIL 6m: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.start_uno_game('GUS', null, v_hands); raise exception 'FAIL 6m: null session accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.start_uno_game('GUS', v_row, null); raise exception 'FAIL 6m: null hands accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

-- 6n2. A JSON null aimed at a NOT NULL column is `invalid` (never a raised error) in every function that writes a patch.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUN', 34, false);
begin
  perform pg_temp.assert_eq('6n2 finish', public.finish_uno_session('GUN', v_v, '{"current_turn_index":null}'::jsonb, '[]'::jsonb)->>'reason', 'null_required_column');
  perform pg_temp.assert_eq('6n2 move', public.apply_uno_move('GUN', v_v, '{"current_turn_index":null}'::jsonb, '[]'::jsonb)->>'reason', 'null_required_column');
  perform pg_temp.assert_eq('6n2 leave', public.leave_uno_seat('GUN', pg_temp.pid(341), v_v, '{"current_turn_index":null}'::jsonb)->>'reason', 'null_required_column');
  update public.games set status = 'waiting' where id = 'GUN';
  perform pg_temp.assert_eq('6n2 start', public.start_uno_game('GUN', '{"phase":"playing","turn_order":[],"current_turn_index":null}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(341))))->>'reason', 'null_required_column');
  perform pg_temp.assert_eq('6n2 nothing written', ((pg_temp.sess('GUN')).phase, (pg_temp.sess('GUN')).updated_at = v_v)::text, '(playing,t)');
end $$;

-- 6m2. The first turn's deadline is set by the START from the same timestamp as session_started_at (a start that waited
--      for the games lock must not activate a round whose first turn is already overdue); untimed rooms keep none.
do $$
declare
  v_before timestamptz;
begin
  insert into public.games (id, title, host_token, game_type, status, timer_seconds) values ('GUV', 'timed start', 'tok-GUV', 'uno', 'waiting', 30);
  insert into public.players (id, game_id, name) values (pg_temp.pid(351), 'GUV', 'A'), (pg_temp.pid(352), 'GUV', 'B');
  v_before := clock_timestamp();
  perform pg_temp.assert_eq('6m2 started', public.start_uno_game('GUV',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(351), pg_temp.pid(352)), 'phase', 'playing', 'turn_deadline_at', '2000-01-01T00:00:00Z'),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(351), 'cards', '[]'::jsonb, 'player_order', 0),
                      jsonb_build_object('player_id', pg_temp.pid(352), 'cards', '[]'::jsonb, 'player_order', 1)))->>'status', 'started');
  -- now() is fixed at BEGIN in this script: only a start that takes clock_timestamp() at activation is this recent
  perform pg_temp.assert_eq('6m2 the start timestamp is fresh', (pg_temp.g('GUV')).session_started_at >= v_before, true);
  perform pg_temp.assert_eq('6m2 deadline = start + timer', (pg_temp.sess('GUV')).turn_deadline_at - (pg_temp.g('GUV')).session_started_at, interval '30 seconds');
end $$;

-- 6m3. A SEAT cannot be created in an uno round that is not waiting (an insert that read the game while it was still waiting):
--      the insert re-reads the status under the games row lock the start holds and is refused; a spectator is never refused.
--      Other games and waiting rooms are untouched.
do $$
begin
  begin
    insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(361), 'GUV', 'Late', false);
    raise exception 'FAIL 6m3: a seat was created in an active uno round';
  exception when sqlstate 'UF409' then null; end;
  perform pg_temp.assert_eq('6m3 refused: no row', (select count(*) from public.players where id = pg_temp.pid(361)), 0::bigint);
  insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(361), 'GUV', 'Watcher', true);
  perform pg_temp.assert_eq('6m3 a spectator may join an active round', (select spectator from public.players where id = pg_temp.pid(361)), true);
  update public.games set status = 'finished' where id = 'GUV';
  begin
    insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(362), 'GUV', 'TooLate', false);
    raise exception 'FAIL 6m3: a seat was created in a finished uno round';
  exception when sqlstate 'UF409' then null; end;
  update public.games set status = 'active' where id = 'GUV';
  insert into public.games (id, title, host_token, game_type, status) values ('GUX', 'lobby', 'tok-GUX', 'uno', 'waiting');
  insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(371), 'GUX', 'Early', false);
  perform pg_temp.assert_eq('6m3 waiting lobby: a seat', (select spectator from public.players where id = pg_temp.pid(371)), false);
  insert into public.games (id, title, host_token, game_type, status) values ('GUY', 'other', 'tok-GUY', 'trivia', 'active');
  insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(381), 'GUY', 'Other', false);
  perform pg_temp.assert_eq('6m3 other game types are untouched', (select spectator from public.players where id = pg_temp.pid(381)), false);
end $$;

-- 6n0. A reopened lobby's seat is NOT removed while the finished round's bookkeeping is still owed (it reads the hand rows).
do $$
declare
  v_v timestamptz := pg_temp.mk('GUR', 47, false);
begin
  update public.uno_sessions set phase = 'finished' where game_id = 'GUR';
  update public.games set status = 'waiting', finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GUR';
  perform pg_temp.assert_eq('6n0 owed bookkeeping', public.remove_uno_lobby_seat('GUR', pg_temp.pid(471))->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6n0 nothing removed', ((select count(*) from public.players where game_id = 'GUR'), (select count(*) from public.uno_player_hands where game_id = 'GUR'))::text, '(3,3)');
  update public.games set finish_bookkeeping = null where id = 'GUR';
  perform pg_temp.assert_eq('6n0 once settled the removal proceeds', public.remove_uno_lobby_seat('GUR', pg_temp.pid(471))->>'status', 'removed');
end $$;

-- 6n3. A game ended otherwise (Admin End) while a leave was pending keeps the seat: the finishing leave and the live leave both
--      answer without deleting; Team-Up is effective only outside No Mercy.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUQ', 41, false);
  v_out jsonb;
begin
  update public.games set status = 'finished' where id = 'GUQ';
  v_out := public.finish_uno_session('GUQ', v_v, '{"status_message":"x"}'::jsonb, '[]'::jsonb, null, null, pg_temp.pid(411));
  perform pg_temp.assert_eq('6n3 finishing leave after Admin End', (v_out->>'status', (select count(*) from public.players where id = pg_temp.pid(411)))::text, '(retained,1)');
  perform pg_temp.assert_eq('6n3 live leave after Admin End', public.leave_uno_seat('GUQ', pg_temp.pid(411), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(412), pg_temp.pid(413))))->>'status', 'retained');
  perform pg_temp.assert_eq('6n3 nothing deleted', ((select count(*) from public.players where game_id = 'GUQ'), (select count(*) from public.uno_player_hands where game_id = 'GUQ'))::text, '(3,3)');
  -- No Mercy room that stores uno_team_mode = true: an ordinary removal (not a marker) is the valid leave
  update public.games set status = 'active', uno_mode = 'no_mercy', uno_team_mode = true where id = 'GUQ';
  perform pg_temp.assert_eq('6n3 no mercy: the seat leaves the rotation', public.leave_uno_seat('GUQ', pg_temp.pid(411), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(412), pg_temp.pid(413))))->>'status', 'left');
end $$;

-- 6n4. A spectator-to-seat UPDATE is refused while the round is active; a finished game (Play Again) and a waiting lobby allow it.
do $$
begin
  perform pg_temp.mk('GUP', 42, false);
  update public.players set spectator = true where id = pg_temp.pid(423);
  begin
    update public.players set spectator = false where id = pg_temp.pid(423);
    raise exception 'FAIL 6n4: a spectator became a seat in an active uno round';
  exception when sqlstate 'UF409' then null; end;
  update public.games set status = 'finished' where id = 'GUP';
  update public.players set spectator = false where id = pg_temp.pid(423);
  perform pg_temp.assert_eq('6n4 a finished game is not refused', (select spectator from public.players where id = pg_temp.pid(423)), false);
end $$;

-- 6n5. Atomic seat operations: reset_lobby_spectators / set_player_spectator take the games lock first, re-check the status
--      under it and write nothing when a round is active; elsewhere they behave like the plain updates they replace.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUN5', 51, false);
begin
  -- an ACTIVE uno round: conflict, and NO player is touched (the first update of the old helper used to succeed alone)
  perform pg_temp.assert_eq('6n5 reset on an active round', public.reset_lobby_spectators('GUN5', array[pg_temp.pid(511)])->>'status', 'conflict');
  perform pg_temp.assert_eq('6n5 conflict wrote nothing', (select count(*) from public.players where game_id = 'GUN5' and spectator = true), 0::bigint);
  perform pg_temp.assert_eq('6n5 set seat on an active round', public.set_player_spectator('GUN5', pg_temp.pid(512), false)->>'status', 'conflict');
  -- becoming a spectator is always allowed
  perform pg_temp.assert_eq('6n5 sit out', public.set_player_spectator('GUN5', pg_temp.pid(512), true)->>'status', 'updated');
  -- a finished game (Play Again): everyone sits out, the host (and bots) stay / the named seats come back
  update public.games set status = 'finished' where id = 'GUN5';
  update public.players set is_bot = true where id = pg_temp.pid(513);
  perform pg_temp.assert_eq('6n5 reset on a finished game', public.reset_lobby_spectators('GUN5', array[pg_temp.pid(511)])->>'status', 'reset');
  perform pg_temp.assert_eq('6n5 only the named seat is back, bots untouched', (select string_agg(spectator::text, ',' order by id) from public.players where game_id = 'GUN5'), 'false,true,false');
  -- a waiting lobby: promotion works and returns the row
  update public.games set status = 'waiting' where id = 'GUN5';
  perform pg_temp.assert_eq('6n5 promote in a waiting lobby', (public.set_player_spectator('GUN5', pg_temp.pid(512), false))->'player'->>'spectator', 'false');
  perform pg_temp.assert_eq('6n5 unknown player', public.set_player_spectator('GUN5', pg_temp.pid(599), false)->>'status', 'not_found');
end $$;

-- 6n1. A live-leave patch is never applied to the orphan session of a `waiting` game: the caller removes the lobby seat.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUZ', 39, false);
begin
  update public.games set status = 'waiting' where id = 'GUZ';
  perform pg_temp.assert_eq('6n1 waiting game', public.leave_uno_seat('GUZ', pg_temp.pid(391), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(392), pg_temp.pid(393))))->>'status', 'waiting');
  perform pg_temp.assert_eq('6n1 nothing written', ((pg_temp.sess('GUZ')).updated_at = v_v, (select count(*) from public.players where game_id = 'GUZ'))::text, '(t,3)');
end $$;

-- 6n. A `waiting` game has no live round: a finish (a leave of a two-seat room whose start never flipped) cannot publish a
--     winner for it, and nothing is written. A finished session of a reopened lobby is still `already_finished`.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUW', 33, false);
  v_out jsonb;
begin
  update public.games set status = 'waiting' where id = 'GUW';
  v_out := public.finish_uno_session('GUW', v_v, '{"status_message":"w"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6n waiting game refused', (v_out->>'status', v_out->>'reason')::text, '(invalid,game_waiting)');
  perform pg_temp.assert_eq('6n nothing written', ((pg_temp.sess('GUW')).phase, (pg_temp.g('GUW')).status)::text, '(playing,waiting)');
  update public.games set status = 'active' where id = 'GUW';
  perform pg_temp.assert_eq('6n the same finish on an active game works', public.finish_uno_session('GUW', v_v, '{"status_message":"w"}'::jsonb, '[]'::jsonb)->>'status', 'finished');
  update public.games set status = 'waiting' where id = 'GUW';
  perform pg_temp.assert_eq('6n reopened lobby: already_finished', public.finish_uno_session('GUW', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'already_finished');
end $$;

-- 6o. A move is applied only to an ACTIVE game: Admin End (finished game, session still `playing`) and a waiting orphan both
--     refuse it and write nothing. The same move on an active game applies.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXO1', 61, false);
  v_before timestamptz;
begin
  update public.games set status = 'finished' where id = 'GXO1';
  perform pg_temp.assert_eq('6o admin-ended game', public.apply_uno_move('GXO1', v_v, '{"status_message":"late"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(611), 'cards', '[]'::jsonb)))->>'status', 'lost');
  perform pg_temp.assert_eq('6o nothing written', ((pg_temp.sess('GXO1')).updated_at = v_v, (pg_temp.sess('GXO1')).status_message, pg_temp.hand('GXO1', 61, 1))::text,
    '(t,playing,"[{""id"": ""a1""}]")');
  update public.games set status = 'waiting' where id = 'GXO1';
  perform pg_temp.assert_eq('6o waiting orphan', public.apply_uno_move('GXO1', v_v, '{"status_message":"late"}'::jsonb, '[]'::jsonb)->>'reason', 'game_waiting');
  perform pg_temp.assert_eq('6o waiting: nothing written', (pg_temp.sess('GXO1')).updated_at = v_v, true);
  update public.games set status = 'active' where id = 'GXO1';
  perform pg_temp.assert_eq('6o active game applies', public.apply_uno_move('GXO1', v_v, '{"status_message":"ok"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
end $$;

-- 6p. start_uno_game: the first turn is validated against the dealt rotation BEFORE the previous deal is replaced.
do $$
declare
  v_row jsonb;
  v_hands jsonb;
begin
  insert into public.games (id, title, host_token, game_type, status) values ('GXI1', 'idx', 'tok-GXI1', 'uno', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(621), 'GXI1', 'A'), (pg_temp.pid(622), 'GXI1', 'B');
  v_row := jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(621), pg_temp.pid(622)), 'direction', 1,
    'phase', 'playing', 'draw_pile', '[]'::jsonb, 'status_message', 'dealt', 'finish_order', '[]'::jsonb);
  v_hands := jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(621), 'cards', '[{"id":"a1"}]'::jsonb, 'player_order', 0),
    jsonb_build_object('player_id', pg_temp.pid(622), 'cards', '[{"id":"b1"}]'::jsonb, 'player_order', 1));
  perform pg_temp.assert_eq('6p out of range', public.start_uno_game('GXI1', v_row || '{"current_turn_index":2}'::jsonb, v_hands)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6p negative', public.start_uno_game('GXI1', v_row || '{"current_turn_index":-1}'::jsonb, v_hands)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6p fractional', public.start_uno_game('GXI1', v_row || '{"current_turn_index":0.5}'::jsonb, v_hands)->>'status', 'invalid');
  perform pg_temp.assert_eq('6p string', public.start_uno_game('GXI1', v_row || '{"current_turn_index":"0"}'::jsonb, v_hands)->>'status', 'invalid');
  perform pg_temp.assert_eq('6p rejected starts changed nothing', ((select status from public.games where id = 'GXI1'),
    (select count(*) from public.uno_sessions where game_id = 'GXI1'), (select count(*) from public.uno_player_hands where game_id = 'GXI1'))::text, '(waiting,0,0)');
  perform pg_temp.assert_eq('6p omitted index starts at the first seat', public.start_uno_game('GXI1', v_row, v_hands)->>'status', 'started');
  perform pg_temp.assert_eq('6p first seat', (pg_temp.sess('GXI1')).current_turn_index, 0);
  -- a rematch with a bad index must NOT replace the previous deal
  update public.uno_sessions set phase = 'finished', status_message = 'old' where game_id = 'GXI1';
  update public.uno_player_hands set cards = jsonb_build_array(jsonb_build_object('id', 'old-' || player_order)) where game_id = 'GXI1';
  update public.games set status = 'waiting' where id = 'GXI1';
  perform pg_temp.assert_eq('6p rematch bad index', public.start_uno_game('GXI1', v_row || '{"current_turn_index":9}'::jsonb, v_hands)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6p previous hands kept', (select string_agg(cards::text, ',' order by player_order) from public.uno_player_hands where game_id = 'GXI1'),
    '[{"id": "old-0"}],[{"id": "old-1"}]');
  perform pg_temp.assert_eq('6p previous deal kept', ((pg_temp.sess('GXI1')).status_message, (select status from public.games where id = 'GXI1'))::text, '(old,waiting)');
  perform pg_temp.assert_eq('6p explicit valid index', public.start_uno_game('GXI1', v_row || '{"current_turn_index":1}'::jsonb, v_hands)->>'status', 'started');
  perform pg_temp.assert_eq('6p second seat starts', (pg_temp.sess('GXI1')).current_turn_index, 1);
end $$;

-- 6q. A finished round whose games flip never landed (game `active`, session `finished`) is NOT a running round: the seat
--     operations Play Again needs are allowed. A genuinely running round still conflicts.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXR1', 63, false);
begin
  perform pg_temp.assert_eq('6q running round', public.reset_lobby_spectators('GXR1', '{}')->>'status', 'conflict');
  perform pg_temp.assert_eq('6q running round: seat', public.set_player_spectator('GXR1', pg_temp.pid(632), false)->>'status', 'conflict');
  update public.uno_sessions set phase = 'finished' where game_id = 'GXR1';
  perform pg_temp.assert_eq('6q admitted finished session: reset', public.reset_lobby_spectators('GXR1', array[pg_temp.pid(631)])->>'status', 'reset');
  perform pg_temp.assert_eq('6q admitted finished session: seat', public.set_player_spectator('GXR1', pg_temp.pid(632), false)->>'status', 'updated');
end $$;

-- 6r. Round-bound cleanup, best-effort call stats, finish timestamp, round payload type, Team-Up marker ownership.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXR2', 68, false);
  v_out jsonb;
  v_t0 timestamptz;
  v_t1 timestamptz;
begin
  -- clear_uno_session deletes the round ONLY while the games row still holds the claimed round counter and status
  update public.games set sessions_played = 3, status = 'finished' where id = 'GXR2';
  perform pg_temp.assert_eq('6r overtaken: counter moved', public.clear_uno_session('GXR2', 2, 'finished')->>'status', 'changed');
  perform pg_temp.assert_eq('6r overtaken: status moved', public.clear_uno_session('GXR2', 3, 'active')->>'status', 'changed');
  perform pg_temp.assert_eq('6r overtaken: nothing deleted', ((select count(*) from public.uno_sessions where game_id = 'GXR2'),
    (select count(*) from public.uno_player_hands where game_id = 'GXR2'))::text, '(1,3)');
  perform pg_temp.assert_eq('6r unknown game', public.clear_uno_session('NOPE', 1, 'finished')->>'status', 'changed');
  -- the round's post-finish bookkeeping reads these rows: while its marker is owed the clearer deletes nothing even for the claimed round
  update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GXR2';
  perform pg_temp.assert_eq('6r owed bookkeeping: refused', public.clear_uno_session('GXR2', 3, 'finished')->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6r owed bookkeeping: nothing deleted', ((select count(*) from public.uno_sessions where game_id = 'GXR2'),
    (select count(*) from public.uno_player_hands where game_id = 'GXR2'))::text, '(1,3)');
  update public.games set finish_bookkeeping = null where id = 'GXR2';
  perform pg_temp.assert_eq('6r claimed round is cleared', public.clear_uno_session('GXR2', 3, 'finished')->>'status', 'cleared');
  perform pg_temp.assert_eq('6r cleared', ((select count(*) from public.uno_sessions where game_id = 'GXR2'),
    (select count(*) from public.uno_player_hands where game_id = 'GXR2'))::text, '(0,0)');
  perform pg_temp.assert_eq('6r priv', has_function_privilege('anon', 'public.clear_uno_session(text, integer, text)', 'execute'), false);

  -- play_again_clear_round: ONE transaction under the games lock, bound to the claim (counter, status AND marker). A request that was
  -- overtaken - another claim took the lease over, a start opened the next round - deletes NOTHING of the newer round.
  v_v := pg_temp.mk('GXP1', 82, false);
  update public.games set sessions_played = 2, status = 'finished', play_again_claimed_at = '2026-05-01T10:00:00.123456Z' where id = 'GXP1';
  insert into public.rounds (id, game_id, round_number) values ('00000000-0000-4000-8000-0000000000a1', 'GXP1', 1);
  insert into public.confessions (game_id, text) values ('GXP1', 'old');
  perform pg_temp.assert_eq('6r wipe: a moved counter is refused', public.play_again_clear_round('GXP1', 1, 'finished', '2026-05-01T10:00:00.123456Z')->>'status', 'changed');
  perform pg_temp.assert_eq('6r wipe: a moved status is refused', public.play_again_clear_round('GXP1', 2, 'active', '2026-05-01T10:00:00.123456Z')->>'status', 'changed');
  perform pg_temp.assert_eq('6r wipe: another claim marker is refused', public.play_again_clear_round('GXP1', 2, 'finished', '2026-05-01T10:05:00Z')->>'status', 'changed');
  update public.games set play_again_claimed_at = null where id = 'GXP1';
  perform pg_temp.assert_eq('6r wipe: a released marker is refused', public.play_again_clear_round('GXP1', 2, 'finished', '2026-05-01T10:00:00.123456Z')->>'status', 'changed');
  perform pg_temp.assert_eq('6r wipe: refused calls delete nothing', ((select count(*) from public.rounds where game_id = 'GXP1'), (select count(*) from public.confessions where game_id = 'GXP1'))::text, '(1,1)');
  update public.games set play_again_claimed_at = '2026-05-01T10:00:00.123456Z' where id = 'GXP1';
  update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GXP1';
  perform pg_temp.assert_eq('6r wipe: owed bookkeeping is refused', public.play_again_clear_round('GXP1', 2, 'finished', '2026-05-01T10:00:00.123456Z')->>'status', 'bookkeeping_pending');
  update public.games set finish_bookkeeping = null where id = 'GXP1';
  perform pg_temp.assert_eq('6r wipe: the claimed round is wiped', public.play_again_clear_round('GXP1', 2, 'finished', '2026-05-01T10:00:00.123456Z')->>'status', 'cleared');
  perform pg_temp.assert_eq('6r wipe: wiped', ((select count(*) from public.rounds where game_id = 'GXP1'), (select count(*) from public.confessions where game_id = 'GXP1'))::text, '(0,0)');
  perform pg_temp.assert_eq('6r wipe: unknown game', public.play_again_clear_round('NOPE', 1, 'finished', now())->>'status', 'changed');
  perform pg_temp.assert_eq('6r wipe priv', has_function_privilege('anon', 'public.play_again_clear_round(text, integer, text, timestamptz, jsonb)', 'execute'), false);

  -- a non-object round is `invalid`, never a raised error
  v_v := pg_temp.mk('GXR3', 69, false);
  perform pg_temp.assert_eq('6r round array', public.finish_uno_session('GXR3', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '[]'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6r round scalar', public.finish_uno_session('GXR3', v_v, '{}'::jsonb, '[]'::jsonb, null, null, null, '"x"'::jsonb)->>'reason', 'round');
  -- the result is stamped when it is PUBLISHED, not at the transaction start (this test runs in one transaction)
  perform pg_sleep(0.05);
  v_t0 := clock_timestamp();
  v_out := public.finish_uno_session('GXR3', v_v, '{}'::jsonb, '[]'::jsonb);
  v_t1 := clock_timestamp();
  -- bounded by the wall clock around THIS call: a stamp from the start of the DO statement (before the sleep) or of the transaction fails
  perform pg_temp.assert_eq('6r finished_at is the publication time',
    (pg_temp.g('GXR3')).finished_at between v_t0 and v_t1, true);
end $$;

-- 6s. A stats-only write can never undo the move it rides on (best-effort); a write with cards still fails loudly.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXS2', 70, false);
  v_cur timestamptz;
begin
  create function pg_temp.boom() returns trigger language plpgsql as $f$ begin raise exception 'stats write failed'; end $f$;
  create trigger boom before update of stats on public.uno_player_hands for each row execute function pg_temp.boom();
  -- a stats-only write that is NOT the standalone UNO call (a Wild colour choice credits uno_color_changes) is not best-effort either:
  -- its failure rolls the whole move back, so the caller can retry it without losing the credit
  begin
    perform public.apply_uno_move('GXS2', v_v, '{"uno_called":true}'::jsonb,
      jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(701), 'stats', '{"k":1}'::jsonb)));
    raise exception 'FAIL 6s: a failed stats write of an ordinary move was swallowed';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
    perform pg_temp.assert_eq('6s the stats error reaches the caller', sqlerrm, 'stats write failed');
  end;
  perform pg_temp.assert_eq('6s the move rolled back', ((pg_temp.sess('GXS2')).updated_at = v_v, (pg_temp.sess('GXS2')).uno_called)::text, '(t,f)');
  perform pg_temp.assert_eq('6s call still applied', public.apply_uno_move('GXS2', v_v, '{"uno_called":true}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(701), 'stats', '{"k":1}'::jsonb)), null, false, true)->>'status', 'applied');
  perform pg_temp.assert_eq('6s the call landed', (pg_temp.sess('GXS2')).uno_called, true);
  -- a write that CHANGES CARDS is not best-effort: the injected error reaches the caller and the whole move rolls back
  v_cur := (pg_temp.sess('GXS2')).updated_at;
  begin
    perform public.apply_uno_move('GXS2', v_cur, '{"status_message":"moved"}'::jsonb,
      jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(701), 'cards', '[]'::jsonb, 'stats', '{"k":2}'::jsonb)));
    raise exception 'FAIL 6s: a failed card write was swallowed';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
    perform pg_temp.assert_eq('6s the injected error reaches the caller', sqlerrm, 'stats write failed');
  end;
  perform pg_temp.assert_eq('6s version and hand unchanged', ((pg_temp.sess('GXS2')).updated_at = v_cur, (pg_temp.sess('GXS2')).status_message,
    pg_temp.hand('GXS2', 70, 1))::text, '(t,playing,"[{""id"": ""a1""}]")');
  drop trigger boom on public.uno_player_hands;
end $$;

-- 6t. Team-Up: the departing seat may add ONLY its own marker.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXT2', 71, false);
begin
  update public.games set uno_team_mode = true where id = 'GXT2';
  perform pg_temp.assert_eq('6t foreign marker added', public.leave_uno_seat('GXT2', pg_temp.pid(712), v_v,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(712)::text, pg_temp.pid(713)::text)))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6t null marker element', public.leave_uno_seat('GXT2', pg_temp.pid(712), v_v,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(712)::text, null)))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6t own marker', public.leave_uno_seat('GXT2', pg_temp.pid(712), v_v,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(712)::text)))->>'status', 'left');
end $$;

-- 6u. A finishing leave: an ordinary round compacts the rotation, a TEAM-UP round keeps the leaver's seat in it (team membership is
--     seat parity, and the published result's teams are read from that rotation) - the leaver stays marked, the rows go.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXU1', 72, false);
  v_w timestamptz := pg_temp.mk('GXU2', 73, false);
begin
  perform public.finish_uno_session('GXU1', v_v, '{"status_message":"C left"}'::jsonb, '[]'::jsonb, null, null, pg_temp.pid(723));
  perform pg_temp.assert_eq('6u leaver hand deleted too', (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(723)), 0::bigint);
  perform pg_temp.assert_eq('6u ordinary: rotation compacts', (pg_temp.sess('GXU1')).turn_order, array[pg_temp.pid(721), pg_temp.pid(722)]);
  update public.games set uno_team_mode = true where id = 'GXU2';
  perform public.finish_uno_session('GXU2', v_w, jsonb_build_object('status_message', 'C left', 'left_player_ids', jsonb_build_array(pg_temp.pid(733)::text)),
    '[]'::jsonb, null, null, pg_temp.pid(733));
  perform pg_temp.assert_eq('6u team-up: the seat stays in the rotation', (pg_temp.sess('GXU2')).turn_order,
    array[pg_temp.pid(731), pg_temp.pid(732), pg_temp.pid(733)]);
  perform pg_temp.assert_eq('6u team-up: still marked', (pg_temp.sess('GXU2')).left_player_ids, jsonb_build_array(pg_temp.pid(733)::text));
  perform pg_temp.assert_eq('6u team-up: hand deleted, seat carried by the owed marker', ((select count(*) from public.players where id = pg_temp.pid(733)),
    (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(733)),
    (pg_temp.g('GXU2')).finish_bookkeeping->>'leaver')::text, '(1,0,' || pg_temp.pid(733)::text || ')');
end $$;

-- 6v. Malformed elements are `invalid` (never a raised error) in the finish and the move (the start's own shape checks are 6sv);
--     an already-published game reports the stored publication time, not a new one.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXV1', 74, false);
  v_out jsonb;
begin
  perform pg_temp.assert_eq('6v finish: scalar element', public.finish_uno_session('GXV1', v_v, '{}'::jsonb, '[42]'::jsonb)->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6v finish: non-uuid player id', public.finish_uno_session('GXV1', v_v, '{}'::jsonb, '[{"player_id":"x"}]'::jsonb)->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6v finish: array element', public.finish_uno_session('GXV1', v_v, '{}'::jsonb, '[[1]]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6v move: scalar element', public.apply_uno_move('GXV1', v_v, '{}'::jsonb, '[42]'::jsonb)->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6v move: non-uuid player id', public.apply_uno_move('GXV1', v_v, '{}'::jsonb, '[{"player_id":"x"}]'::jsonb)->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6v nothing written', (pg_temp.sess('GXV1')).updated_at = v_v, true);
  -- a game already published by Admin End: the bare finalization reports the stored time and flips nothing
  update public.games set status = 'finished', finished_at = '2026-03-01T00:00:00Z' where id = 'GXV1';
  v_out := public.finish_uno_session('GXV1', v_v, '{}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6v no flip', (v_out->>'games_flipped')::boolean, false);
  perform pg_temp.assert_eq('6v stored publication time', (v_out->>'finished_at')::timestamptz, timestamptz '2026-03-01T00:00:00Z');
end $$;

-- 6w. The next turn's deadline starts under the locks at the moment the move publishes (not from a caller-computed time),
--     bounded by the wall clock around the call (now() is the transaction start and would accept an earlier stamp).
do $$
declare
  v_v timestamptz := pg_temp.mk('GXW1', 77, false);
  v_w timestamptz := pg_temp.mk('GXW2', 78, false);
  t0 timestamptz;
  t1 timestamptz;
  v_kept timestamptz;
begin
  update public.games set timer_seconds = 30 where id = 'GXW1';
  update public.games set timer_seconds = 30 where id = 'GXW2';
  perform pg_sleep(0.05);
  t0 := clock_timestamp();
  perform pg_temp.assert_eq('6w move restarts the timer', public.apply_uno_move('GXW1', v_v,
    jsonb_build_object('status_message', 'x', 'turn_deadline_at', now() - interval '1 hour'), '[]'::jsonb, null, true)->>'status', 'applied');
  t1 := clock_timestamp();
  perform pg_temp.assert_eq('6w deadline = publication time + 30 s', (pg_temp.sess('GXW1')).turn_deadline_at between t0 + interval '30 seconds' and t1 + interval '30 seconds', true);
  v_kept := (pg_temp.sess('GXW1')).turn_deadline_at;
  perform pg_temp.assert_eq('6w unflagged move applies', public.apply_uno_move('GXW1', (pg_temp.sess('GXW1')).updated_at, '{}'::jsonb, '[]'::jsonb, null, false)->>'status', 'applied');
  perform pg_temp.assert_eq('6w without the flag the deadline is left exactly alone', (pg_temp.sess('GXW1')).turn_deadline_at, v_kept);
  update public.games set timer_seconds = 0 where id = 'GXW1';
  perform public.apply_uno_move('GXW1', (pg_temp.sess('GXW1')).updated_at, '{}'::jsonb, '[]'::jsonb, null, true);
  perform pg_temp.assert_eq('6w timer 0: no deadline', (pg_temp.sess('GXW1')).turn_deadline_at is null, true);
  -- a leave hands the turn on with a fresh deadline too
  t0 := clock_timestamp();
  perform pg_temp.assert_eq('6w leave restarts the timer', public.leave_uno_seat('GXW2', pg_temp.pid(782), v_w,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(781), pg_temp.pid(783))), true)->>'status', 'left');
  t1 := clock_timestamp();
  perform pg_temp.assert_eq('6w leave: deadline = publication time + 30 s', (pg_temp.sess('GXW2')).turn_deadline_at between t0 + interval '30 seconds' and t1 + interval '30 seconds', true);
end $$;

-- 6x. A jsonb column keeps its shape in the finish, the move, the leave and the start.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXJ1', 79, false);
begin
  perform pg_temp.assert_eq('6x move: numeric draw_pile', public.apply_uno_move('GXJ1', v_v, '{"draw_pile":3}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x move: string discard_pile', public.apply_uno_move('GXJ1', v_v, '{"discard_pile":"x"}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x move: array top_card', public.apply_uno_move('GXJ1', v_v, '{"top_card":[]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x move: object left_player_ids', public.apply_uno_move('GXJ1', v_v, '{"left_player_ids":{}}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x finish: numeric draw_pile', public.finish_uno_session('GXJ1', v_v, '{"draw_pile":3}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x leave: numeric draw_pile', public.leave_uno_seat('GXJ1', pg_temp.pid(792), v_v, '{"draw_pile":3,"turn_order":[]}'::jsonb)->>'reason', 'json_shape');
  insert into public.games (id, title, host_token, game_type, status) values ('GXJ2', 'j', 'tok-GXJ2', 'uno', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(801), 'GXJ2', 'A'), (pg_temp.pid(802), 'GXJ2', 'B');
  perform pg_temp.assert_eq('6x start: numeric draw_pile', public.start_uno_game('GXJ2',
    jsonb_build_object('draw_pile', 3, 'phase', 'playing', 'turn_order', jsonb_build_array(pg_temp.pid(801), pg_temp.pid(802))),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(801), 'cards', '[]'::jsonb, 'player_order', 0),
                      jsonb_build_object('player_id', pg_temp.pid(802), 'cards', '[]'::jsonb, 'player_order', 1)))->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x nothing written', (pg_temp.sess('GXJ1')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6x arrays and null top_card are valid', public.apply_uno_move('GXJ1', v_v, '{"draw_pile":[],"discard_pile":[],"top_card":null}'::jsonb, '[]'::jsonb)->>'status', 'applied');
end $$;

-- 6y. Spectator reset bound to the Play Again claim; malformed cards; Team-Up finishing leave keeps the rotation; turn index;
--     a start bound to the lobby it was built for.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXY1', 84, false);
  v_w timestamptz := pg_temp.mk('GXY2', 85, false);
  v_x timestamptz := pg_temp.mk('GXY3', 86, false);
begin
  update public.games set status = 'finished', sessions_played = 5 where id = 'GXY1';
  perform pg_temp.assert_eq('6y reset: newer round counter', public.reset_lobby_spectators('GXY1', '{}', 4, 'finished')->>'status', 'conflict');
  perform pg_temp.assert_eq('6y reset: other status', public.reset_lobby_spectators('GXY1', '{}', 5, 'waiting')->>'status', 'conflict');
  perform pg_temp.assert_eq('6y conflict wrote nothing', (select count(*) from public.players where game_id = 'GXY1' and spectator = true), 0::bigint);
  perform pg_temp.assert_eq('6y reset on the claimed round', public.reset_lobby_spectators('GXY1', '{}', 5, 'finished')->>'status', 'reset');
  perform pg_temp.assert_eq('6y reset flagged the seats', (select count(*) from public.players where game_id = 'GXY1' and spectator = true), 3::bigint);
  -- malformed cards
  perform pg_temp.assert_eq('6y move: null card', public.apply_uno_move('GXY2', v_w, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(851), 'cards', '[null]'::jsonb)))->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6y move: card without id', public.apply_uno_move('GXY2', v_w, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(851), 'cards', '[{"color":"red"}]'::jsonb)))->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6y finish: scalar card', public.finish_uno_session('GXY2', v_w, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(851), 'cards', '[1]'::jsonb)))->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6y valid cards and empty hands', public.apply_uno_move('GXY2', v_w, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(851), 'cards', '[{"id":"z"}]'::jsonb), jsonb_build_object('player_id', pg_temp.pid(852), 'cards', '[]'::jsonb)))->>'status', 'applied');
  -- turn index after a move
  perform pg_temp.assert_eq('6y move: index past the rotation', public.apply_uno_move('GXY2', (pg_temp.sess('GXY2')).updated_at, '{"current_turn_index":3}'::jsonb, '[]'::jsonb)->>'reason', 'turn_index');
  -- Team-Up finishing leave: the rotation is the locked one
  update public.games set uno_team_mode = true where id = 'GXY3';
  perform pg_temp.assert_eq('6y team-up finishing leave may not change the rotation', public.finish_uno_session('GXY3', v_x,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(861), pg_temp.pid(862)), 'left_player_ids', jsonb_build_array(pg_temp.pid(863)::text)),
    '[]'::jsonb, null, null, pg_temp.pid(863))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6y nothing written', ((pg_temp.sess('GXY3')).phase, (select count(*) from public.players where game_id = 'GXY3'))::text, '(playing,3)');
  -- start bound to the lobby read
  insert into public.games (id, title, host_token, game_type, status, sessions_played) values ('GXY4', 'bind', 'tok-GXY4', 'uno', 'waiting', 4);
  insert into public.players (id, game_id, name) values (pg_temp.pid(871), 'GXY4', 'A'), (pg_temp.pid(872), 'GXY4', 'B');
  perform pg_temp.assert_eq('6y start for another lobby generation', public.start_uno_game('GXY4',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(871), pg_temp.pid(872)), 'phase', 'playing'),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(871), 'cards', '[]'::jsonb, 'player_order', 0), jsonb_build_object('player_id', pg_temp.pid(872), 'cards', '[]'::jsonb, 'player_order', 1)),
    null, null, 3)->>'status', 'round_changed');
  perform pg_temp.assert_eq('6y start for the current lobby', public.start_uno_game('GXY4',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(871), pg_temp.pid(872)), 'phase', 'playing'),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(871), 'cards', '[]'::jsonb, 'player_order', 0), jsonb_build_object('player_id', pg_temp.pid(872), 'cards', '[]'::jsonb, 'player_order', 1)),
    null, null, 4)->>'status', 'started');
end $$;

-- 6z. Writable columns only, card elements in the piles, a rotation without NULL seats, an ordinary leave keeps every other seat,
--     and a Team-Up finishing leave marks exactly the locked departures plus its own.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXZ1', 88, false);
  v_w timestamptz := pg_temp.mk('GXZ2', 89, false);
  v_x timestamptz := pg_temp.mk('GXZ3', 90, false);
begin
  perform pg_temp.assert_eq('6z generated column', public.apply_uno_move('GXZ1', v_v, '{"draw_count":3}'::jsonb, '[]'::jsonb)->>'reason', 'patch_column: draw_count');
  perform pg_temp.assert_eq('6z generated column (finish)', public.finish_uno_session('GXZ1', v_v, '{"discard_count":3}'::jsonb, '[]'::jsonb)->>'reason', 'patch_column: discard_count');
  perform pg_temp.assert_eq('6z pile with a null card', public.apply_uno_move('GXZ1', v_v, '{"draw_pile":[null]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6z discard pile with a scalar', public.apply_uno_move('GXZ1', v_v, '{"discard_pile":[1]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6z valid and empty piles', public.apply_uno_move('GXZ1', v_v, '{"draw_pile":[{"id":"p"}],"discard_pile":[]}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6z null rotation seat', public.apply_uno_move('GXZ1', (pg_temp.sess('GXZ1')).updated_at, '{"turn_order":[null]}'::jsonb, '[]'::jsonb)->>'reason', 'turn_index');
  -- a string-form array literal may carry a [2:4] lower bound: the one-based lookups cannot read it, so it is not a rotation
  perform pg_temp.assert_eq('6z rotation with a nonstandard lower bound', public.apply_uno_move('GXZ1', (pg_temp.sess('GXZ1')).updated_at,
    jsonb_build_object('turn_order', '[2:4]={' || pg_temp.pid(881) || ',' || pg_temp.pid(882) || ',' || pg_temp.pid(883) || '}'), '[]'::jsonb)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6z an ordinary JSON rotation is fine', public.apply_uno_move('GXZ1', (pg_temp.sess('GXZ1')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(881), pg_temp.pid(882), pg_temp.pid(883))), '[]'::jsonb)->>'status', 'applied');
  -- a move never replaces the locked rotation: a one-element rotation naming a uuid with no seat in the game, a shortened and a
  -- reordered rotation are all refused, while the turn index (which moves within the rotation) is unaffected
  perform pg_temp.assert_eq('6z move substitutes an unseated rotation', public.apply_uno_move('GXZ1', (pg_temp.sess('GXZ1')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array('00000000-0000-0000-0000-00000000dead')), '[]'::jsonb)->>'reason', 'rotation_changed');
  perform pg_temp.assert_eq('6z move shortens the rotation', public.apply_uno_move('GXZ1', (pg_temp.sess('GXZ1')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(881), pg_temp.pid(882))), '[]'::jsonb)->>'reason', 'rotation_changed');
  perform pg_temp.assert_eq('6z move reorders the rotation', public.apply_uno_move('GXZ1', (pg_temp.sess('GXZ1')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(882), pg_temp.pid(881), pg_temp.pid(883))), '[]'::jsonb)->>'reason', 'rotation_changed');
  perform pg_temp.assert_eq('6z the refused moves changed nothing', (pg_temp.sess('GXZ1')).turn_order,
    array[pg_temp.pid(881), pg_temp.pid(882), pg_temp.pid(883)]);
  perform pg_temp.assert_eq('6z the turn index still advances within the rotation', public.apply_uno_move('GXZ1', (pg_temp.sess('GXZ1')).updated_at,
    '{"current_turn_index":2}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6z ordinary leave drops another seat from the rotation', public.leave_uno_seat('GXZ2', pg_temp.pid(893), v_w,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(891))))->>'reason', 'rotation_changed');
  perform pg_temp.assert_eq('6z ordinary leave reorders', public.leave_uno_seat('GXZ2', pg_temp.pid(893), v_w,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(892), pg_temp.pid(891))))->>'reason', 'rotation_changed');
  perform pg_temp.assert_eq('6z ordinary leave keeping the others', public.leave_uno_seat('GXZ2', pg_temp.pid(893), v_w,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(891), pg_temp.pid(892))))->>'status', 'left');
  -- Team-Up finishing leave: A already left, C leaves: markers [A, C] only
  update public.games set uno_team_mode = true where id = 'GXZ3';
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(901)::text) where game_id = 'GXZ3';
  v_x := (pg_temp.sess('GXZ3')).updated_at;
  perform pg_temp.assert_eq('6z team-up finish: a marker for another seat', public.finish_uno_session('GXZ3', v_x,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(901)::text, pg_temp.pid(903)::text, pg_temp.pid(902)::text)),
    '[]'::jsonb, null, null, pg_temp.pid(903))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6z team-up finish: a dropped marker', public.finish_uno_session('GXZ3', v_x,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(903)::text)), '[]'::jsonb, null, null, pg_temp.pid(903))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6z team-up finish: the departing seat is not marked', public.finish_uno_session('GXZ3', v_x,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(901)::text)), '[]'::jsonb, null, null, pg_temp.pid(903))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6z team-up finish: markers omitted (the locked ones lack the departing seat)', public.finish_uno_session('GXZ3', v_x,
    jsonb_build_object('status_message', 'C left'), '[]'::jsonb, null, null, pg_temp.pid(903))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6z team-up finish: a JSON null marker element', public.finish_uno_session('GXZ3', v_x,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(901)::text, pg_temp.pid(903)::text, null)), '[]'::jsonb, null, null, pg_temp.pid(903))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6z team-up finish: nothing written', ((pg_temp.sess('GXZ3')).phase, (select count(*) from public.players where game_id = 'GXZ3'))::text, '(playing,3)');
  perform pg_temp.assert_eq('6z team-up finish: the exact markers', public.finish_uno_session('GXZ3', v_x,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(901)::text, pg_temp.pid(903)::text)), '[]'::jsonb, null, null, pg_temp.pid(903))->>'status', 'finished');
end $$;

select pg_temp.assert_eq('priv departure anon', has_function_privilege('anon', 'public.complete_uno_departure(text, uuid, timestamptz)', 'execute'), false);
select pg_temp.assert_eq('priv departure authenticated', has_function_privilege('authenticated', 'public.complete_uno_departure(text, uuid, timestamptz)', 'execute'), false);
select pg_temp.assert_eq('priv departure service_role', has_function_privilege('service_role', 'public.complete_uno_departure(text, uuid, timestamptz)', 'execute'), true);

select pg_temp.assert_eq('priv leave anon', has_function_privilege('anon', 'public.leave_uno_seat(text, uuid, timestamptz, jsonb, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv leave authenticated', has_function_privilege('authenticated', 'public.leave_uno_seat(text, uuid, timestamptz, jsonb, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv leave service_role', has_function_privilege('service_role', 'public.leave_uno_seat(text, uuid, timestamptz, jsonb, boolean)', 'execute'), true);
select pg_temp.assert_eq('priv lobby anon', has_function_privilege('anon', 'public.remove_uno_lobby_seat(text, uuid)', 'execute'), false);
select pg_temp.assert_eq('priv lobby authenticated', has_function_privilege('authenticated', 'public.remove_uno_lobby_seat(text, uuid)', 'execute'), false);
select pg_temp.assert_eq('priv start anon', has_function_privilege('anon', 'public.start_uno_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), false);
select pg_temp.assert_eq('priv start authenticated', has_function_privilege('authenticated', 'public.start_uno_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), false);
select pg_temp.assert_eq('priv start service_role', has_function_privilege('service_role', 'public.start_uno_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), true);
select pg_temp.assert_eq('priv lobby service_role', has_function_privilege('service_role', 'public.remove_uno_lobby_seat(text, uuid)', 'execute'), true);

-- 6aa. A finishing leave is credited exactly once. The post-finish bookkeeping finds the room members to credit through the game's
--      players rows, so the leaver's SEAT must outlive the finish transaction and go together with the marker that is owed: it is
--      carried in finish_bookkeeping.leaver and deleted by complete_finish_bookkeeping / fail_finish_bookkeeping (the lease owner,
--      under the games lock). pg_temp.bk_award stands in for the TS read of awardRoomGamePoints (every non-spectator seat linked to a
--      room member earns 15) and applies it through the REAL fenced writer.
create function pg_temp.mem(n int, k int) returns uuid language sql as $$ select ('10000000-0000-0000-0000-' || lpad((n * 10 + k)::text, 12, '0'))::uuid $$;
create function pg_temp.pts(n int, k int) returns text language sql as $$
  select room_points || '/' || games_played from public.room_members where id = pg_temp.mem(n, k) $$;
create function pg_temp.mkroom(gid text, n int) returns void language plpgsql as $$
begin
  insert into public.rooms (id, name) values ('RM' || gid, 'room ' || gid);
  for k in 1..3 loop
    insert into public.room_members (id, room_id, member_code, display_name) values (pg_temp.mem(n, k), 'RM' || gid, 'MC' || gid || k, 'M' || k);
    update public.players set room_member_id = pg_temp.mem(n, k) where id = pg_temp.pid(n * 10 + k);
  end loop;
  insert into public.room_games (room_id, game_id) values ('RM' || gid, gid);
end $$;
create function pg_temp.bk_award(gid text, owner uuid) returns text language plpgsql as $$
declare v_awards jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('member_id', p.room_member_id, 'points', 15)), '[]'::jsonb) into v_awards
    from public.players p where p.game_id = gid and coalesce(p.spectator, false) = false and p.room_member_id is not null;
  return public.award_room_game_points_fenced(gid, owner, v_awards);
end $$;
create function pg_temp.seat(n int, k int) returns bigint language sql as $$ select count(*) from public.players where id = pg_temp.pid(n * 10 + k) $$;

do $$
declare
  v_v timestamptz := pg_temp.mk('GUC1', 91, false);
  v_o1 uuid := '00000000-0000-0000-0000-0000000000a1';
  v_o2 uuid := '00000000-0000-0000-0000-0000000000a2';
  v_o3 uuid := '00000000-0000-0000-0000-0000000000a3';
  v_out jsonb;
  v_claim jsonb;
begin
  perform pg_temp.mkroom('GUC1', 91);
  -- B (seat 2) leaves and that ends the round: A wins
  v_out := public.finish_uno_session('GUC1', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(911), 'status_message', 'B left'),
    '[]'::jsonb, null, null, pg_temp.pid(912));
  perform pg_temp.assert_eq('6aa finished', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('6aa the leaver hand is gone', (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(912)), 0::bigint);
  perform pg_temp.assert_eq('6aa the leaver SEAT is still there for the bookkeeping', pg_temp.seat(91, 2), 1::bigint);
  perform pg_temp.assert_eq('6aa the rotation drops the leaver', (pg_temp.sess('GUC1')).turn_order, array[pg_temp.pid(911), pg_temp.pid(913)]);
  perform pg_temp.assert_eq('6aa the marker names the leaver and this finish', ((pg_temp.g('GUC1')).finish_bookkeeping->>'leaver', ((pg_temp.g('GUC1')).finish_bookkeeping->>'finished_at')::timestamptz = (pg_temp.g('GUC1')).finished_at)::text,
    '(' || pg_temp.pid(912)::text || ',t)');
  -- the lease functions only merge into the marker: the leaver survives claim / renew / release
  v_claim := public.claim_finish_bookkeeping('GUC1', 300, v_o1);
  perform pg_temp.assert_eq('6aa claimed', v_claim->>'status', 'claimed');
  perform pg_temp.assert_eq('6aa renewed', public.renew_finish_bookkeeping('GUC1', 300, v_o1), 'renewed');
  perform pg_temp.assert_eq('6aa released', public.release_finish_bookkeeping('GUC1', v_o1), 'released');
  perform pg_temp.assert_eq('6aa marker still carries the leaver', (pg_temp.g('GUC1')).finish_bookkeeping->>'leaver', pg_temp.pid(912)::text);
  -- a repeat leave of the leaver, and a Team-Up style cleanup, wait for the bookkeeping that reads the seat
  perform pg_temp.assert_eq('6aa a repeat leave waits', public.remove_uno_lobby_seat('GUC1', pg_temp.pid(912))->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6aa still seated', pg_temp.seat(91, 2), 1::bigint);
  -- the real run: claim, award (reads the seat), complete
  perform pg_temp.assert_eq('6aa claimed again', public.claim_finish_bookkeeping('GUC1', 300, v_o2)->>'status', 'claimed');
  perform pg_temp.assert_eq('6aa award', pg_temp.bk_award('GUC1', v_o2), 'awarded');
  perform pg_temp.assert_eq('6aa the LEAVER is credited', pg_temp.pts(91, 2), '15/1');
  perform pg_temp.assert_eq('6aa the others are credited', (pg_temp.pts(91, 1), pg_temp.pts(91, 3))::text, '(15/1,15/1)');
  perform pg_temp.assert_eq('6aa seat survives the award until completion', pg_temp.seat(91, 2), 1::bigint);
  -- a STALE completion (another owner: the lease was taken over / never held) neither clears the marker nor deletes the seat
  perform pg_temp.assert_eq('6aa stale owner is refused', public.complete_finish_bookkeeping('GUC1', v_o1), 'not_owner');
  perform pg_temp.assert_eq('6aa stale owner: seat kept', pg_temp.seat(91, 2), 1::bigint);
  perform pg_temp.assert_eq('6aa stale owner: marker kept', (pg_temp.g('GUC1')).finish_bookkeeping is not null, true);
  perform pg_temp.assert_eq('6aa the owner completes', public.complete_finish_bookkeeping('GUC1', v_o2), 'completed');
  perform pg_temp.assert_eq('6aa the seat goes with the marker', (pg_temp.seat(91, 2), (pg_temp.g('GUC1')).finish_bookkeeping is null)::text, '(0,t)');
  perform pg_temp.assert_eq('6aa the others keep their seats', (pg_temp.seat(91, 1), pg_temp.seat(91, 3))::text, '(1,1)');
  -- exactly once: a replayed award and a repeated completion change nothing
  perform pg_temp.assert_eq('6aa nothing owed any more', public.claim_finish_bookkeeping('GUC1', 300, v_o3)->>'status', 'none');
  perform pg_temp.assert_eq('6aa a replayed award is refused', pg_temp.bk_award('GUC1', null), 'already_awarded');
  perform pg_temp.assert_eq('6aa credited exactly once', (pg_temp.pts(91, 1), pg_temp.pts(91, 2), pg_temp.pts(91, 3))::text, '(15/1,15/1,15/1)');
  perform pg_temp.assert_eq('6aa a repeated completion is a no-op', public.complete_finish_bookkeeping('GUC1', v_o2), 'none');
  -- the departed seat is gone for good: a repeat leave is a plain (idempotent) removal
  perform pg_temp.assert_eq('6aa a repeat leave after completion', public.remove_uno_lobby_seat('GUC1', pg_temp.pid(912))->>'status', 'removed');
end $$;

-- 6ab. Retry / recovery: a bookkeeping that fails keeps the seat (the retry still reads it), a takeover after a stalled runner
--      still credits the leaver once, and a stale runner's late write is fenced; giving up releases the seat with the marker.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUC2', 92, false);
  v_o1 uuid := '00000000-0000-0000-0000-0000000000b1';
  v_o2 uuid := '00000000-0000-0000-0000-0000000000b2';
  v_o3 uuid := '00000000-0000-0000-0000-0000000000b3';
begin
  perform pg_temp.mkroom('GUC2', 92);
  perform public.finish_uno_session('GUC2', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(921), 'status_message', 'C left'),
    '[]'::jsonb, null, null, pg_temp.pid(923));
  -- first runner: claims, then its step fails
  perform public.claim_finish_bookkeeping('GUC2', 300, v_o1);
  perform pg_temp.assert_eq('6ab a failed run retries', public.fail_finish_bookkeeping('GUC2', v_o1, 5), 'retry');
  perform pg_temp.assert_eq('6ab the seat stays for the retry', pg_temp.seat(92, 3), 1::bigint);
  perform pg_temp.assert_eq('6ab the marker keeps the leaver and counts the attempt', ((pg_temp.g('GUC2')).finish_bookkeeping->>'leaver', (pg_temp.g('GUC2')).finish_bookkeeping->>'attempts')::text,
    '(' || pg_temp.pid(923)::text || ',1)');
  -- second runner stalls past its lease; a third takes over
  perform public.claim_finish_bookkeeping('GUC2', 300, v_o2);
  update public.games set finish_bookkeeping = jsonb_set(finish_bookkeeping, '{lease_until}', to_jsonb('2020-01-01T00:00:00.000Z'::text)) where id = 'GUC2';
  perform pg_temp.assert_eq('6ab takeover', public.claim_finish_bookkeeping('GUC2', 300, v_o3)->>'status', 'claimed');
  -- the stalled runner wakes up: its award, its completion and its failure are all fenced and delete nothing
  perform pg_temp.assert_eq('6ab stale award fenced', pg_temp.bk_award('GUC2', v_o2), 'not_owner');
  perform pg_temp.assert_eq('6ab stale completion fenced', public.complete_finish_bookkeeping('GUC2', v_o2), 'not_owner');
  perform pg_temp.assert_eq('6ab stale failure fenced', public.fail_finish_bookkeeping('GUC2', v_o2, 1), 'not_owner');
  perform pg_temp.assert_eq('6ab nothing changed for the stale runner', (pg_temp.seat(92, 3), pg_temp.pts(92, 3))::text, '(1,0/0)');
  -- the new owner credits the leaver and completes
  perform pg_temp.assert_eq('6ab award by the new owner', pg_temp.bk_award('GUC2', v_o3), 'awarded');
  perform pg_temp.assert_eq('6ab leaver credited', pg_temp.pts(92, 3), '15/1');
  perform pg_temp.assert_eq('6ab completed', public.complete_finish_bookkeeping('GUC2', v_o3), 'completed');
  perform pg_temp.assert_eq('6ab seat gone, credited once', (pg_temp.seat(92, 3), pg_temp.pts(92, 3), pg_temp.bk_award('GUC2', null))::text, '(0,15/1,already_awarded)');
end $$;

do $$
declare
  v_v timestamptz := pg_temp.mk('GUC3', 93, false);
  v_o1 uuid := '00000000-0000-0000-0000-0000000000c1';
begin
  perform pg_temp.mkroom('GUC3', 93);
  perform public.finish_uno_session('GUC3', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(931), 'status_message', 'B left'),
    '[]'::jsonb, null, null, pg_temp.pid(932));
  -- the bookkeeping gives up (a step that never succeeds): nothing will read the seat again, so it goes with the marker
  perform public.claim_finish_bookkeeping('GUC3', 300, v_o1);
  perform pg_temp.assert_eq('6ab gave up', public.fail_finish_bookkeeping('GUC3', v_o1, 1), 'gave_up');
  perform pg_temp.assert_eq('6ab gave up: seat released with the marker', (pg_temp.seat(93, 2), (pg_temp.g('GUC3')).finish_bookkeeping is null)::text, '(0,t)');
  perform pg_temp.assert_eq('6ab the failure is recorded', (select count(*) from public.finish_bookkeeping_failures where game_id = 'GUC3'), 1::bigint);
end $$;

-- 6ac. The completion deletes only the marked seat of THIS finished game: a marker for another game's player, a malformed leaver,
--      a game that is no longer finished, and a finish without a leaver delete nothing.
do $$
declare
  v_o1 uuid := '00000000-0000-0000-0000-0000000000d1';
begin
  perform pg_temp.mk('GUC4', 94, false);
  perform pg_temp.mk('GUC5', 95, false);
  perform pg_temp.mk('GUC6', 96, false);
  perform pg_temp.mk('GUC7', 97, false);
  -- a marker naming a player of ANOTHER game
  update public.games set status = 'finished', finished_at = now(),
    finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0, 'owner', v_o1::text, 'leaver', pg_temp.pid(951)) where id = 'GUC4';
  perform pg_temp.assert_eq('6ac completes', public.complete_finish_bookkeeping('GUC4', v_o1), 'completed');
  perform pg_temp.assert_eq('6ac another game seat untouched', (pg_temp.seat(95, 1), (select count(*) from public.players where game_id = 'GUC4'))::text, '(1,3)');
  -- a malformed leaver deletes nothing and does not raise
  update public.games set status = 'finished', finished_at = now(),
    finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0, 'owner', v_o1::text, 'leaver', 'not-a-uuid') where id = 'GUC5';
  perform pg_temp.assert_eq('6ac malformed leaver', public.complete_finish_bookkeeping('GUC5', v_o1), 'completed');
  perform pg_temp.assert_eq('6ac malformed leaver deletes nothing', (select count(*) from public.players where game_id = 'GUC5'), 3::bigint);
  -- a lobby reopened (Play Again) while the leaver's seat was still owed: the leave already answered success, so the seat goes with
  -- the marker; settling never leaves the leaver in the lobby with no marker left to retry it
  update public.games set status = 'waiting',
    finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0, 'owner', v_o1::text, 'leaver', pg_temp.pid(961)) where id = 'GUC6';
  perform pg_temp.assert_eq('6ac reopened game', public.complete_finish_bookkeeping('GUC6', v_o1), 'completed');
  perform pg_temp.assert_eq('6ac reopened game: the owed seat is removed', pg_temp.seat(96, 1), 0::bigint);
  perform pg_temp.assert_eq('6ac reopened game: the marker is cleared', (pg_temp.g('GUC6')).finish_bookkeeping is null, true);
  -- ... also when the bookkeeping gives up
  perform pg_temp.mk('GUC10', 55, false);
  update public.games set status = 'waiting',
    finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 4, 'owner', v_o1::text, 'leaver', pg_temp.pid(551)) where id = 'GUC10';
  perform pg_temp.assert_eq('6ac reopened game gives up', public.fail_finish_bookkeeping('GUC10', v_o1, 5), 'gave_up');
  perform pg_temp.assert_eq('6ac reopened game gives up: the owed seat is removed', pg_temp.seat(55, 1), 0::bigint);
  -- an ACTIVE game (a new round) is never touched: the marker is cleared, every seat stays
  update public.games set status = 'active',
    finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0, 'owner', v_o1::text,
      'leaver', (select id from public.players where game_id = 'GUC5' order by id limit 1)) where id = 'GUC5';
  perform pg_temp.assert_eq('6ac active game', public.complete_finish_bookkeeping('GUC5', v_o1), 'completed');
  perform pg_temp.assert_eq('6ac active game: every seat stays', (select count(*) from public.players where game_id = 'GUC5'), 3::bigint);
  -- a finish WITHOUT a leaver carries no leaver and deletes no seat
  perform public.finish_uno_session('GUC7', (pg_temp.sess('GUC7')).updated_at, '{}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6ac no leaver key', (pg_temp.g('GUC7')).finish_bookkeeping ? 'leaver', false);
  perform public.claim_finish_bookkeeping('GUC7', 300, v_o1);
  perform pg_temp.assert_eq('6ac completes without a leaver', public.complete_finish_bookkeeping('GUC7', v_o1), 'completed');
  perform pg_temp.assert_eq('6ac all seats kept', (select count(*) from public.players where game_id = 'GUC7'), 3::bigint);
  -- the helper is not callable from the API roles
  perform pg_temp.assert_eq('6ac helper anon', has_function_privilege('anon', 'public.finish_bookkeeping_remove_leaver(text, jsonb)', 'execute'), false);
  perform pg_temp.assert_eq('6ac helper authenticated', has_function_privilege('authenticated', 'public.finish_bookkeeping_remove_leaver(text, jsonb)', 'execute'), false);
  perform pg_temp.assert_eq('6ac helper service_role', has_function_privilege('service_role', 'public.finish_bookkeeping_remove_leaver(text, jsonb)', 'execute'), false);
  perform pg_temp.assert_eq('6ac complete service_role', has_function_privilege('service_role', 'public.complete_finish_bookkeeping(text, uuid)', 'execute'), true);
  perform pg_temp.assert_eq('6ac complete anon', has_function_privilege('anon', 'public.complete_finish_bookkeeping(text, uuid)', 'execute'), false);
  perform pg_temp.assert_eq('6ac fail authenticated', has_function_privilege('authenticated', 'public.fail_finish_bookkeeping(text, uuid, integer)', 'execute'), false);
end $$;

-- 6ad. Team-Up: the finishing leave is credited the same way, and the departure cleanup waits for the owed bookkeeping.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUC8', 98, false);
  v_o1 uuid := '00000000-0000-0000-0000-0000000000e1';
begin
  update public.games set uno_team_mode = true where id = 'GUC8';
  perform pg_temp.mkroom('GUC8', 98);
  perform public.finish_uno_session('GUC8', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(981), 'status_message', 'C left',
    'left_player_ids', jsonb_build_array(pg_temp.pid(983)::text)), '[]'::jsonb, null, null, pg_temp.pid(983));
  perform pg_temp.assert_eq('6ad seat waits', pg_temp.seat(98, 3), 1::bigint);
  perform pg_temp.assert_eq('6ad departure cleanup waits', public.complete_uno_departure('GUC8', pg_temp.pid(983))->>'status', 'bookkeeping_pending');
  perform public.claim_finish_bookkeeping('GUC8', 300, v_o1);
  perform pg_temp.assert_eq('6ad award', pg_temp.bk_award('GUC8', v_o1), 'awarded');
  perform pg_temp.assert_eq('6ad leaver credited', pg_temp.pts(98, 3), '15/1');
  perform pg_temp.assert_eq('6ad completed', public.complete_finish_bookkeeping('GUC8', v_o1), 'completed');
  perform pg_temp.assert_eq('6ad seat gone', pg_temp.seat(98, 3), 0::bigint);
  perform pg_temp.assert_eq('6ad cleanup after completion', public.complete_uno_departure('GUC8', pg_temp.pid(983))->>'status', 'already_removed');
end $$;

-- 6ae. A finishing (non Team-Up) leave is recorded only in the finish marker: the repeat leave waits for the owed bookkeeping and,
--      once it ran, finds the seat gone (never "retained"). A NULL owner token settles nothing (a marker without an owner is unclaimed).
do $$
declare
  v_v timestamptz := pg_temp.mk('GUC9', 99, false);
  v_o1 uuid := '00000000-0000-0000-0000-0000000000f1';
begin
  perform pg_temp.mkroom('GUC9', 99);
  perform public.finish_uno_session('GUC9', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(991), 'status_message', 'C left'),
    '[]'::jsonb, null, null, pg_temp.pid(993));
  perform pg_temp.assert_eq('6ae not in left_player_ids', (pg_temp.sess('GUC9')).left_player_ids ? pg_temp.pid(993)::text, false);
  perform pg_temp.assert_eq('6ae repeat leave waits for the owed bookkeeping', public.complete_uno_departure('GUC9', pg_temp.pid(993))->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6ae another seat is an ordinary retained one', public.complete_uno_departure('GUC9', pg_temp.pid(992))->>'status', 'none');
  -- unclaimed marker + NULL token: nothing is deleted and the marker stays
  perform pg_temp.assert_eq('6ae null token completion', public.complete_finish_bookkeeping('GUC9', null), 'not_owner');
  perform pg_temp.assert_eq('6ae null token failure at the cap', public.fail_finish_bookkeeping('GUC9', null, 1), 'not_owner');
  perform pg_temp.assert_eq('6ae seat and marker untouched', (pg_temp.seat(99, 3), (pg_temp.g('GUC9')).finish_bookkeeping is not null)::text, '(1,t)');
  perform public.claim_finish_bookkeeping('GUC9', 300, v_o1);
  perform pg_temp.assert_eq('6ae the owner completes', public.complete_finish_bookkeeping('GUC9', v_o1), 'completed');
  perform pg_temp.assert_eq('6ae repeat leave after the bookkeeping: the seat is gone, not retained', public.complete_uno_departure('GUC9', pg_temp.pid(993))->>'status', 'already_removed');
  perform pg_temp.assert_eq('6ae no marker: a null token is `none`', public.complete_finish_bookkeeping('GUC9', null), 'none');
  perform pg_temp.assert_eq('6ae no marker: a null token is `none` (fail)', public.fail_finish_bookkeeping('GUC9', null, 1), 'none');
end $$;

-- 6st. The start is the guard of the previous round's bookkeeping, decided on the LOCKED row BEFORE any write: a finished round whose
--      post-finish bookkeeping is owed keeps its session, hands and scores while a start is attempted (also one whose authorization
--      predates the finish), and a fresh start is valid once the bookkeeping settles.
do $$
declare
  v_row jsonb;
  v_hands jsonb;
begin
  insert into public.games (id, title, host_token, game_type, status, sessions_played) values ('GXB1', 'bk', 'tok-GXB1', 'uno', 'waiting', 3);
  insert into public.players (id, game_id, name) values (pg_temp.pid(501), 'GXB1', 'A'), (pg_temp.pid(502), 'GXB1', 'B');
  v_row := jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(501), pg_temp.pid(502)), 'phase', 'playing', 'status_message', 'new deal');
  v_hands := jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(501), 'cards', '[{"id":"n1"}]'::jsonb, 'player_order', 0),
    jsonb_build_object('player_id', pg_temp.pid(502), 'cards', '[{"id":"n2"}]'::jsonb, 'player_order', 1));
  -- a finished round (session + hands) whose bookkeeping is owed, in a lobby that reads as waiting (a reopen that overtook the marker)
  insert into public.uno_sessions (game_id, turn_order, phase, status_message) values ('GXB1', array[pg_temp.pid(501), pg_temp.pid(502)], 'finished', 'old result');
  insert into public.uno_player_hands (game_id, player_id, cards, player_order, stats) values
    ('GXB1', pg_temp.pid(501), '[]'::jsonb, 0, '{"old":1}'::jsonb), ('GXB1', pg_temp.pid(502), '[{"id":"x"}]'::jsonb, 1, '{}'::jsonb);
  update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GXB1';
  perform pg_temp.assert_eq('6st owed: refused', public.start_uno_game('GXB1', v_row, v_hands, null, null, 3)->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6st owed: no round counter bound: refused', public.start_uno_game('GXB1', v_row, v_hands)->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6st owed: nothing replaced', ((pg_temp.sess('GXB1')).status_message, (pg_temp.sess('GXB1')).phase,
    (select string_agg(stats::text, ',' order by player_order) from public.uno_player_hands where game_id = 'GXB1'),
    (select status from public.games where id = 'GXB1'))::text, '("old result",finished,"{""old"": 1},{}",waiting)');
  -- the round counter binds before the marker is looked at: another lobby generation is round_changed, still nothing written
  perform pg_temp.assert_eq('6st stale counter wins', public.start_uno_game('GXB1', v_row, v_hands, null, null, 2)->>'status', 'round_changed');
  -- the bookkeeping settles: the same start is valid and replaces the previous deal
  update public.games set finish_bookkeeping = null where id = 'GXB1';
  perform pg_temp.assert_eq('6st settled: a fresh start', public.start_uno_game('GXB1', v_row, v_hands, null, null, 3)->>'status', 'started');
  perform pg_temp.assert_eq('6st settled: replaced and active', ((pg_temp.sess('GXB1')).status_message, (pg_temp.sess('GXB1')).phase,
    (select status from public.games where id = 'GXB1'))::text, '("new deal",playing,active)');
  -- a start that overtook nothing but finds the round already running / finished
  update public.games set status = 'finished', finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GXB1';
  perform pg_temp.assert_eq('6st finished game with an owed marker is not waiting', public.start_uno_game('GXB1', v_row, v_hands, null, null, 3)->>'status', 'not_waiting');
  perform pg_temp.assert_eq('6st finished round untouched', ((pg_temp.sess('GXB1')).status_message,
    (select count(*) from public.uno_player_hands where game_id = 'GXB1'))::text, '("new deal",2)');
end $$;

-- 6sv. Start shape checks (a malformed element, a mistyped jsonb column) and a start bound to the lobby it was built for.
do $$
declare
  v_hands jsonb;
begin
  insert into public.games (id, title, host_token, game_type, status) values ('GXV2', 'v', 'tok-GXV2', 'uno', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(751), 'GXV2', 'A'), (pg_temp.pid(752), 'GXV2', 'B');
  perform pg_temp.assert_eq('6sv start: scalar element', public.start_uno_game('GXV2', jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(751), pg_temp.pid(752)), 'phase', 'playing'), '[42]'::jsonb)->>'reason', 'hand_row');
  perform pg_temp.assert_eq('6sv start: non-uuid player id', public.start_uno_game('GXV2', jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(751), pg_temp.pid(752)), 'phase', 'playing'), '[{"player_id":"x"}]'::jsonb)->>'reason', 'hand_row');
  v_hands := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(751), 'cards', '[]'::jsonb, 'player_order', 0),
                               jsonb_build_object('player_id', pg_temp.pid(752), 'cards', '[]'::jsonb, 'player_order', 1));
  perform pg_temp.assert_eq('6sv start: numeric draw_pile', public.start_uno_game('GXV2',
    jsonb_build_object('draw_pile', 3, 'phase', 'playing', 'turn_order', jsonb_build_array(pg_temp.pid(751), pg_temp.pid(752))), v_hands)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6sv start for another lobby generation', public.start_uno_game('GXV2',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(751), pg_temp.pid(752)), 'phase', 'playing'), v_hands, null, null, 4)->>'status', 'round_changed');
  perform pg_temp.assert_eq('6sv nothing written', (select count(*) from public.uno_sessions where game_id = 'GXV2'), 0::bigint);
  perform pg_temp.assert_eq('6sv start for the current lobby', public.start_uno_game('GXV2',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(751), pg_temp.pid(752)), 'phase', 'playing'), v_hands, null, null,
    (select sessions_played from public.games where id = 'GXV2'))->>'status', 'started');
end $$;

-- 6sw. A start rotation must be ONE-based (an array literal keeps its lower bound through jsonb_populate_record and the first move
--      would answer `turn_index`); an ORDINARY leave never writes departure markers (a marker for a seat that is still playing would
--      make the next-turn selection skip it).
do $$
declare
  v_hands jsonb;
  v_v timestamptz := pg_temp.mk('GXQ2', 25, false);
  v_out jsonb;
begin
  insert into public.games (id, title, host_token, game_type, status) values ('GXQ1', 'q', 'tok-GXQ1', 'uno', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(241), 'GXQ1', 'A'), (pg_temp.pid(242), 'GXQ1', 'B');
  v_hands := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(241), 'cards', '[]'::jsonb, 'player_order', 0),
                               jsonb_build_object('player_id', pg_temp.pid(242), 'cards', '[]'::jsonb, 'player_order', 1));
  perform pg_temp.assert_eq('6sw two-based rotation literal', public.start_uno_game('GXQ1',
    jsonb_build_object('phase', 'playing', 'turn_order', '[2:3]={' || pg_temp.pid(241) || ',' || pg_temp.pid(242) || '}'), v_hands)->>'reason', 'turn_order_dimensions');
  perform pg_temp.assert_eq('6sw refused start wrote nothing', ((select status from public.games where id = 'GXQ1'),
    (select count(*) from public.uno_sessions where game_id = 'GXQ1'))::text, '(waiting,0)');
  perform pg_temp.assert_eq('6sw a one-based rotation literal stays valid', public.start_uno_game('GXQ1',
    jsonb_build_object('phase', 'playing', 'turn_order', '[1:2]={' || pg_temp.pid(241) || ',' || pg_temp.pid(242) || '}'), v_hands)->>'status', 'started');
  -- an ordinary leave of A that also marks B as departed is refused (nothing deleted); without the marker it applies
  v_out := public.leave_uno_seat('GXQ2', pg_temp.pid(251), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(252), pg_temp.pid(253)), 'current_turn_index', 0,
                       'left_player_ids', jsonb_build_array(pg_temp.pid(252)::text)));
  perform pg_temp.assert_eq('6sw ordinary leave: a departure marker for another seat', (v_out->>'status', v_out->>'reason')::text, '(invalid,departures_changed)');
  perform pg_temp.assert_eq('6sw ordinary leave: nothing deleted', ((select count(*) from public.players where game_id = 'GXQ2'),
    (select count(*) from public.uno_player_hands where game_id = 'GXQ2'))::text, '(3,3)');
  v_out := public.leave_uno_seat('GXQ2', pg_temp.pid(251), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(252), pg_temp.pid(253)), 'current_turn_index', 0));
  perform pg_temp.assert_eq('6sw ordinary leave without markers applies', v_out->>'status', 'left');
end $$;

-- 6dm. A move never creates or removes a departure marker (only the departure functions write it); an unchanged list is a normal move.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXD1', 65, false);
begin
  perform pg_temp.assert_eq('6dm marker added', public.apply_uno_move('GXD1', v_v, jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(651)::text)), '[]'::jsonb)->>'reason', 'departures_changed');
  perform pg_temp.assert_eq('6dm nothing written', (pg_temp.sess('GXD1')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6dm unchanged list is a normal move', public.apply_uno_move('GXD1', v_v, '{"left_player_ids":[],"status_message":"ok"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(651)::text) where game_id = 'GXD1';
  perform pg_temp.assert_eq('6dm marker removed', public.apply_uno_move('GXD1', (pg_temp.sess('GXD1')).updated_at, '{"left_player_ids":[]}'::jsonb, '[]'::jsonb)->>'reason', 'departures_changed');
  perform pg_temp.assert_eq('6dm same marker kept', public.apply_uno_move('GXD1', (pg_temp.sess('GXD1')).updated_at, jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(651)::text)), '[]'::jsonb)->>'status', 'applied');
end $$;


select pg_temp.assert_eq('priv start anon', has_function_privilege('anon', 'public.start_uno_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), false);
select pg_temp.assert_eq('priv start authenticated', has_function_privilege('authenticated', 'public.start_uno_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), false);
select pg_temp.assert_eq('priv start public', has_function_privilege('public', 'public.start_uno_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), false);
select pg_temp.assert_eq('priv start service_role', has_function_privilege('service_role', 'public.start_uno_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), true);

rollback;
