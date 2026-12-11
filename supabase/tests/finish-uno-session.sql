-- Repeatable test for public.finish_uno_session() and public.apply_uno_move() (supabase/migrations/20261204000000_finish_uno_session.sql).
--
--   psql "$DB" -v ON_ERROR_STOP=1 -f supabase/tests/finish-uno-session.sql
-- One transaction, rolled back at the end. Any failed assertion raises and exits non-zero. Run against a fully
-- migrated database (supabase db reset, or every migration applied in order).
--
-- Cases: a normal finish applies the whole payload atomically; a repeat is `already_finished`, awards nothing
-- again and only completes the games flip; a stale version is `lost` and changes nothing; malformed payloads are
-- `invalid` and change nothing; a finish names its round (a rematch / an extended time limit is `lost`); a game that
-- is waiting cannot be finished and a game ended otherwise takes only the bare finalization; a gameplay finish cannot
-- publish a departure marker; apply_uno_move (6am-6xm): the claim, hands, stats, spectators and the next deadline commit together,
-- a stale / finished / not-active game is `lost` or `invalid` and writes nothing, malformed payloads are `invalid`, a move never
-- finishes the round or changes the rotation or the departure markers; NULL arguments raise; privileges (anon / authenticated denied, service_role allowed).
-- The concurrent double finish is in finish-session-locks.sh.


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
  -- Seats are inserted while the game is `waiting` and the game is activated AFTERWARDS, the order a real room goes through (the lobby
  -- is filled, then Start activates it); the fixture does not rely on how the join trigger treats a seat added to an active round.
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
  v_out := public.finish_uno_session('GU3', v_v, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(31)::text, 'points', 500), null);
  perform pg_temp.assert_eq('3 status', v_out->>'status', 'already_finished');
  perform pg_temp.assert_eq('3 flip completed', v_out->>'games_flipped', 'true');
  perform pg_temp.assert_eq('3 game finished', (pg_temp.g('GU3')).status, 'finished');
  perform pg_temp.assert_eq('3 no points awarded on already_finished', (pg_temp.g('GU3')).uno_series_scores, '{}'::jsonb);
  perform pg_temp.assert_eq('3 marker written', (pg_temp.g('GU3')).finish_bookkeeping is not null, true);
  -- the caller binds its bookkeeping to the finish it committed: the answer names that finish's instant
  perform pg_temp.assert_eq('3 the answer names the committed finish',
    ((v_out->>'finished_at')::timestamptz = (pg_temp.g('GU3')).finished_at,
     (v_out->>'finished_at')::timestamptz = ((pg_temp.g('GU3')).finish_bookkeeping->>'finished_at')::timestamptz)::text, '(t,t)');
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
    jsonb_build_object('winner_id', pg_temp.pid(41)::text, 'points', 10), array[pg_temp.pid(42)]);
  perform pg_temp.assert_eq('4 status', v_out->>'status', 'lost');
  perform pg_temp.assert_eq('4 phase', (pg_temp.sess('GU4')).phase, 'playing');
  perform pg_temp.assert_eq('4 message', (pg_temp.sess('GU4')).status_message, 'playing');
  perform pg_temp.assert_eq('4 hand', pg_temp.hand('GU4', 4, 1), '[{"id":"a1"}]'::jsonb);
  perform pg_temp.assert_eq('4 points', (pg_temp.g('GU4')).uno_series_scores, '{}'::jsonb);
  perform pg_temp.assert_eq('4 spectator', (select spectator from public.players where id = pg_temp.pid(42)), false);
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
  insert into public.players (id, game_id, name) values ('abcdef00-0000-0000-0000-0000000000ab', 'GU5N', 'Hex');
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('GU5N', 'abcdef00-0000-0000-0000-0000000000ab', '[]', 9);
  update public.games set uno_series_scores = jsonb_build_object('abcdef00-0000-0000-0000-0000000000ab', 10) where id = 'GU5N';
  perform pg_temp.assert_eq('5n uppercase winner spelling', public.finish_uno_session('GU5N', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', 'ABCDEF00-0000-0000-0000-0000000000AB', 'points', 5))->>'status', 'finished');
  perform pg_temp.assert_eq('5n one key, accumulated', (select uno_series_scores from public.games where id = 'GU5N'),
    jsonb_build_object('abcdef00-0000-0000-0000-0000000000ab', 15));
end $$;

-- 6. Reaching the series target records the series winner; a finish removes nobody (no seat, no hand) and writes the plain marker.
do $$
declare
  v_v timestamptz := pg_temp.mk('GU6', 6, true);
  v_out jsonb;
begin
  update public.games set uno_series_scores = jsonb_build_object(pg_temp.pid(61)::text, 80) where id = 'GU6';
  v_out := public.finish_uno_session('GU6', v_v, '{"status_message":"A wins"}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(61)::text, 'points', 30));
  perform pg_temp.assert_eq('6 status', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('6 total', (pg_temp.g('GU6')).uno_series_scores->>(pg_temp.pid(61)::text), '110');
  perform pg_temp.assert_eq('6 series winner', (pg_temp.g('GU6')).uno_series_winner_id, pg_temp.pid(61)::text);
  perform pg_temp.assert_eq('6 every seat is kept', (select count(*) from public.players where game_id = 'GU6'), 3::bigint);
  perform pg_temp.assert_eq('6 every hand is kept', (select count(*) from public.uno_player_hands where game_id = 'GU6'), 3::bigint);
  perform pg_temp.assert_eq('6 the marker is the plain one owed by this finish', (pg_temp.g('GU6')).finish_bookkeeping - 'finished_at', '{"attempts": 0}'::jsonb);
  perform pg_temp.assert_eq('6 the version moved on (the bump trigger)', (pg_temp.sess('GU6')).updated_at > v_v, true);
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
-- 6b. An already finished round re-awards nothing and rewrites nothing, whatever the call carries.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUA', 0, true);
  v_out jsonb;
begin
  update public.uno_sessions set phase = 'finished' where game_id = 'GUA';
  v_out := public.finish_uno_session('GUA', v_v, '{"status_message":"again"}'::jsonb,
    '[{"player_id":"00000000-0000-0000-0000-000000000002","cards":[]}]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(1)::text, 'points', 500), array[pg_temp.pid(2)]);
  perform pg_temp.assert_eq('6b status', v_out->>'status', 'already_finished');
  perform pg_temp.assert_eq('6b every seat kept in the published result', (select count(*) from public.players where game_id = 'GUA'), 3::bigint);
  perform pg_temp.assert_eq('6b hand kept', (select count(*) from public.uno_player_hands where player_id = pg_temp.pid(2) and cards <> '[]'), 1::bigint);
  perform pg_temp.assert_eq('6b spectator flag not written', (select spectator from public.players where id = pg_temp.pid(2)), false);
  perform pg_temp.assert_eq('6b session not rewritten', (pg_temp.sess('GUA')).status_message, 'playing');
  perform pg_temp.assert_eq('6b no points', (pg_temp.g('GUA')).uno_series_scores, '{}'::jsonb);
end $$;

-- 6b2. A payload a live session would reject as `invalid/direction` cannot publish an already-finished repair either: the game stays active
-- (no flip, no bookkeeping marker); the same repair with a valid / empty patch still publishes.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUY', 44, false);
begin
  update public.uno_sessions set phase = 'finished' where game_id = 'GUY';
  perform pg_temp.assert_eq('6b2 bad direction on a finished session', public.finish_uno_session('GUY', v_v, '{"direction":0}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6b2 not published', ((pg_temp.g('GUY')).status, (pg_temp.g('GUY')).finish_bookkeeping)::text, '(active,)');
  perform pg_temp.assert_eq('6b2 empty patch repairs', public.finish_uno_session('GUY', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'already_finished');
  perform pg_temp.assert_eq('6b2 published', (pg_temp.g('GUY')).status, 'finished');
end $$;

-- 6b3. A malformed spectator list (NULL element, repeated id, 2-d) cannot publish an already-finished repair either: it is shape-checked
-- before the repair and reads no table. A valid list (even one naming a seat that is gone) leaves the repair independent of old player rows.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUY3', 46, false);
begin
  update public.uno_sessions set phase = 'finished' where game_id = 'GUY3';
  perform pg_temp.assert_eq('6b3 null spectator', public.finish_uno_session('GUY3', v_v, '{}'::jsonb, '[]'::jsonb, null, array[null]::uuid[])->>'status', 'invalid');
  perform pg_temp.assert_eq('6b3 repeated spectator', public.finish_uno_session('GUY3', v_v, '{}'::jsonb, '[]'::jsonb, null, array[pg_temp.pid(461), pg_temp.pid(461)])->>'status', 'invalid');
  perform pg_temp.assert_eq('6b3 2-d spectators', public.finish_uno_session('GUY3', v_v, '{}'::jsonb, '[]'::jsonb, null, array[[pg_temp.pid(461)], [pg_temp.pid(462)]]::uuid[])->>'status', 'invalid');
  perform pg_temp.assert_eq('6b3 not published', ((pg_temp.g('GUY3')).status, (pg_temp.g('GUY3')).finish_bookkeeping)::text, '(active,)');
  -- a well-formed list naming a seat that no longer exists still repairs (membership is checked only where flags are written)
  perform pg_temp.assert_eq('6b3 valid list repairs', public.finish_uno_session('GUY3', v_v, '{}'::jsonb, '[]'::jsonb, null, array[pg_temp.pid(999)])->>'status', 'already_finished');
  perform pg_temp.assert_eq('6b3 published', (pg_temp.g('GUY3')).status, 'finished');
end $$;

-- 6c. Payload identity hardening: a JSON null / non-string / duplicated / foreign player id is invalid and writes nothing.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUB', 12, true);
  v_other timestamptz := pg_temp.mk('GUC', 11, false);
  v_zero timestamptz := pg_temp.mk('GUZ', 43, true);
begin
  -- player 121 holds NON-EMPTY stats: the rejected duplicate payload would overwrite them with {} if it were applied
  update public.uno_player_hands set stats = '{"uno_hs_knockouts": 3}'::jsonb where game_id = 'GUB' and player_id = pg_temp.pid(121);
  perform pg_temp.assert_eq('6c null player id', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[{"player_id":null,"cards":[]}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c numeric player id', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[{"player_id":5,"cards":[]}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c duplicate player id', public.finish_uno_session('GUB', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(121), 'cards', '[]'::jsonb), jsonb_build_object('player_id', pg_temp.pid(121), 'stats', '{}'::jsonb)))->>'status', 'invalid');
  -- a player id with hex letters, so its lower- and upper-case spellings really differ as text
  insert into public.players (id, game_id, name) values ('abcdef00-0000-0000-0000-00000000abcd', 'GUB', 'Hex');
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('GUB', 'abcdef00-0000-0000-0000-00000000abcd', '[]', 9);
  perform pg_temp.assert_eq('6c duplicate player id, mixed case', public.finish_uno_session('GUB', v_v, '{}'::jsonb,
    '[{"player_id":"abcdef00-0000-0000-0000-00000000abcd","cards":[]},{"player_id":"ABCDEF00-0000-0000-0000-00000000ABCD","stats":{}}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series without points', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(121)::text))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series without winner', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, '{"points":1}'::jsonb)->>'status', 'invalid');
  -- zero points are valid even when the award APPLIES (scoring on): a separate scoring-on fixture, the stored entry is a zero total
  perform pg_temp.assert_eq('6c series with zero points is valid (scoring on)', public.finish_uno_session('GUZ', v_zero, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(431)::text, 'points', 0))->>'status', 'finished');
  perform pg_temp.assert_eq('6c zero points stored', (pg_temp.g('GUZ')).uno_series_scores, jsonb_build_object(pg_temp.pid(431)::text, 0));
  perform pg_temp.assert_eq('6c player of another game', public.finish_uno_session('GUB', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'cards', '[]'::jsonb)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series winner of another game', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(111)::text, 'points', 1))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series winner not a string', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, '{"winner_id":7,"points":1}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c series points not a number', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(121)::text, 'points', '5'))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c null spectator', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, null, array[null]::uuid[])->>'status', 'invalid');
  perform pg_temp.assert_eq('6c spectator of another game', public.finish_uno_session('GUB', v_v, '{}'::jsonb, '[]'::jsonb, null, array[pg_temp.pid(111)])->>'status', 'invalid');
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
  perform pg_temp.assert_eq('6d other round (started_at)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null,
    '{"session_started_at":"2026-01-01T00:00:00Z"}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d other round (sessions_played)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null,
    '{"sessions_played":2}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d round mismatch is flagged as such', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"sessions_played":2}'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6d round shape', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"x":1}'::jsonb)->>'status', 'invalid');
  -- malformed fields are `invalid` (never a cast error); a valid value naming another round / limit stays `lost`
  perform pg_temp.assert_eq('6d text sessions_played', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"sessions_played":"bad"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d fractional sessions_played', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"sessions_played":1.5}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d huge sessions_played', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"sessions_played":99999999999}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d unparsable started_at', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"session_started_at":"not a date"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d numeric started_at', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"session_started_at":5}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d text duration', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"game_duration_seconds":"x"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d explicit null is compared (game has a value)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"sessions_played":null}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d older time limit (extension happened)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"game_duration_seconds":60}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d older time limit reason', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '{"game_duration_seconds":60}'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6d finish: bad patch value', public.finish_uno_session('GUD', v_v, '{"winner_player_id":"not-a-uuid"}'::jsonb, '[]'::jsonb, null, null,
    '{"sessions_played":3,"session_started_at":"2026-02-01T00:00:00Z","game_duration_seconds":120}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d finish: 2-d spectators (distinct, seated: only the dimension check can reject)', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null,
    array[[pg_temp.pid(131)], [pg_temp.pid(132)]]::uuid[],
    '{"sessions_played":3,"session_started_at":"2026-02-01T00:00:00Z","game_duration_seconds":120}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d nothing written', (pg_temp.sess('GUD')).phase, 'playing');
  -- the round check also guards the already-finished branch
  update public.uno_sessions set phase = 'finished' where game_id = 'GUD';
  perform pg_temp.assert_eq('6d already finished but another round', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null,
    '{"sessions_played":2}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d game untouched', (pg_temp.g('GUD')).status, 'active');
  -- matching round: finishes (here: repairs the flip)
  perform pg_temp.assert_eq('6d matching round', public.finish_uno_session('GUD', v_v, '{}'::jsonb, '[]'::jsonb, null, null,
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


-- 6e3. A gameplay finish cannot publish a departure marker (only the departure functions of a later layer write one).
do $$
declare
  v_v timestamptz := pg_temp.mk('GXE3', 67, false);
  v_out jsonb;
begin
  v_out := public.finish_uno_session('GXE3', v_v,
    jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(672)::text), 'status_message', 'x'), '[]'::jsonb);
  perform pg_temp.assert_eq('6e3 a marker is invalid', (v_out->>'status', v_out->>'reason')::text, '(invalid,departures_changed)');
  perform pg_temp.assert_eq('6e3 nothing written', ((pg_temp.sess('GXE3')).phase, (pg_temp.sess('GXE3')).updated_at = v_v, (pg_temp.sess('GXE3')).left_player_ids)::text, '(playing,t,[])');
  -- a locked marker cannot be dropped either
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(671)::text) where game_id = 'GXE3';
  v_v := (pg_temp.sess('GXE3')).updated_at;
  v_out := public.finish_uno_session('GXE3', v_v, jsonb_build_object('left_player_ids', '[]'::jsonb), '[]'::jsonb);
  perform pg_temp.assert_eq('6e3 a dropped marker is invalid', (v_out->>'status', v_out->>'reason')::text, '(invalid,departures_changed)');
  -- control: an omitted marker list, and an unchanged one, are ordinary
  perform pg_temp.assert_eq('6e3 control: unchanged list', public.finish_uno_session('GXE3', v_v,
    jsonb_build_object('left_player_ids', (pg_temp.sess('GXE3')).left_player_ids, 'status_message', 'ok'), '[]'::jsonb)->>'status', 'finished');
  perform pg_temp.assert_eq('6e3 control: the locked marker is still there', (pg_temp.sess('GXE3')).left_player_ids, jsonb_build_array(pg_temp.pid(671)::text));
end $$;

-- 6f. A Team-Up forfeit finish (the session is paused on the teammate's decision) lands like any finish: the forfeit patch only names
-- the winner and the message, the deciding seat is not removed and the departure markers stay as locked.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXF1', 68, false);
  v_out jsonb;
begin
  update public.uno_sessions set phase = 'team_leave_decision', team_decider_id = pg_temp.pid(681),
    left_player_ids = jsonb_build_array(pg_temp.pid(683)::text), turn_deadline_at = null where game_id = 'GXF1';
  v_v := (pg_temp.sess('GXF1')).updated_at;
  v_out := public.finish_uno_session('GXF1', v_v,
    jsonb_build_object('team_decider_id', null, 'winner_player_id', pg_temp.pid(682), 'status_message', 'A forfeited'), '[]'::jsonb);
  perform pg_temp.assert_eq('6f forfeit: status', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('6f forfeit: finished', ((pg_temp.sess('GXF1')).phase, (pg_temp.sess('GXF1')).team_decider_id is null, (pg_temp.sess('GXF1')).winner_player_id = pg_temp.pid(682))::text, '(finished,t,t)');
  perform pg_temp.assert_eq('6f forfeit: markers as locked', (pg_temp.sess('GXF1')).left_player_ids, jsonb_build_array(pg_temp.pid(683)::text));
  perform pg_temp.assert_eq('6f forfeit: game flipped with its marker', ((pg_temp.g('GXF1')).status, (pg_temp.g('GXF1')).finish_bookkeeping is not null)::text, '(finished,t)');
  perform pg_temp.assert_eq('6f forfeit: every seat kept', (select count(*) from public.players where game_id = 'GXF1'), 3::bigint);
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
select pg_temp.assert_eq('priv anon', has_function_privilege('anon', 'public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv authenticated', has_function_privilege('authenticated', 'public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv public', has_function_privilege('public', 'public.finish_uno_session(text, timestamptz, jsonb, jsonb, jsonb, uuid[], jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv helper nulls anon', has_function_privilege('anon', 'public.session_payload_nulls_required_column(text, jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv helper shapes authenticated', has_function_privilege('authenticated', 'public.session_json_shapes_ok(text, jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv helper cards public', has_function_privilege('public', 'public.uno_cards_malformed(jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv helper shapes service_role', has_function_privilege('service_role', 'public.session_json_shapes_ok(text, jsonb)', 'execute'), true);

select pg_temp.assert_eq('priv move anon', has_function_privilege('anon', 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv move authenticated', has_function_privilege('authenticated', 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv move public', has_function_privilege('public', 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv move service_role', has_function_privilege('service_role', 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)', 'execute'), true);

select pg_temp.assert_eq('move is security definer', (select prosecdef from pg_proc where oid = 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)'::regprocedure), true);
select pg_temp.assert_eq('move pins its search_path', (select 'search_path=public, pg_temp' = any (proconfig) from pg_proc where oid = 'public.apply_uno_move(text, timestamptz, jsonb, jsonb, uuid[], boolean, boolean)'::regprocedure), true);

-- 6n2. A JSON null aimed at a NOT NULL column is `invalid` (never a raised error) in the finish and the move.
do $$
declare
  v_v timestamptz := pg_temp.mk('GUN', 34, false);
begin
  perform pg_temp.assert_eq('6n2 finish', public.finish_uno_session('GUN', v_v, '{"current_turn_index":null}'::jsonb, '[]'::jsonb)->>'reason', 'null_required_column');
  perform pg_temp.assert_eq('6n2 move', public.apply_uno_move('GUN', v_v, '{"current_turn_index":null}'::jsonb, '[]'::jsonb)->>'reason', 'null_required_column');
  perform pg_temp.assert_eq('6n2 nothing written', ((pg_temp.sess('GUN')).phase, (pg_temp.sess('GUN')).updated_at = v_v)::text, '(playing,t)');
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
-- 6r. The round payload must be an object; the result is stamped when it is PUBLISHED, not at the transaction start.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXR3', 69, false);
  v_out jsonb;
  v_t0 timestamptz;
  v_t1 timestamptz;
begin
  perform pg_temp.assert_eq('6r round array', public.finish_uno_session('GXR3', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '[]'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6r round scalar', public.finish_uno_session('GXR3', v_v, '{}'::jsonb, '[]'::jsonb, null, null, '"x"'::jsonb)->>'reason', 'round');
  -- this test runs in one transaction: a stamp from its start (before the sleep) would fail the bounds below
  perform pg_sleep(0.05);
  v_t0 := clock_timestamp();
  v_out := public.finish_uno_session('GXR3', v_v, '{}'::jsonb, '[]'::jsonb);
  v_t1 := clock_timestamp();
  perform pg_temp.assert_eq('6r finished_at is the publication time',
    (pg_temp.g('GXR3')).finished_at between v_t0 and v_t1, true);
  perform pg_temp.assert_eq('6r the marker carries the same instant', ((pg_temp.g('GXR3')).finish_bookkeeping->>'finished_at')::timestamptz, (pg_temp.g('GXR3')).finished_at);
  perform pg_temp.assert_eq('6r the call reports it', (v_out->>'finished_at')::timestamptz, (pg_temp.g('GXR3')).finished_at);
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
  perform pg_temp.assert_eq('6v nothing written', (pg_temp.sess('GXV1')).updated_at = v_v, true);
  -- a game already published by Admin End: the bare finalization reports the stored time and flips nothing
  update public.games set status = 'finished', finished_at = '2026-03-01T00:00:00Z' where id = 'GXV1';
  v_out := public.finish_uno_session('GXV1', v_v, '{}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6v no flip', (v_out->>'games_flipped')::boolean, false);
  perform pg_temp.assert_eq('6v stored publication time', (v_out->>'finished_at')::timestamptz, timestamptz '2026-03-01T00:00:00Z');
end $$;

-- 6x. A jsonb column keeps its shape; piles hold card objects; generated columns are not writable; the rotation is one-based.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXJ1', 79, false);
begin
  perform pg_temp.assert_eq('6x finish: numeric draw_pile', public.finish_uno_session('GXJ1', v_v, '{"draw_pile":3}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x finish: string discard_pile', public.finish_uno_session('GXJ1', v_v, '{"discard_pile":"x"}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x finish: array top_card', public.finish_uno_session('GXJ1', v_v, '{"top_card":[]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x finish: object left_player_ids', public.finish_uno_session('GXJ1', v_v, '{"left_player_ids":{}}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x finish: pile with a null card', public.finish_uno_session('GXJ1', v_v, '{"draw_pile":[null]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x finish: pile with a scalar card', public.finish_uno_session('GXJ1', v_v, '{"discard_pile":[1]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x finish: card without a string id', public.finish_uno_session('GXJ1', v_v, '{"draw_pile":[{"id":5}]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6x finish: generated column', public.finish_uno_session('GXJ1', v_v, '{"discard_count":3}'::jsonb, '[]'::jsonb)->>'reason', 'patch_column: discard_count');
  perform pg_temp.assert_eq('6x finish: hand card without a string id', public.finish_uno_session('GXJ1', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(791), 'cards', '[{"id":7}]'::jsonb)))->>'reason', 'hand_write');
  -- a string-form array literal may carry a [2:4] lower bound: the one-based lookups cannot read it, so it is not a rotation
  perform pg_temp.assert_eq('6x finish: rotation with a nonstandard lower bound', public.finish_uno_session('GXJ1', v_v,
    jsonb_build_object('turn_order', '[2:4]={' || pg_temp.pid(791) || ',' || pg_temp.pid(792) || ',' || pg_temp.pid(793) || '}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6x finish: a two-dimensional rotation', public.finish_uno_session('GXJ1', v_v,
    jsonb_build_object('turn_order', '{{' || pg_temp.pid(791) || '},{' || pg_temp.pid(792) || '}}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6x nothing written', (pg_temp.sess('GXJ1')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6x valid piles and an ordinary JSON rotation are accepted', public.finish_uno_session('GXJ1', v_v,
    jsonb_build_object('draw_pile', '[]'::jsonb, 'discard_pile', '[{"id":"p"}]'::jsonb, 'top_card', null,
                       'turn_order', jsonb_build_array(pg_temp.pid(791), pg_temp.pid(792), pg_temp.pid(793))), '[]'::jsonb)->>'status', 'finished');
end $$;

-- 6an. The seat that ends up on turn must hold cards in the RESULTING hands (a move cannot empty the seat it hands the turn to).
do $$
declare
  v_v timestamptz := pg_temp.mk('GUT', 41, false);
  v_out jsonb;
begin
  v_out := public.apply_uno_move('GUT', v_v, '{"current_turn_index":1}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(412), 'cards', '[]'::jsonb)));
  perform pg_temp.assert_eq('6an next seat emptied by the same move', v_out->>'reason', 'turn_seat_without_hand');
  perform pg_temp.assert_eq('6an nothing written', (pg_temp.sess('GUT')).updated_at, v_v);
  perform pg_temp.assert_eq('6an hand untouched', pg_temp.hand('GUT', 41, 2), '[{"id":"b1"}]'::jsonb);
  -- the normal case: the mover empties its own hand and the turn passes to a seat that still has cards
  v_out := public.apply_uno_move('GUT', v_v, '{"current_turn_index":1}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(411), 'cards', '[]'::jsonb)));
  perform pg_temp.assert_eq('6an passes to a seat with cards', v_out->>'status', 'applied');
end $$;

-- 6am. apply_uno_move: the session claim, the hands / stats and the spectator flag commit together.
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
  perform pg_temp.assert_eq('6am applied', v_out->>'status', 'applied');
  perform pg_temp.assert_eq('6am session', ((pg_temp.sess('GUF')).status_message, (pg_temp.sess('GUF')).current_turn_index, (pg_temp.sess('GUF')).phase)::text, '(moved,1,choose_color)');
  perform pg_temp.assert_eq('6am version advanced', (pg_temp.sess('GUF')).updated_at > v_v, true);
  perform pg_temp.assert_eq('6am hand A', pg_temp.hand('GUF', 15, 1), '[{"id":"z"}]'::jsonb);
  perform pg_temp.assert_eq('6am stats A', (select stats from public.uno_player_hands where game_id = 'GUF' and player_id = pg_temp.pid(151)), '{"k":1}'::jsonb);
  perform pg_temp.assert_eq('6am hand B untouched, stats set', (pg_temp.hand('GUF', 15, 2), (select stats from public.uno_player_hands where game_id = 'GUF' and player_id = pg_temp.pid(152)))::text, '("[{""id"": ""b1""}]","{""k"": 2}")');
  perform pg_temp.assert_eq('6am spectator', (select spectator from public.players where id = pg_temp.pid(153)), true);
  v_v2 := (pg_temp.sess('GUF')).updated_at;
  perform pg_temp.assert_eq('6am empty patch', public.apply_uno_move('GUF', v_v2, '{}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6am empty patch advances the version', (pg_temp.sess('GUF')).updated_at > v_v2, true);
  -- stale version: lost, nothing written
  perform pg_temp.assert_eq('6am stale', public.apply_uno_move('GUF', v_v, '{"status_message":"stale"}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(151), 'cards', '[]'::jsonb)))->>'status', 'lost');
  perform pg_temp.assert_eq('6am stale: nothing written', pg_temp.hand('GUF', 15, 1), '[{"id":"z"}]'::jsonb);
  -- malformed (none of these may advance the session version)
  perform set_config('t.guf_version', (pg_temp.sess('GUF')).updated_at::text, false);
  perform pg_temp.assert_eq('6am phase finished', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{"phase":"finished"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6am protected column', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{"updated_at":"2020-01-01"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6am unknown column', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{"nope":1}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6am null player id', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[{"player_id":null,"cards":[]}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6am bad key', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(151), 'owner', 'x')))->>'status', 'invalid');
  -- the uuid has a REAL hand in GUF: only the canonicalising duplicate check can reject the pair (were it spelling-sensitive, both
  -- entries would pass and the move would apply, and a missing hand would answer hand_write_missing instead)
  update public.games set status = 'waiting' where id = 'GUF';
  insert into public.players (id, game_id, name) values ('abcdef00-0000-0000-0000-00000000abce', 'GUF', 'D');
  update public.games set status = 'active' where id = 'GUF';
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('GUF', 'abcdef00-0000-0000-0000-00000000abce', '[{"id":"d1"}]', 3);
  v_out := public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb,
    '[{"player_id":"abcdef00-0000-0000-0000-00000000abce","cards":[]},{"player_id":"ABCDEF00-0000-0000-0000-00000000ABCE","stats":{}}]'::jsonb);
  perform pg_temp.assert_eq('6am duplicate (mixed case)', v_out->>'status' || '/' || coalesce(v_out->>'reason', ''), 'invalid/hand_write_duplicate');
  perform pg_temp.assert_eq('6am duplicate (mixed case): the hand was not written', (select cards from public.uno_player_hands where game_id = 'GUF' and player_id = 'abcdef00-0000-0000-0000-00000000abce'), '[{"id":"d1"}]'::jsonb);
  perform pg_temp.assert_eq('6am duplicate spectators', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb, array[pg_temp.pid(151), pg_temp.pid(151)])->>'status', 'invalid');
  perform pg_temp.assert_eq('6am null spectator', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb, array[null]::uuid[])->>'status', 'invalid');
  perform pg_temp.assert_eq('6am malformed: nothing written', pg_temp.hand('GUF', 15, 1), '[{"id":"z"}]'::jsonb);
  perform pg_temp.assert_eq('6am malformed: the version did not advance', (pg_temp.sess('GUF')).updated_at::text, current_setting('t.guf_version'));
  -- a CARDS write for a player with no hand row in THIS game (pid(111) still exists in GUC: a player of another game) is `invalid`,
  -- and nothing lands (a zero-row update would otherwise report success with half of an exchange written)
  perform pg_temp.assert_eq('6am foreign player cards write', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'cards', '[]'::jsonb)))->>'reason', 'hand_write_missing');
  perform pg_temp.assert_eq('6am foreign player: the other game''s hand is untouched', pg_temp.hand('GUC', 11, 1), '[{"id":"a1"}]'::jsonb);
  -- a patch value that cannot be converted is `invalid`, not a raised error; valid uuids and empty patches stay accepted
  perform pg_temp.assert_eq('6am bad patch value', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{"winner_player_id":"not-a-uuid"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6am valid uuid patch value', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, jsonb_build_object('winner_player_id', pg_temp.pid(151)), '[]'::jsonb)->>'status', 'applied');
  -- a multidimensional spectator array is `invalid` (never an array-dimension error), a flat valid one is accepted
  perform pg_temp.assert_eq('6am 2-d spectators (distinct, seated: only the dimension check can reject)', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb, array[[pg_temp.pid(151)], [pg_temp.pid(153)]]::uuid[])->>'status', 'invalid');
  perform pg_temp.assert_eq('6am the same ids as a flat array are accepted', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb, array[pg_temp.pid(151), pg_temp.pid(153)])->>'status', 'applied');
  -- a finished round accepts no move
  update public.uno_sessions set phase = 'finished' where game_id = 'GUF';
  perform pg_temp.assert_eq('6am finished round', public.apply_uno_move('GUF', (pg_temp.sess('GUF')).updated_at, '{}'::jsonb, '[]'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6am unknown game', public.apply_uno_move('NOPE', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  begin perform public.apply_uno_move(null, v_v, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 6am: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_uno_move('GUF', null, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 6am: null version accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_uno_move('GUF', v_v, null, '[]'::jsonb); raise exception 'FAIL 6am: null patch accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_uno_move('GUF', v_v, '{}'::jsonb, null); raise exception 'FAIL 6am: null hands accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

-- 6ao. A move is applied only to an ACTIVE game: Admin End (finished game, session still `playing`) and a waiting orphan both
--     refuse it and write nothing. The same move on an active game applies.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXO1', 61, false);
  v_before timestamptz;
begin
  update public.games set status = 'finished' where id = 'GXO1';
  perform pg_temp.assert_eq('6ao admin-ended game', public.apply_uno_move('GXO1', v_v, '{"status_message":"late"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(611), 'cards', '[]'::jsonb)))->>'status', 'lost');
  perform pg_temp.assert_eq('6ao nothing written', ((pg_temp.sess('GXO1')).updated_at = v_v, (pg_temp.sess('GXO1')).status_message, pg_temp.hand('GXO1', 61, 1))::text,
    '(t,playing,"[{""id"": ""a1""}]")');
  update public.games set status = 'waiting' where id = 'GXO1';
  perform pg_temp.assert_eq('6ao waiting orphan', public.apply_uno_move('GXO1', v_v, '{"status_message":"late"}'::jsonb, '[]'::jsonb)->>'reason', 'game_waiting');
  perform pg_temp.assert_eq('6ao waiting: nothing written', (pg_temp.sess('GXO1')).updated_at = v_v, true);
  update public.games set status = 'active' where id = 'GXO1';
  perform pg_temp.assert_eq('6ao active game applies', public.apply_uno_move('GXO1', v_v, '{"status_message":"ok"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
end $$;

-- 6as. A stats-only write can never undo the move it rides on (best-effort); a write with cards still fails loudly.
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
    raise exception 'FAIL 6as: a failed stats write of an ordinary move was swallowed';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
    perform pg_temp.assert_eq('6as the stats error reaches the caller', sqlerrm, 'stats write failed');
  end;
  perform pg_temp.assert_eq('6as the move rolled back', ((pg_temp.sess('GXS2')).updated_at = v_v, (pg_temp.sess('GXS2')).uno_called)::text, '(t,f)');
  perform pg_temp.assert_eq('6as call still applied', public.apply_uno_move('GXS2', v_v, '{"uno_called":true}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(701), 'stats', '{"k":1}'::jsonb)), null, false, true)->>'status', 'applied');
  perform pg_temp.assert_eq('6as the call landed', (pg_temp.sess('GXS2')).uno_called, true);
  -- a write that CHANGES CARDS is not best-effort: the injected error reaches the caller and the whole move rolls back
  v_cur := (pg_temp.sess('GXS2')).updated_at;
  begin
    perform public.apply_uno_move('GXS2', v_cur, '{"status_message":"moved","current_turn_index":1}'::jsonb,
      jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(701), 'cards', '[]'::jsonb, 'stats', '{"k":2}'::jsonb)), null, false, true);
    raise exception 'FAIL 6as: a failed card write was swallowed';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
    perform pg_temp.assert_eq('6as the injected error reaches the caller', sqlerrm, 'stats write failed');
  end;
  perform pg_temp.assert_eq('6as version and hand unchanged', ((pg_temp.sess('GXS2')).updated_at = v_cur, (pg_temp.sess('GXS2')).status_message,
    pg_temp.hand('GXS2', 70, 1))::text, '(t,playing,"[{""id"": ""a1""}]")');
  drop trigger boom on public.uno_player_hands;
end $$;

-- 6ap. A UNO call during a Team-Up leave pause (phase team_leave_decision, no deadline: the shape removeUnoPlayer leaves): the turn
-- index stays on a leaver's seat whose hand is deleted. A write that keeps the turn, the phase and the on-turn hand must still apply
-- and leave the pause (phase, null deadline) as it was; moves that change the turn or that hand are judged on a `playing` fixture.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXP2', 99, false);
  v_out jsonb;
begin
  delete from public.uno_player_hands where game_id = 'GXP2' and player_id = pg_temp.pid(991);
  update public.uno_sessions set phase = 'team_leave_decision', turn_deadline_at = null where game_id = 'GXP2';
  -- the pause write bumped the version: read the new one before calling
  v_v := (pg_temp.sess('GXP2')).updated_at;
  v_out := public.apply_uno_move('GXP2', v_v, '{"uno_called":true,"status_message":"called"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(992), 'stats', '{"k":1}'::jsonb)), null, false, true);
  perform pg_temp.assert_eq('6ap the call applies during the leave pause', v_out->>'status', 'applied');
  perform pg_temp.assert_eq('6ap the call landed, the pause stays paused with no deadline',
    ((pg_temp.sess('GXP2')).uno_called, (pg_temp.sess('GXP2')).phase, (pg_temp.sess('GXP2')).turn_deadline_at is null)::text,
    '(t,team_leave_decision,t)');
end $$;

do $$
declare
  v_v timestamptz := pg_temp.mk('GXP1', 96, false);
  v_dl timestamptz;
  v_out jsonb;
begin
  delete from public.uno_player_hands where game_id = 'GXP1' and player_id = pg_temp.pid(961);
  v_dl := (pg_temp.sess('GXP1')).turn_deadline_at;
  v_out := public.apply_uno_move('GXP1', v_v, '{"uno_called":true,"status_message":"called"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(962), 'stats', '{"k":1}'::jsonb)), null, false, true);
  perform pg_temp.assert_eq('6ap the call applies on a handless seat of a playing round', v_out->>'status', 'applied');
  perform pg_temp.assert_eq('6ap the call landed and the deadline is unchanged',
    ((pg_temp.sess('GXP1')).uno_called, (pg_temp.sess('GXP1')).turn_deadline_at = v_dl)::text, '(t,t)');
  -- a patch that moves the turn (and ONLY the turn: the phase stays `playing`) onto a different seat without cards is still refused,
  -- so this exercises the index-only branch of the guard; the seat is emptied for the assertion and restored after it
  update public.uno_player_hands set cards = '[]'::jsonb where game_id = 'GXP1' and player_id = pg_temp.pid(962);
  perform pg_temp.assert_eq('6ap a turn change onto a handless seat', public.apply_uno_move('GXP1', (pg_temp.sess('GXP1')).updated_at,
    '{"current_turn_index":1}'::jsonb, '[]'::jsonb)->>'reason', 'turn_seat_without_hand');
  perform pg_temp.assert_eq('6ap the refused turn change left the turn', (pg_temp.sess('GXP1')).current_turn_index, 0);
  update public.uno_player_hands set cards = '[{"id":"b1"}]'::jsonb where game_id = 'GXP1' and player_id = pg_temp.pid(962);
  perform pg_temp.assert_eq('6ap a phase change while the turn seat is handless', public.apply_uno_move('GXP1', (pg_temp.sess('GXP1')).updated_at,
    '{"phase":"choose_color"}'::jsonb, '[]'::jsonb)->>'reason', 'turn_seat_without_hand');
  -- a write that touches the on-turn seat's cards is judged on the resulting hand (here: still empty); the seat's hand ROW is gone, so
  -- the cards write is refused before that (a cards write needs a row to land on, see 6bn)
  perform pg_temp.assert_eq('6ap an empty on-turn hand written', public.apply_uno_move('GXP1', (pg_temp.sess('GXP1')).updated_at,
    '{"status_message":"x"}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(961), 'cards', '[]'::jsonb)))->>'reason', 'hand_write_missing');
  -- with the row present and emptied, the resulting-hand rule still judges it
  insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('GXP1', pg_temp.pid(961), '[]'::jsonb, 0);
  perform pg_temp.assert_eq('6ap an empty on-turn hand written (row present)', public.apply_uno_move('GXP1', (pg_temp.sess('GXP1')).updated_at,
    '{"status_message":"x"}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(961), 'cards', '[]'::jsonb)))->>'reason', 'turn_seat_without_hand');
end $$;

-- 6ar. A move cannot give the turn to a seat the same move eliminates (the seat still holds cards, so the hand check alone passes): the
-- patch is refused whether it moves the turn onto the eliminated seat or eliminates the seat the turn already stays on; a move that
-- eliminates ANOTHER seat is applied, and the standalone UNO call (turn, phase and elimination list untouched) is not affected.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXE1', 60, false);
  v_out jsonb;
begin
  v_out := public.apply_uno_move('GXE1', v_v,
    jsonb_build_object('current_turn_index', 1, 'eliminated_player_ids', jsonb_build_array(pg_temp.pid(602)::text)), '[]'::jsonb);
  perform pg_temp.assert_eq('6ar the turn moved onto a seat eliminated by the same move', v_out->>'reason', 'turn_seat_eliminated');
  perform pg_temp.assert_eq('6ar refused: the turn stayed', (pg_temp.sess('GXE1')).current_turn_index, 0);
  v_out := public.apply_uno_move('GXE1', v_v,
    jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(601)::text)), '[]'::jsonb);
  perform pg_temp.assert_eq('6ar the seat the turn stays on eliminated', v_out->>'reason', 'turn_seat_eliminated');
  perform pg_temp.assert_eq('6ar refused: nothing written', (pg_temp.sess('GXE1')).updated_at, v_v);
  -- another seat knocked out while the turn moves to a living one
  v_out := public.apply_uno_move('GXE1', v_v,
    jsonb_build_object('current_turn_index', 1, 'eliminated_player_ids', jsonb_build_array(pg_temp.pid(603)::text)), '[]'::jsonb);
  perform pg_temp.assert_eq('6ar a different seat eliminated', v_out->>'status', 'applied');
  -- the standalone call leaves turn, phase and the list alone
  v_out := public.apply_uno_move('GXE1', (pg_temp.sess('GXE1')).updated_at, '{"uno_called":true}'::jsonb, '[]'::jsonb, null, false, true);
  perform pg_temp.assert_eq('6ar the standalone call is unaffected', v_out->>'status', 'applied');
end $$;

-- 6ar2. A move cannot write an elimination list that repeats an id ([B, B] would be counted twice by a later finish); distinct and
-- empty lists stay valid, and a move that does not touch the list is never judged by it.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXE9', 62, false);
  v_out jsonb;
begin
  v_out := public.apply_uno_move('GXE9', v_v,
    jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(623)::text, pg_temp.pid(623)::text)), '[]'::jsonb);
  perform pg_temp.assert_eq('6ar2 duplicate knockout ids', v_out->>'reason', 'eliminated_duplicate');
  perform pg_temp.assert_eq('6ar2 refused: nothing written', (pg_temp.sess('GXE9')).updated_at, v_v);
  -- another spelling of a seat (uuid text without hyphens) is refused: it would slip past the turn-seat knockout check and count twice
  v_out := public.apply_uno_move('GXE9', v_v,
    jsonb_build_object('eliminated_player_ids', jsonb_build_array(replace(pg_temp.pid(623)::text, '-', '')), 'current_turn_index', 2), '[]'::jsonb);
  perform pg_temp.assert_eq('6ar2 non-canonical knockout id', v_out->>'reason', 'eliminated_ids');
  perform pg_temp.assert_eq('6ar2 non-canonical refused: nothing written', (pg_temp.sess('GXE9')).updated_at, v_v);
  v_out := public.apply_uno_move('GXE9', v_v, jsonb_build_object('eliminated_player_ids', '[]'::jsonb), '[]'::jsonb);
  perform pg_temp.assert_eq('6ar2 empty list', v_out->>'status', 'applied');
  v_out := public.apply_uno_move('GXE9', (pg_temp.sess('GXE9')).updated_at,
    jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(623)::text)), '[]'::jsonb);
  perform pg_temp.assert_eq('6ar2 one id', v_out->>'status', 'applied');
end $$;

-- 6as. A move cannot give the turn to a DEPARTED seat (left_player_ids, which a move cannot change) even when that seat still holds
-- cards (a producer working from a snapshot older than the leave). Judged like the elimination check: when the move changes the turn
-- or the phase. The standalone call (turn and phase untouched) and a move onto a seat that has not left are unaffected.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXQ1', 88, false);
  v_out jsonb;
begin
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(882)::text) where game_id = 'GXQ1';
  v_v := (pg_temp.sess('GXQ1')).updated_at;
  v_out := public.apply_uno_move('GXQ1', v_v, '{"current_turn_index":1}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6as the turn moved onto a departed seat that still holds cards', v_out->>'reason', 'turn_seat_departed');
  perform pg_temp.assert_eq('6as refused: nothing written', (pg_temp.sess('GXQ1')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6as a seat that has not left', public.apply_uno_move('GXQ1', v_v, '{"current_turn_index":2}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6as the standalone call is unaffected', public.apply_uno_move('GXQ1', (pg_temp.sess('GXQ1')).updated_at, '{"uno_called":true}'::jsonb, '[]'::jsonb, null, false, true)->>'status', 'applied');
end $$;

-- 6ba. CodeRabbit 6242418148 (migration validation): a finish with an invalid direction is `invalid` (never a CHECK violation); an
-- unknown phase on a move is `invalid`; a series total near the integer limit does not overflow; a move cannot give the turn to a seat
-- it also makes a spectator (the standalone call, which keeps the turn, is unaffected).
do $$
declare
  v_v timestamptz := pg_temp.mk('GXB1', 21, false);
  v_out jsonb;
begin
  v_out := public.finish_uno_session('GXB1', v_v, '{"direction":0}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6ba finish direction 0', v_out->>'reason', 'direction');
  perform pg_temp.assert_eq('6ba finish direction 5', public.finish_uno_session('GXB1', v_v, '{"direction":5}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6ba nothing written', ((pg_temp.sess('GXB1')).updated_at = v_v, (pg_temp.sess('GXB1')).phase, (pg_temp.g('GXB1')).status)::text, '(t,playing,active)');
  -- CodeRabbit 6243677726: an unknown colour is `invalid` (never a CHECK violation raised from the session update)
  v_out := public.finish_uno_session('GXB1', v_v, '{"required_color":"purple"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6ba finish colour purple', v_out->>'status' || '/' || (v_out->>'reason'), 'invalid/json_shape');
  perform pg_temp.assert_eq('6ba finish prev colour', public.finish_uno_session('GXB1', v_v, '{"challenge_prev_color":"x"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6ba finish colour number', public.finish_uno_session('GXB1', v_v, '{"required_color":5}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6ba colour refusals wrote nothing', ((pg_temp.sess('GXB1')).updated_at = v_v, (pg_temp.g('GXB1')).status)::text, '(t,active)');
  perform pg_temp.assert_eq('6ba finish with direction -1', public.finish_uno_session('GXB1', v_v, '{"direction":-1}'::jsonb, '[]'::jsonb)->>'status', 'finished');
end $$;
do $$
declare
  v_v timestamptz := pg_temp.mk('GXB2', 22, false);
  v_out jsonb;
begin
  v_out := public.apply_uno_move('GXB2', v_v, '{"phase":"not_a_phase"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6ba unknown phase', v_out->>'reason', 'phase');
  perform pg_temp.assert_eq('6ba unknown phase writes nothing', (pg_temp.sess('GXB2')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6ba finished stays reserved', public.apply_uno_move('GXB2', v_v, '{"phase":"finished"}'::jsonb, '[]'::jsonb)->>'reason', 'phase_finished');
  v_out := public.apply_uno_move('GXB2', v_v, '{"required_color":"purple"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6ba move colour purple', v_out->>'status' || '/' || (v_out->>'reason'), 'invalid/json_shape');
  perform pg_temp.assert_eq('6ba move prev colour', public.apply_uno_move('GXB2', v_v, '{"challenge_prev_color":"x"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6ba move colour refusals wrote nothing', (pg_temp.sess('GXB2')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6ba a supported phase', public.apply_uno_move('GXB2', v_v, '{"phase":"choose_color"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6ba an omitted phase', public.apply_uno_move('GXB2', (pg_temp.sess('GXB2')).updated_at, '{"status_message":"x"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6ba valid colours and JSON null apply', public.apply_uno_move('GXB2', (pg_temp.sess('GXB2')).updated_at,
    '{"required_color":"red","challenge_prev_color":null}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6ba the colour is stored', (pg_temp.sess('GXB2')).required_color, 'red');
  perform pg_temp.assert_eq('6ba a null colour clears it', public.apply_uno_move('GXB2', (pg_temp.sess('GXB2')).updated_at,
    '{"required_color":null}'::jsonb, '[]'::jsonb)->>'status', 'applied');
end $$;
do $$
declare
  v_v timestamptz := pg_temp.mk('GXB3', 23, true);
  v_out jsonb;
begin
  update public.games set uno_series_target = 2147483647,
    uno_series_scores = jsonb_build_object(pg_temp.pid(231)::text, 2147483640) where id = 'GXB3';
  v_out := public.finish_uno_session('GXB3', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(231)::text, 'points', 10));
  perform pg_temp.assert_eq('6ba series total past the integer limit finishes', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('6ba series total stored', ((pg_temp.g('GXB3')).uno_series_scores->>(pg_temp.pid(231)::text))::bigint, 2147483650::bigint);
  perform pg_temp.assert_eq('6ba target reached', (pg_temp.g('GXB3')).uno_series_winner_id, pg_temp.pid(231)::text);
end $$;
do $$
declare
  v_v timestamptz := pg_temp.mk('GXB4', 24, false);
  v_out jsonb;
begin
  v_out := public.apply_uno_move('GXB4', v_v, '{"current_turn_index":1}'::jsonb, '[]'::jsonb, array[pg_temp.pid(242)]);
  perform pg_temp.assert_eq('6ba the turn moved onto a seat the same move makes a spectator', v_out->>'reason', 'turn_seat_spectator');
  perform pg_temp.assert_eq('6ba refused: nothing written', ((pg_temp.sess('GXB4')).updated_at = v_v, (select spectator from public.players where id = pg_temp.pid(242)))::text, '(t,f)');
  perform pg_temp.assert_eq('6ba another seat made a spectator', public.apply_uno_move('GXB4', v_v, '{"current_turn_index":1}'::jsonb, '[]'::jsonb, array[pg_temp.pid(243)])->>'status', 'applied');
  -- CodeRabbit 6243677726: a move that KEEPS the turn on B must not list B as a spectator either
  v_out := public.apply_uno_move('GXB4', (pg_temp.sess('GXB4')).updated_at,
    '{"uno_called":true}'::jsonb, '[]'::jsonb, array[pg_temp.pid(242)], false, true);
  perform pg_temp.assert_eq('6ba a kept turn listing its own seat as a spectator', v_out->>'reason', 'turn_seat_spectator');
  perform pg_temp.assert_eq('6ba kept-turn refusal wrote nothing', (select spectator from public.players where id = pg_temp.pid(242)), false);
  perform pg_temp.assert_eq('6ba the standalone call keeps the turn (no spectator ids, as the application sends)', public.apply_uno_move('GXB4', (pg_temp.sess('GXB4')).updated_at,
    '{"uno_called":true}'::jsonb, '[]'::jsonb, null, false, true)->>'status', 'applied');
end $$;

-- 6aq. last_play_cards is an array of card objects with string ids (the web client reads c.id of every entry): a null or id-less entry is
-- rejected on both the move and the finish path; JSON null and a valid array are accepted.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXL1', 97, false);
  v_v2 timestamptz := pg_temp.mk('GXL2', 98, false);
begin
  perform pg_temp.assert_eq('6aq move: null entry', public.apply_uno_move('GXL1', v_v, '{"last_play_cards":[null,{"id":"x"}]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6aq move: entry without an id', public.apply_uno_move('GXL1', v_v, '{"last_play_cards":[{"color":"red"}]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6aq move: scalar entry', public.apply_uno_move('GXL1', v_v, '{"last_play_cards":[1]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6aq finish: null entry', public.finish_uno_session('GXL2', v_v2, '{"last_play_cards":[null]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6aq nothing written', ((pg_temp.sess('GXL1')).updated_at = v_v, (pg_temp.sess('GXL2')).updated_at = v_v2)::text, '(t,t)');
  perform pg_temp.assert_eq('6aq move: valid array', public.apply_uno_move('GXL1', v_v, '{"last_play_cards":[{"id":"x"}]}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6aq move: JSON null', public.apply_uno_move('GXL1', (pg_temp.sess('GXL1')).updated_at, '{"last_play_cards":null}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6aq move: empty array', public.apply_uno_move('GXL1', (pg_temp.sess('GXL1')).updated_at, '{"last_play_cards":[]}'::jsonb, '[]'::jsonb)->>'status', 'applied');
end $$;

-- 6dm. A move never creates or removes a departure marker (a departure writes it, never a move); an unchanged list is a normal move.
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


-- 6vm. Malformed elements of a move are `invalid` (never a raised error).
do $$
declare
  v_v timestamptz := pg_temp.mk('GXV9', 91, false);
begin
  perform pg_temp.assert_eq('6vm move: scalar element', public.apply_uno_move('GXV9', v_v, '{}'::jsonb, '[42]'::jsonb)->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6vm move: non-uuid player id', public.apply_uno_move('GXV9', v_v, '{}'::jsonb, '[{"player_id":"x"}]'::jsonb)->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6vm move: null card', public.apply_uno_move('GXV9', v_v, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(911), 'cards', '[null]'::jsonb)))->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6vm move: card without id', public.apply_uno_move('GXV9', v_v, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(911), 'cards', '[{"color":"red"}]'::jsonb)))->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6vm nothing written', (pg_temp.sess('GXV9')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6vm valid cards and empty hands', public.apply_uno_move('GXV9', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(911), 'cards', '[{"id":"z"}]'::jsonb), jsonb_build_object('player_id', pg_temp.pid(912), 'cards', '[]'::jsonb)))->>'status', 'applied');
  perform pg_temp.assert_eq('6vm move: negative index', public.apply_uno_move('GXV9', (pg_temp.sess('GXV9')).updated_at, '{"current_turn_index":-1}'::jsonb, '[]'::jsonb)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6vm move: index past the rotation', public.apply_uno_move('GXV9', (pg_temp.sess('GXV9')).updated_at, '{"current_turn_index":3}'::jsonb, '[]'::jsonb)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6vm move: direction 0', public.apply_uno_move('GXV9', (pg_temp.sess('GXV9')).updated_at, '{"direction":0}'::jsonb, '[]'::jsonb)->>'reason', 'direction');
  perform pg_temp.assert_eq('6vm move: direction 2', public.apply_uno_move('GXV9', (pg_temp.sess('GXV9')).updated_at, '{"direction":2}'::jsonb, '[]'::jsonb)->>'reason', 'direction');
  perform pg_temp.assert_eq('6vm move: direction -1 and an omitted direction are valid', public.apply_uno_move('GXV9', (pg_temp.sess('GXV9')).updated_at, '{"direction":-1}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6vm move: omitted direction keeps the value', public.apply_uno_move('GXV9', (pg_temp.sess('GXV9')).updated_at, '{"status_message":"x"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6vm direction kept', (pg_temp.sess('GXV9')).direction, (-1)::smallint);
end $$;

-- 6wm. The next turn's deadline starts under the locks at the moment the move publishes (not from a caller-computed time),
--      bounded by the wall clock around the call (now() is the transaction start and would accept an earlier stamp).
do $$
declare
  v_v timestamptz := pg_temp.mk('GXW1', 77, false);
  t0 timestamptz;
  t1 timestamptz;
  v_kept timestamptz;
begin
  update public.games set timer_seconds = 30 where id = 'GXW1';
  perform pg_sleep(0.05);
  t0 := clock_timestamp();
  perform pg_temp.assert_eq('6wm move restarts the timer', public.apply_uno_move('GXW1', v_v,
    jsonb_build_object('status_message', 'x', 'turn_deadline_at', now() - interval '1 hour'), '[]'::jsonb, null, true)->>'status', 'applied');
  t1 := clock_timestamp();
  perform pg_temp.assert_eq('6wm deadline is a whole millisecond (rounded up, never shortened)',
    date_trunc('milliseconds', (pg_temp.sess('GXW1')).turn_deadline_at) = (pg_temp.sess('GXW1')).turn_deadline_at, true);
  perform pg_temp.assert_eq('6wm deadline = publication time + 30 s', (pg_temp.sess('GXW1')).turn_deadline_at between t0 + interval '30 seconds' and t1 + interval '30 seconds 1 millisecond', true);
  v_kept := (pg_temp.sess('GXW1')).turn_deadline_at;
  perform pg_temp.assert_eq('6wm unflagged move applies', public.apply_uno_move('GXW1', (pg_temp.sess('GXW1')).updated_at, '{}'::jsonb, '[]'::jsonb, null, false)->>'status', 'applied');
  perform pg_temp.assert_eq('6wm without the flag the deadline is left exactly alone', (pg_temp.sess('GXW1')).turn_deadline_at, v_kept);
  update public.games set timer_seconds = 0 where id = 'GXW1';
  perform public.apply_uno_move('GXW1', (pg_temp.sess('GXW1')).updated_at, '{}'::jsonb, '[]'::jsonb, null, true);
  perform pg_temp.assert_eq('6wm timer 0: no deadline', (pg_temp.sess('GXW1')).turn_deadline_at is null, true);
end $$;

-- 6wn. A timed move is ONE uno_sessions row version: the new turn index and the new deadline are written by the same update
--      (realtime delivers each committed change, so a second deadline-only update would show a subscriber the new turn with the
--      previous turn's deadline). The test objects are created inside this rolled-back transaction.
create table public.t_uno_session_updates (turn_index int, deadline timestamptz);
create function public.t_log_uno_session_update() returns trigger language plpgsql as $$
begin
  insert into public.t_uno_session_updates values (new.current_turn_index, new.turn_deadline_at);
  return new;
end $$;
do $$
declare
  v_v timestamptz := pg_temp.mk('GXW2', 78, false);
  v_dead timestamptz;
begin
  update public.games set timer_seconds = 30 where id = 'GXW2';
  update public.uno_sessions set turn_deadline_at = now() - interval '1 hour' where game_id = 'GXW2';
  v_dead := (pg_temp.sess('GXW2')).turn_deadline_at;
  execute 'create trigger t_log_uno_session_update after update on public.uno_sessions for each row when (new.game_id = ''GXW2'') execute function public.t_log_uno_session_update()';
  perform pg_temp.assert_eq('6wn move applies', public.apply_uno_move('GXW2', (pg_temp.sess('GXW2')).updated_at,
    jsonb_build_object('current_turn_index', 1, 'status_message', 'x'), '[]'::jsonb, null, true)->>'status', 'applied');
  perform pg_temp.assert_eq('6wn one session row version', (select count(*)::int from public.t_uno_session_updates), 1);
  perform pg_temp.assert_eq('6wn that version has the new turn and a fresh deadline',
    (select turn_index = 1 and deadline > v_dead from public.t_uno_session_updates), true);
end $$;

-- 6xm. A jsonb column keeps its shape in a move; piles hold card objects; generated columns are not writable; the rotation is
--      one-based and a move never replaces it.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXM1', 92, false);
begin
  perform pg_temp.assert_eq('6xm move: numeric draw_pile', public.apply_uno_move('GXM1', v_v, '{"draw_pile":3}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6xm move: string discard_pile', public.apply_uno_move('GXM1', v_v, '{"discard_pile":"x"}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6xm move: array top_card', public.apply_uno_move('GXM1', v_v, '{"top_card":[]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6xm move: object left_player_ids', public.apply_uno_move('GXM1', v_v, '{"left_player_ids":{}}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6xm generated column', public.apply_uno_move('GXM1', v_v, '{"draw_count":3}'::jsonb, '[]'::jsonb)->>'reason', 'patch_column: draw_count');
  perform pg_temp.assert_eq('6xm pile with a null card', public.apply_uno_move('GXM1', v_v, '{"draw_pile":[null]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6xm discard pile with a scalar', public.apply_uno_move('GXM1', v_v, '{"discard_pile":[1]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6xm null rotation seat', public.apply_uno_move('GXM1', v_v, '{"turn_order":[null]}'::jsonb, '[]'::jsonb)->>'reason', 'turn_index');
  -- a string-form array literal may carry a [2:4] lower bound: the one-based lookups cannot read it, so it is not a rotation
  perform pg_temp.assert_eq('6xm rotation with a nonstandard lower bound', public.apply_uno_move('GXM1', v_v,
    jsonb_build_object('turn_order', '[2:4]={' || pg_temp.pid(921) || ',' || pg_temp.pid(922) || ',' || pg_temp.pid(923) || '}'), '[]'::jsonb)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6xm a two-dimensional rotation', public.apply_uno_move('GXM1', v_v,
    jsonb_build_object('turn_order', '{{' || pg_temp.pid(921) || '},{' || pg_temp.pid(922) || '}}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6xm nothing written', (pg_temp.sess('GXM1')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6xm arrays and null top_card are valid', public.apply_uno_move('GXM1', v_v, '{"draw_pile":[{"id":"p"}],"discard_pile":[],"top_card":null}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6xm an ordinary JSON rotation is fine', public.apply_uno_move('GXM1', (pg_temp.sess('GXM1')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(921), pg_temp.pid(922), pg_temp.pid(923))), '[]'::jsonb)->>'status', 'applied');
  -- a move never replaces the locked rotation: a one-element rotation naming a uuid with no seat in the game, a shortened and a
  -- reordered rotation are all refused, while the turn index (which moves within the rotation) is unaffected
  perform pg_temp.assert_eq('6xm move substitutes an unseated rotation', public.apply_uno_move('GXM1', (pg_temp.sess('GXM1')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array('00000000-0000-0000-0000-00000000dead')), '[]'::jsonb)->>'reason', 'rotation_changed');
  perform pg_temp.assert_eq('6xm move shortens the rotation', public.apply_uno_move('GXM1', (pg_temp.sess('GXM1')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(921), pg_temp.pid(922))), '[]'::jsonb)->>'reason', 'rotation_changed');
  perform pg_temp.assert_eq('6xm move reorders the rotation', public.apply_uno_move('GXM1', (pg_temp.sess('GXM1')).updated_at,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(922), pg_temp.pid(921), pg_temp.pid(923))), '[]'::jsonb)->>'reason', 'rotation_changed');
  perform pg_temp.assert_eq('6xm the refused moves changed nothing', (pg_temp.sess('GXM1')).turn_order,
    array[pg_temp.pid(921), pg_temp.pid(922), pg_temp.pid(923)]);
  perform pg_temp.assert_eq('6xm the turn index still advances within the rotation', public.apply_uno_move('GXM1', (pg_temp.sess('GXM1')).updated_at,
    '{"current_turn_index":2}'::jsonb, '[]'::jsonb)->>'status', 'applied');
end $$;

-- 6xf. Validation precedes EVERY write: an `invalid` answer from any late check (hand write, duplicate hand write, series,
--      spectators, departures) leaves the session row byte-identical (version, phase, turn fields, patched columns) and the game
--      unflipped, even though the call carries a valid session patch (the plpgsql function does not roll back on a return).
--      A successful finish is exactly ONE uno_sessions row version carrying phase 'finished' and the cleared deadline.
create table public.t_uno_finish_updates (phase text, deadline timestamptz);
create function public.t_log_uno_finish_update() returns trigger language plpgsql as $$
begin
  insert into public.t_uno_finish_updates values (new.phase, new.turn_deadline_at);
  return new;
end $$;
do $$
declare
  v_v timestamptz := pg_temp.mk('GXZ1', 94, true);
  v_before text;
  v_patch jsonb := '{"status_message":"partial","current_turn_index":1}'::jsonb;
  v_ok_hand jsonb := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(941), 'cards', '[]'::jsonb));
  v_out jsonb;
begin
  v_before := (pg_temp.sess('GXZ1'))::text;
  v_out := public.finish_uno_session('GXZ1', v_v, v_patch, '[{"player_id":"00000000-0000-0000-0000-000000000941","owner":"x"}]'::jsonb);
  perform pg_temp.assert_eq('6xf hand_write', v_out->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6xf hand_write: session untouched', (pg_temp.sess('GXZ1'))::text, v_before);
  perform pg_temp.assert_eq('6xf hand_write: game unflipped', (pg_temp.g('GXZ1')).status, 'active');

  v_out := public.finish_uno_session('GXZ1', v_v, v_patch, v_ok_hand || v_ok_hand);
  perform pg_temp.assert_eq('6xf hand_write_duplicate', v_out->>'reason', 'hand_write_duplicate');
  perform pg_temp.assert_eq('6xf hand_write_duplicate: session untouched', (pg_temp.sess('GXZ1'))::text, v_before);
  perform pg_temp.assert_eq('6xf hand_write_duplicate: game unflipped', (pg_temp.g('GXZ1')).status, 'active');
  perform pg_temp.assert_eq('6xf hand_write_duplicate: hand untouched', pg_temp.hand('GXZ1', 94, 1), '[{"id":"a1"}]'::jsonb);

  v_out := public.finish_uno_session('GXZ1', v_v, v_patch, v_ok_hand, '{"winner_id":"00000000-0000-0000-0000-00000000dead","points":5}'::jsonb);
  perform pg_temp.assert_eq('6xf series', v_out->>'reason', 'series');
  perform pg_temp.assert_eq('6xf series: session untouched', (pg_temp.sess('GXZ1'))::text, v_before);
  perform pg_temp.assert_eq('6xf series: game unflipped', (pg_temp.g('GXZ1')).status, 'active');
  perform pg_temp.assert_eq('6xf series: hand untouched', pg_temp.hand('GXZ1', 94, 1), '[{"id":"a1"}]'::jsonb);

  v_out := public.finish_uno_session('GXZ1', v_v, v_patch, v_ok_hand, null, array['00000000-0000-0000-0000-00000000dead'::uuid]);
  perform pg_temp.assert_eq('6xf spectators', v_out->>'reason', 'spectators');
  perform pg_temp.assert_eq('6xf spectators: session untouched', (pg_temp.sess('GXZ1'))::text, v_before);
  perform pg_temp.assert_eq('6xf spectators: game unflipped', (pg_temp.g('GXZ1')).status, 'active');
  perform pg_temp.assert_eq('6xf spectators: hand untouched', pg_temp.hand('GXZ1', 94, 1), '[{"id":"a1"}]'::jsonb);

  v_out := public.finish_uno_session('GXZ1', v_v, v_patch || jsonb_build_object('left_player_ids', jsonb_build_array(pg_temp.pid(942)::text)), v_ok_hand);
  perform pg_temp.assert_eq('6xf departures_changed', v_out->>'reason', 'departures_changed');
  perform pg_temp.assert_eq('6xf departures_changed: session untouched', (pg_temp.sess('GXZ1'))::text, v_before);
  perform pg_temp.assert_eq('6xf departures_changed: game unflipped', (pg_temp.g('GXZ1')).status, 'active');
  perform pg_temp.assert_eq('6xf departures_changed: hand untouched', pg_temp.hand('GXZ1', 94, 1), '[{"id":"a1"}]'::jsonb);
end $$;
do $$
declare
  v_v timestamptz := pg_temp.mk('GXZ2', 95, false);
begin
  execute 'create trigger t_log_uno_finish_update after update on public.uno_sessions for each row when (new.game_id = ''GXZ2'') execute function public.t_log_uno_finish_update()';
  perform pg_temp.assert_eq('6xf successful finish', public.finish_uno_session('GXZ2', v_v,
    '{"status_message":"done","current_turn_index":1}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(951), 'cards', '[]'::jsonb)))->>'status', 'finished');
  perform pg_temp.assert_eq('6xf exactly one session row version', (select count(*)::int from public.t_uno_finish_updates), 1);
  perform pg_temp.assert_eq('6xf that version is already finished with the deadline cleared',
    (select phase = 'finished' and deadline is null from public.t_uno_finish_updates), true);
end $$;

-- 6bb. CodeRabbit 6247492737 (migration validation): pending_wild / draw_penalty_kind outside their CHECK sets and a winner from
-- ANOTHER game are `invalid` (never a CHECK violation, never a foreign winner published); omitted keys, JSON null, a draw and the
-- supported Classic and No Mercy values stay valid.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXC1', 31, false);
  v_other timestamptz := pg_temp.mk('GXC2', 32, false);
  v_out jsonb;
begin
  v_out := public.finish_uno_session('GXC1', v_v, '{"pending_wild":"bogus"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6bb finish pending_wild bogus', v_out->>'status' || '/' || (v_out->>'reason'), 'invalid/json_shape');
  perform pg_temp.assert_eq('6bb finish draw_penalty_kind bogus', public.finish_uno_session('GXC1', v_v, '{"draw_penalty_kind":"draw99"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6bb finish pending_wild number', public.finish_uno_session('GXC1', v_v, '{"pending_wild":7}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  v_out := public.apply_uno_move('GXC1', v_v, '{"pending_wild":"bogus"}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6bb move pending_wild bogus', v_out->>'status' || '/' || (v_out->>'reason'), 'invalid/json_shape');
  perform pg_temp.assert_eq('6bb move draw_penalty_kind bogus', public.apply_uno_move('GXC1', v_v, '{"draw_penalty_kind":"x"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6bb refusals wrote nothing', ((pg_temp.sess('GXC1')).updated_at = v_v, (pg_temp.g('GXC1')).status)::text, '(t,active)');
  perform pg_temp.assert_eq('6bb supported values apply', public.apply_uno_move('GXC1', v_v,
    '{"pending_wild":"wild_color_roulette","draw_penalty_kind":"draw10"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6bb values stored', ((pg_temp.sess('GXC1')).pending_wild, (pg_temp.sess('GXC1')).draw_penalty_kind)::text, '(wild_color_roulette,draw10)');
  perform pg_temp.assert_eq('6bb JSON null clears them', public.apply_uno_move('GXC1', (pg_temp.sess('GXC1')).updated_at,
    '{"pending_wild":null,"draw_penalty_kind":null}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  v_v := (pg_temp.sess('GXC1')).updated_at;

  -- a winner from another game
  v_out := public.finish_uno_session('GXC1', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(321)), '[]'::jsonb);
  perform pg_temp.assert_eq('6bb foreign winner', v_out->>'status' || '/' || (v_out->>'reason'), 'invalid/winner');
  perform pg_temp.assert_eq('6bb foreign winner wrote nothing', ((pg_temp.sess('GXC1')).updated_at = v_v, (pg_temp.sess('GXC1')).winner_player_id is null, (pg_temp.g('GXC1')).status)::text, '(t,t,active)');
  -- an omitted winner and an explicit null (a draw) finish
  perform pg_temp.assert_eq('6bb explicit null winner (a draw)', public.finish_uno_session('GXC1', v_v, '{"winner_player_id":null}'::jsonb, '[]'::jsonb)->>'status', 'finished');
  perform pg_temp.assert_eq('6bb omitted winner', public.finish_uno_session('GXC2', v_other, '{"status_message":"x"}'::jsonb, '[]'::jsonb)->>'status', 'finished');
end $$;

-- 6bc. CodeRabbit 6250703661: apply_uno_move answers `invalid/winner` (never raises the foreign-key violation) for a well-formed winner
-- uuid that names no player, or a player of another game; omitted, explicit null and a seat of this game stay valid. A seat that is
-- ALREADY a stored spectator is not judged by the move (dev behaviour; the seat-eligibility edge cases belong to the U3 slice).
do $$
declare
  v_v timestamptz := pg_temp.mk('GXC3', 80, false);
  v_other timestamptz := pg_temp.mk('GXC4', 81, false);
  v_out jsonb;
begin
  v_out := public.apply_uno_move('GXC3', v_v, jsonb_build_object('winner_player_id', '00000000-0000-0000-0000-0000000000ee'), '[]'::jsonb);
  perform pg_temp.assert_eq('6bc nonexistent winner', v_out->>'status' || '/' || coalesce(v_out->>'reason', ''), 'invalid/winner');
  v_out := public.apply_uno_move('GXC3', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(811)), '[]'::jsonb);
  perform pg_temp.assert_eq('6bc other game winner', v_out->>'status' || '/' || coalesce(v_out->>'reason', ''), 'invalid/winner');
  perform pg_temp.assert_eq('6bc refusals wrote nothing', (pg_temp.sess('GXC3')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6bc explicit null winner', public.apply_uno_move('GXC3', v_v, '{"winner_player_id":null}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6bc omitted winner', public.apply_uno_move('GXC3', (pg_temp.sess('GXC3')).updated_at, '{"status_message":"x"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6bc own game winner', public.apply_uno_move('GXC3', (pg_temp.sess('GXC3')).updated_at, jsonb_build_object('winner_player_id', pg_temp.pid(801)), '[]'::jsonb)->>'status', 'applied');

  -- a STORED spectator (switched to watching / a Team-Up leave pause) is not judged by the move: spectator / seat-eligibility edge
  -- cases stay at dev behaviour (U3 slice), so a handoff to such a seat and a stats-only call both apply
  update public.players set spectator = true where id = pg_temp.pid(812);
  v_v := (pg_temp.sess('GXC4')).updated_at;
  perform pg_temp.assert_eq('6bc handoff to a stored spectator is not refused (dev behaviour)', public.apply_uno_move('GXC4', v_v, '{"current_turn_index":1}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6bc stats-only call keeps the turn', public.apply_uno_move('GXC4', (pg_temp.sess('GXC4')).updated_at, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(812), 'stats', '{"k":1}'::jsonb)))->>'status', 'applied');
end $$;

-- 6bd. CodeRabbit 6252908195: uno_pending_player / wd4_player_id naming a well-formed uuid that is no player, or a player of ANOTHER game,
-- are `invalid/player_ref` in BOTH functions (never the foreign-key violation raised from the session update), checked before anything
-- is written; an omitted key, an explicit null and a player of this game stay valid.
do $$
declare
  v_a timestamptz := pg_temp.mk('GXN1', 82, false);
  v_b timestamptz := pg_temp.mk('GXN2', 83, false);
  v_f text;
  v_ghost text := '00000000-0000-0000-0000-0000000000ee';
  v_out jsonb;
begin
  foreach v_f in array array['uno_pending_player', 'wd4_player_id'] loop
    v_out := public.apply_uno_move('GXN1', v_a, jsonb_build_object(v_f, v_ghost), '[]'::jsonb);
    perform pg_temp.assert_eq('6bd move ' || v_f || ' nonexistent', v_out->>'status' || '/' || coalesce(v_out->>'reason', ''), 'invalid/player_ref');
    v_out := public.apply_uno_move('GXN1', v_a, jsonb_build_object(v_f, pg_temp.pid(831)), '[]'::jsonb);
    perform pg_temp.assert_eq('6bd move ' || v_f || ' other game', v_out->>'status' || '/' || coalesce(v_out->>'reason', ''), 'invalid/player_ref');
    v_out := public.finish_uno_session('GXN1', v_a, jsonb_build_object(v_f, v_ghost), '[]'::jsonb);
    perform pg_temp.assert_eq('6bd finish ' || v_f || ' nonexistent', v_out->>'status' || '/' || coalesce(v_out->>'reason', ''), 'invalid/player_ref');
    v_out := public.finish_uno_session('GXN1', v_a, jsonb_build_object(v_f, pg_temp.pid(831)), '[]'::jsonb);
    perform pg_temp.assert_eq('6bd finish ' || v_f || ' other game', v_out->>'status' || '/' || coalesce(v_out->>'reason', ''), 'invalid/player_ref');
  end loop;
  perform pg_temp.assert_eq('6bd refusals wrote nothing', ((pg_temp.sess('GXN1')).updated_at = v_a, (pg_temp.g('GXN1')).status)::text, '(t,active)');
  -- valid: same-game reference, explicit null, omitted key
  perform pg_temp.assert_eq('6bd move same-game refs', public.apply_uno_move('GXN1', v_a,
    jsonb_build_object('uno_pending_player', pg_temp.pid(821), 'wd4_player_id', pg_temp.pid(822)), '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6bd move stored', ((pg_temp.sess('GXN1')).uno_pending_player, (pg_temp.sess('GXN1')).wd4_player_id)::text,
    '(' || pg_temp.pid(821) || ',' || pg_temp.pid(822) || ')');
  perform pg_temp.assert_eq('6bd move omitted keys keep them', public.apply_uno_move('GXN1', (pg_temp.sess('GXN1')).updated_at, '{"status_message":"x"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6bd omitted kept', (pg_temp.sess('GXN1')).uno_pending_player, pg_temp.pid(821));
  perform pg_temp.assert_eq('6bd move explicit nulls', public.apply_uno_move('GXN1', (pg_temp.sess('GXN1')).updated_at,
    '{"uno_pending_player":null,"wd4_player_id":null}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6bd nulls stored', ((pg_temp.sess('GXN1')).uno_pending_player is null, (pg_temp.sess('GXN1')).wd4_player_id is null)::text, '(t,t)');
  perform pg_temp.assert_eq('6bd finish same-game ref', public.finish_uno_session('GXN1', (pg_temp.sess('GXN1')).updated_at,
    jsonb_build_object('uno_pending_player', pg_temp.pid(823)), '[]'::jsonb)->>'status', 'finished');
  perform pg_temp.assert_eq('6bd finish explicit null', public.finish_uno_session('GXN2', v_b, '{"wd4_player_id":null}'::jsonb, '[]'::jsonb)->>'status', 'finished');
end $$;

-- 6bn. CodeRabbit 6257168109. (a) A CARDS write never lands on a departed seat (a Team-Up leave records the departure before it deletes
-- the hand: a swap would write the mover's cards into a row about to vanish) nor on a missing row (absent entirely, not merely in another
-- game); a seat that has not left is unaffected. A STATS-ONLY write is still accepted for a departed seat and for a player whose hand
-- row is gone (a penalty setter's counters ride a forced draw), and the draw's own required hand write lands.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXT1', 25, false);
  v_out jsonb;
  v_cards jsonb := '[{"id":"s1"}]'::jsonb;
begin
  update public.uno_sessions set left_player_ids = jsonb_build_array(pg_temp.pid(252)::text) where game_id = 'GXT1';
  v_v := (pg_temp.sess('GXT1')).updated_at;
  -- a swap of seats 1 and 2 where seat 2 has departed (its hand row is still there)
  v_out := public.apply_uno_move('GXT1', v_v, '{}'::jsonb, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(251), 'cards', '[{"id":"b1"}]'::jsonb),
    jsonb_build_object('player_id', pg_temp.pid(252), 'cards', '[{"id":"a1"}]'::jsonb)));
  perform pg_temp.assert_eq('6bn cards write to a departed seat', v_out->>'reason', 'hand_write_departed');
  perform pg_temp.assert_eq('6bn departed: the mover keeps its cards', pg_temp.hand('GXT1', 25, 1), '[{"id":"a1"}]'::jsonb);
  perform pg_temp.assert_eq('6bn departed: nothing written', (pg_temp.sess('GXT1')).updated_at = v_v, true);
  -- the departed seat's hand row is gone (the leave's delete landed): an absent player, distinct from another game's player
  delete from public.uno_player_hands where game_id = 'GXT1' and player_id = pg_temp.pid(253);
  -- ... and the player row itself (the leave removed the player): a stats-only credit must not depend on the seat still existing
  delete from public.players where game_id = 'GXT1' and id = pg_temp.pid(253);
  v_out := public.apply_uno_move('GXT1', v_v, '{}'::jsonb, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(251), 'cards', '[{"id":"c1"}]'::jsonb),
    jsonb_build_object('player_id', pg_temp.pid(253), 'cards', '[{"id":"a1"}]'::jsonb)));
  perform pg_temp.assert_eq('6bn cards write to an absent hand row', v_out->>'reason', 'hand_write_missing');
  perform pg_temp.assert_eq('6bn absent: the mover keeps its cards (no half exchange)', pg_temp.hand('GXT1', 25, 1), '[{"id":"a1"}]'::jsonb);
  -- stats-only writes for the departed seat and for the deleted player are fine, and the forced draw's hand write lands. NOT best-effort
  -- (p_best_effort_stats = false), as production sends a forced draw: the missing stats target must not make the ordinary path reject.
  v_out := public.apply_uno_move('GXT1', v_v, '{"current_turn_index":0}'::jsonb, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(251), 'cards', v_cards),
    jsonb_build_object('player_id', pg_temp.pid(252), 'stats', '{"k":1}'::jsonb),
    jsonb_build_object('player_id', pg_temp.pid(253), 'stats', '{"k":2}'::jsonb)), null, false, false);
  perform pg_temp.assert_eq('6bn stats-only writes for a departed seat and a deleted player', v_out->>'status', 'applied');
  perform pg_temp.assert_eq('6bn the draw''s required hand write landed', pg_temp.hand('GXT1', 25, 1), v_cards);
  perform pg_temp.assert_eq('6bn the departed seat''s counters were credited',
    (select stats from public.uno_player_hands where game_id = 'GXT1' and player_id = pg_temp.pid(252)), '{"k":1}'::jsonb);
  -- a seat that has not left takes a cards write
  perform pg_temp.assert_eq('6bn a seated seat', public.apply_uno_move('GXT1', (pg_temp.sess('GXT1')).updated_at, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(251), 'cards', '[{"id":"q"}]'::jsonb)))->>'status', 'applied');
end $$;

-- 6bn (b). The series award follows the round winner: an EXPLICIT winner_player_id that differs from the awarded seat is `series`
-- (nothing written, nothing credited); an explicit draw (null) awards nobody; a matching winner, an omitted winner and the heir case
-- (the round winner has no hand row any more, the award went to the next finisher) stay valid.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXT2', 26, true);
  v_out jsonb;
  v_before text;
  v_a uuid := pg_temp.pid(261);
  v_b uuid := pg_temp.pid(262);
begin
  v_before := (pg_temp.sess('GXT2'))::text;
  v_out := public.finish_uno_session('GXT2', v_v, jsonb_build_object('winner_player_id', v_a), '[]'::jsonb, jsonb_build_object('winner_id', v_b, 'points', 30));
  perform pg_temp.assert_eq('6bn mismatched winner', v_out->>'reason', 'series');
  v_out := public.finish_uno_session('GXT2', v_v, '{"winner_player_id":null}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', v_b, 'points', 30));
  perform pg_temp.assert_eq('6bn explicit draw with an award', v_out->>'reason', 'series');
  perform pg_temp.assert_eq('6bn refusals wrote nothing', ((pg_temp.sess('GXT2'))::text = v_before, (pg_temp.g('GXT2')).uno_series_scores)::text, '(t,{})');
  -- the heir case: the round winner (seat 3) lost its hand row after going out, the award goes to seat 2
  delete from public.uno_player_hands where game_id = 'GXT2' and player_id = pg_temp.pid(263);
  v_out := public.finish_uno_session('GXT2', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(263)), '[]'::jsonb, jsonb_build_object('winner_id', v_b, 'points', 30));
  perform pg_temp.assert_eq('6bn heir case', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('6bn heir credited', (pg_temp.g('GXT2')).uno_series_scores, jsonb_build_object(v_b::text, 30));
  -- matching winner, and an omitted winner
  v_v := pg_temp.mk('GXT3', 27, true);
  perform pg_temp.assert_eq('6bn matching winner', public.finish_uno_session('GXT3', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(271)), '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(271), 'points', 30))->>'status', 'finished');
  v_v := pg_temp.mk('GXT4', 28, true);
  perform pg_temp.assert_eq('6bn omitted winner', public.finish_uno_session('GXT4', v_v, '{}'::jsonb, '[]'::jsonb,
    jsonb_build_object('winner_id', pg_temp.pid(281), 'points', 30))->>'status', 'finished');
end $$;

-- 6by: review fixes. (a) a terminal finish with a STATS-ONLY entry whose hand a concurrent leave already deleted still lands (the credit
-- updates zero rows, as before this RPC), while a CARDS write for that missing hand stays `hand_write`; (b) apply_uno_move rejects a
-- spectator target that is not a player of THIS game (finish_uno_session already does) and still accepts an empty list and valid targets.
do $$
declare
  v_v timestamptz := pg_temp.mk('GXY1', 55, false);
  v_w timestamptz := pg_temp.mk('GXY2', 56, false);
begin
  delete from public.uno_player_hands where game_id = 'GXY1' and player_id = pg_temp.pid(553);
  perform pg_temp.assert_eq('6by finish: cards write for a missing hand stays invalid', public.finish_uno_session('GXY1', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(553), 'cards', '[]'::jsonb)))->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6by finish: a hand that is not in this game (cards) is still invalid', public.finish_uno_session('GXY1', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(561), 'cards', '[]'::jsonb)))->>'reason', 'hand_write');
  perform pg_temp.assert_eq('6by finish: nothing written by the refusals', (pg_temp.sess('GXY1')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6by finish: a stats-only credit for a missing hand does not block the finish', public.finish_uno_session('GXY1', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(553), 'stats', '{"x":1}'::jsonb)))->>'status', 'finished');

  perform pg_temp.assert_eq('6by move: a spectator from another game is invalid', public.apply_uno_move('GXY2', v_w, '{}'::jsonb, '[]'::jsonb,
    array[pg_temp.pid(551)])->>'reason', 'spectators');
  perform pg_temp.assert_eq('6by move: the refusal wrote nothing', (pg_temp.sess('GXY2')).updated_at = v_w, true);
  perform pg_temp.assert_eq('6by move: an empty spectator list is accepted', public.apply_uno_move('GXY2', (pg_temp.sess('GXY2')).updated_at, '{}'::jsonb, '[]'::jsonb,
    array[]::uuid[])->>'status', 'applied');
  perform pg_temp.assert_eq('6by move: a valid off-turn target is accepted', public.apply_uno_move('GXY2', (pg_temp.sess('GXY2')).updated_at, '{}'::jsonb, '[]'::jsonb,
    array[pg_temp.pid(563)])->>'status', 'applied');
  perform pg_temp.assert_eq('6by move: ... and flagged', (select spectator from public.players where id = pg_temp.pid(563)), true);
end $$;

-- 6bz: review fixes. (a) a malformed payload is `invalid` and writes nothing even when the session is ALREADY finished and the
-- game still active (the repair path must not publish it), while a valid retry still publishes the repair; (b) a nested
-- (multi-dimensional) eliminated_player_ids / finish_order is `invalid` on move and finish, flat and empty lists stay valid.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZB1', 57, false);
  v_w timestamptz := pg_temp.mk('GZB2', 58, false);
begin
  update public.uno_sessions set phase = 'finished' where game_id = 'GZB1';
  perform pg_temp.assert_eq('6bz repair: [] patch is invalid', public.finish_uno_session('GZB1', v_v, '[]'::jsonb, '[]'::jsonb)->>'reason', 'payload_shape');
  perform pg_temp.assert_eq('6bz repair: non-array hand writes are invalid', public.finish_uno_session('GZB1', v_v, '{}'::jsonb, '{}'::jsonb)->>'reason', 'payload_shape');
  perform pg_temp.assert_eq('6bz repair: scalar series is invalid', public.finish_uno_session('GZB1', v_v, '{}'::jsonb, '[]'::jsonb, '3'::jsonb)->>'reason', 'payload_shape');
  perform pg_temp.assert_eq('6bz repair: nothing published by the refusals', ((pg_temp.g('GZB1')).status, (pg_temp.g('GZB1')).finish_bookkeeping is null)::text, '(active,t)');
  perform pg_temp.assert_eq('6bz repair: a valid retry publishes it', public.finish_uno_session('GZB1', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'already_finished');
  perform pg_temp.assert_eq('6bz repair: ... and the game is finished', (pg_temp.g('GZB1')).status, 'finished');

  perform pg_temp.assert_eq('6bz finish: nested eliminated_player_ids', public.finish_uno_session('GZB2', v_w,
    jsonb_build_object('eliminated_player_ids', '{{' || pg_temp.pid(582) || '}}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6bz finish: nested finish_order', public.finish_uno_session('GZB2', v_w,
    jsonb_build_object('finish_order', '{{' || pg_temp.pid(582) || '}}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6bz move: nested eliminated_player_ids', public.apply_uno_move('GZB2', v_w,
    jsonb_build_object('eliminated_player_ids', '{{' || pg_temp.pid(582) || '}}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6bz move: nested finish_order', public.apply_uno_move('GZB2', v_w,
    jsonb_build_object('finish_order', '{{' || pg_temp.pid(582) || '}}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6bz refusals wrote nothing', (pg_temp.sess('GZB2')).updated_at = v_w, true);
  perform pg_temp.assert_eq('6bz move: a flat and an empty list are valid', public.apply_uno_move('GZB2', v_w,
    jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(583)), 'finish_order', '[]'::jsonb), '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6bz finish: a flat eliminated list is valid', public.finish_uno_session('GZB2', (pg_temp.sess('GZB2')).updated_at,
    jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(583), pg_temp.pid(582))), '[]'::jsonb)->>'status', 'finished');
end $$;

-- 6ca: review fixes. (a) the CONTENTS of a payload are validated before an already-finished repair publishes anything (an unknown
-- patch column, a malformed hand-write entry or a malformed series is `invalid` on a finished session too, and nothing is published);
-- (b) an award whose recipient lost its hand row rejects a finish only when the award would be applied: with series scoring off the
-- finish lands, with scoring on the ranking is stale (`lost`, so the caller ranks again) while a foreign recipient stays `invalid`.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZC1', 35, false);
  v_s timestamptz := pg_temp.mk('GZC2', 36, false);
  v_t timestamptz := pg_temp.mk('GZC3', 37, true);
  v_out jsonb;
begin
  update public.uno_sessions set phase = 'finished' where game_id = 'GZC1';
  perform pg_temp.assert_eq('6ca repair: unknown patch column', public.finish_uno_session('GZC1', v_v, '{"no_such_column":1}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6ca repair: malformed hand-write entry', public.finish_uno_session('GZC1', v_v, '{}'::jsonb, '[5]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6ca repair: malformed series', public.finish_uno_session('GZC1', v_v, '{}'::jsonb, '[]'::jsonb, '{"points":1}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6ca repair: nothing published by the refusals', ((pg_temp.g('GZC1')).status, (pg_temp.g('GZC1')).finish_bookkeeping is null)::text, '(active,t)');
  perform pg_temp.assert_eq('6ca repair: a valid retry still publishes it', public.finish_uno_session('GZC1', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'already_finished');

  -- scoring off: the award is unused, the recipient's missing hand row does not matter
  delete from public.uno_player_hands where game_id = 'GZC2' and player_id = pg_temp.pid(362);
  v_out := public.finish_uno_session('GZC2', v_s, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(362)::text, 'points', 5));
  perform pg_temp.assert_eq('6ca scoring off: an unused award with no hand row still finishes', v_out->>'status', 'finished');
  -- scoring on: the recipient left after the ranking was read: stale, not malformed
  delete from public.uno_player_hands where game_id = 'GZC3' and player_id = pg_temp.pid(372);
  v_out := public.finish_uno_session('GZC3', v_t, '{}'::jsonb, '[]'::jsonb, jsonb_build_object('winner_id', pg_temp.pid(372)::text, 'points', 5));
  perform pg_temp.assert_eq('6ca scoring on: an applied award whose recipient lost its hand is a lost claim', v_out->>'status', 'lost');
  perform pg_temp.assert_eq('6ca ... and nothing is published', ((pg_temp.g('GZC3')).status, (pg_temp.sess('GZC3')).phase)::text, '(active,playing)');
end $$;

-- 6cb: review fixes. (a) a non-null top_card is a CARD (an object with a string id), on a move and on a finish; omitted, JSON null and a
-- valid card stay accepted. (b) a knockout a move or a finish ADDS names a seat of the locked rotation (stored entries are never
-- re-judged). (c) a REQUIRED stats-only credit (a Wild colour choice) needs its hand row: a gone row is a lost claim and the move is not
-- applied, while an unmarked credit for a gone row still matches nothing quietly.
do $$
declare
  v_v timestamptz := pg_temp.mk('GCB1', 10, false);
  v_f timestamptz := pg_temp.mk('GCB2', 17, false);
  v_out jsonb;
begin
  perform pg_temp.assert_eq('6cb move: an empty-object top_card', public.apply_uno_move('GCB1', v_v, '{"top_card":{}}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6cb move: a top_card without a string id', public.apply_uno_move('GCB1', v_v, '{"top_card":{"id":1}}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6cb finish: an empty-object top_card', public.finish_uno_session('GCB2', v_f, '{"top_card":{}}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6cb refusals wrote nothing', ((pg_temp.sess('GCB1')).updated_at = v_v and (pg_temp.sess('GCB2')).updated_at = v_f), true);
  perform pg_temp.assert_eq('6cb move: a valid card, an explicit null and an omitted key stay valid', (
    public.apply_uno_move('GCB1', v_v, '{"top_card":{"id":"t1","color":"red"}}'::jsonb, '[]'::jsonb)->>'status',
    public.apply_uno_move('GCB1', (pg_temp.sess('GCB1')).updated_at, '{"top_card":null}'::jsonb, '[]'::jsonb)->>'status',
    public.apply_uno_move('GCB1', (pg_temp.sess('GCB1')).updated_at, '{}'::jsonb, '[]'::jsonb)->>'status')::text, '(applied,applied,applied)');

  -- (b) a knockout naming nobody in the round
  v_v := pg_temp.mk('GCB3', 18, true);
  v_out := public.apply_uno_move('GCB3', v_v, jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(999)::text)), '[]'::jsonb);
  perform pg_temp.assert_eq('6cb move: an unrelated canonical id is not a knockout', v_out->>'reason', 'eliminated_ids');
  perform pg_temp.assert_eq('6cb move refusal wrote nothing', (pg_temp.sess('GCB3')).updated_at, v_v);
  v_out := public.finish_uno_session('GCB3', v_v, jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(999)::text)), '[]'::jsonb);
  perform pg_temp.assert_eq('6cb finish: an unrelated id is not a knockout', v_out->>'reason', 'eliminated_ids');
  perform pg_temp.assert_eq('6cb finish refusal wrote nothing', ((pg_temp.sess('GCB3')).updated_at = v_v, (pg_temp.g('GCB3')).status)::text, '(t,active)');
  -- a seat of the round is a valid knockout; a STORED entry for a player who later left (no longer in the rotation) is kept as it is
  v_out := public.apply_uno_move('GCB3', v_v, jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(183)::text), 'current_turn_index', 1), '[]'::jsonb);
  perform pg_temp.assert_eq('6cb move: a seat of the round is a valid knockout', v_out->>'status', 'applied');
  update public.uno_sessions set eliminated_player_ids = array[pg_temp.pid(183)::text, pg_temp.pid(998)::text] where game_id = 'GCB3';
  v_out := public.finish_uno_session('GCB3', (pg_temp.sess('GCB3')).updated_at,
    jsonb_build_object('eliminated_player_ids', jsonb_build_array(pg_temp.pid(183)::text, pg_temp.pid(998)::text)), '[]'::jsonb);
  perform pg_temp.assert_eq('6cb finish: stored entries (a knocked-out player who left) are not re-judged', v_out->>'status', 'finished');
end $$;

do $$
declare
  v_v timestamptz := pg_temp.mk('GCB4', 29, false);
  v_out jsonb;
  v_req jsonb := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(291), 'stats', '{"uno_color_changes":1}'::jsonb, 'required', true));
begin
  -- the chooser's hand was deleted without a version bump: the required credit matches nothing, so the choice is NOT applied
  delete from public.uno_player_hands where game_id = 'GCB4' and player_id = pg_temp.pid(291);
  v_out := public.apply_uno_move('GCB4', v_v, '{"status_message":"chose","current_turn_index":1}'::jsonb, v_req);
  perform pg_temp.assert_eq('6cb a required credit for a gone hand row is a lost claim', (v_out->>'status', v_out->>'reason')::text, '(lost,stats_row)');
  perform pg_temp.assert_eq('6cb ... and nothing was applied', ((pg_temp.sess('GCB4')).updated_at = v_v, (pg_temp.sess('GCB4')).status_message)::text, '(t,playing)');
  -- the same credit WITHOUT the marker (a departed penalty setter's counters) still matches nothing quietly
  v_out := public.apply_uno_move('GCB4', v_v, '{"status_message":"chose","current_turn_index":1}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(291), 'stats', '{"uno_color_changes":1}'::jsonb)));
  perform pg_temp.assert_eq('6cb an unmarked credit for a gone row stays optional', v_out->>'status', 'applied');
  -- a normal choice whose row exists applies atomically with the credit; a non-boolean marker is malformed
  v_v := pg_temp.mk('GCB5', 30, false);
  perform pg_temp.assert_eq('6cb a non-boolean marker is a malformed write', public.apply_uno_move('GCB5', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(301), 'stats', '{}'::jsonb, 'required', 'yes')))->>'reason', 'hand_write');
  v_out := public.apply_uno_move('GCB5', v_v, '{"status_message":"chose","current_turn_index":1}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(301), 'stats', '{"uno_color_changes":1}'::jsonb, 'required', true)));
  perform pg_temp.assert_eq('6cb a required credit with its row present applies', v_out->>'status', 'applied');
  perform pg_temp.assert_eq('6cb ... and lands', (select stats->>'uno_color_changes' from public.uno_player_hands where game_id = 'GCB5' and player_id = pg_temp.pid(301)), '1');
end $$;

rollback;
