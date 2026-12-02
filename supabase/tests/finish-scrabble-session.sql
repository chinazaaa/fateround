-- Repeatable test for public.finish_scrabble_session() (supabase/migrations/20261204100000_finish_scrabble_session.sql).
--
--   psql "$DB" -v ON_ERROR_STOP=1 -f supabase/tests/finish-scrabble-session.sql
-- One transaction, rolled back at the end. Any failed assertion raises and exits non-zero. Run against a fully
-- migrated database.
--
-- Cases: a normal finish applies the session patch, the final scores / mover state and the games flip atomically;
-- a repeat is `already_finished`, rewrites nothing and only completes the games flip; a stale version is `lost`
-- and changes nothing; malformed payloads are `invalid` and change nothing; NULL arguments raise; privileges
-- (anon / authenticated denied, service_role allowed). The concurrent double finish is in finish-session-locks.sh.

begin;

create function pg_temp.assert_eq(label text, got anyelement, want anyelement) returns void language plpgsql as $$
begin
  if got is distinct from want then
    raise exception 'FAIL %: got %, want %', label, got, want;
  end if;
end $$;

create function pg_temp.pid(n int) returns uuid language sql as $$ select ('00000000-0000-0000-0000-000000000' || lpad(n::text, 3, '0'))::uuid $$;

-- A live Scrabble game GS<n>: players n*10+1..3, a session, three player-state rows (scores 10 / 20 / 30).
create function pg_temp.mk(gid text, n int) returns timestamptz language plpgsql as $$
begin
  insert into public.games (id, title, host_token, game_type, status) values (gid, 'finish test', 'tok-' || gid, 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values
    (pg_temp.pid(n * 10 + 1), gid, 'A'), (pg_temp.pid(n * 10 + 2), gid, 'B'), (pg_temp.pid(n * 10 + 3), gid, 'C');
  -- activated AFTER the seats exist (a seat inserted into a round that is not waiting is refused, see 6k3)
  update public.games set status = 'active' where id = gid;
  insert into public.scrabble_sessions (game_id, turn_order, phase, status_message, turn_deadline_at, turn_started_at)
    values (gid, array[pg_temp.pid(n * 10 + 1), pg_temp.pid(n * 10 + 2), pg_temp.pid(n * 10 + 3)], 'playing', 'playing', now(), now());
  insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values
    (gid, pg_temp.pid(n * 10 + 1), '["A","B"]', 10, 0), (gid, pg_temp.pid(n * 10 + 2), '["C"]', 20, 1),
    (gid, pg_temp.pid(n * 10 + 3), '[]', 30, 2);
  return (select updated_at from public.scrabble_sessions where game_id = gid);
end $$;

-- the empty 15 x 15 board (what emptyScrabbleBoard() builds)
create function pg_temp.grid() returns jsonb language sql as $$
  select jsonb_agg((select jsonb_agg('null'::jsonb) from generate_series(1, 15))) from generate_series(1, 15) $$;

create function pg_temp.sid(gid text, n int, k int) returns uuid language sql as $$
  select id from public.scrabble_player_state where game_id = gid and player_id = pg_temp.pid(n * 10 + k) $$;

create function pg_temp.sess(gid text) returns public.scrabble_sessions language sql as $$ select * from public.scrabble_sessions where game_id = gid $$;
create function pg_temp.g(gid text) returns public.games language sql as $$ select * from public.games where id = gid $$;
create function pg_temp.st(gid text, n int, k int) returns public.scrabble_player_state language sql as $$
  select * from public.scrabble_player_state where game_id = gid and player_id = pg_temp.pid(n * 10 + k) $$;

-- 1. Normal finish.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS1', 1);
  v_out jsonb;
begin
  v_out := public.finish_scrabble_session(
    'GS1', v_v,
    jsonb_build_object('winner_player_id', pg_temp.pid(13), 'is_tie', false, 'status_message', 'C wins', 'consecutive_passes', 6),
    jsonb_build_array(
      jsonb_build_object('player_id', pg_temp.pid(11), 'score', 5),
      jsonb_build_object('player_id', pg_temp.pid(12), 'score', 18, 'rack', '[]'::jsonb, 'clock_ms_remaining', 0, 'timed_out', true),
      jsonb_build_object('player_id', pg_temp.pid(13), 'score', 40)));
  perform pg_temp.assert_eq('1 status', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('1 flipped', v_out->>'games_flipped', 'true');
  perform pg_temp.assert_eq('1 phase', (pg_temp.sess('GS1')).phase, 'finished');
  perform pg_temp.assert_eq('1 winner', (pg_temp.sess('GS1')).winner_player_id, pg_temp.pid(13));
  perform pg_temp.assert_eq('1 tie false', (pg_temp.sess('GS1')).is_tie, false);
  perform pg_temp.assert_eq('1 deadline cleared', (pg_temp.sess('GS1')).turn_deadline_at is null, true);
  perform pg_temp.assert_eq('1 turn start cleared', (pg_temp.sess('GS1')).turn_started_at is null, true);
  perform pg_temp.assert_eq('1 score A', (pg_temp.st('GS1', 1, 1)).score, 5);
  perform pg_temp.assert_eq('1 rack A untouched', (pg_temp.st('GS1', 1, 1)).rack, '["A","B"]'::jsonb);
  perform pg_temp.assert_eq('1 B state', ((pg_temp.st('GS1', 1, 2)).score, (pg_temp.st('GS1', 1, 2)).rack, (pg_temp.st('GS1', 1, 2)).clock_ms_remaining, (pg_temp.st('GS1', 1, 2)).timed_out)::text, '(18,[],0,t)');
  perform pg_temp.assert_eq('1 score C', (pg_temp.st('GS1', 1, 3)).score, 40);
  perform pg_temp.assert_eq('1 game finished', (pg_temp.g('GS1')).status, 'finished');
  perform pg_temp.assert_eq('1 finished_at', (pg_temp.g('GS1')).finished_at is not null, true);
  perform pg_temp.assert_eq('1 marker', ((pg_temp.g('GS1')).finish_bookkeeping->>'finished_at')::timestamptz, (pg_temp.g('GS1')).finished_at);
end $$;

-- 2. Second call: already_finished, nothing re-tallied.
do $$
declare
  v_out jsonb;
begin
  v_out := public.finish_scrabble_session('GS1', (pg_temp.sess('GS1')).updated_at, '{"status_message":"again"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(11), 'score', -999)));
  perform pg_temp.assert_eq('2 status', v_out->>'status', 'already_finished');
  perform pg_temp.assert_eq('2 nothing to flip', v_out->>'games_flipped', 'false');
  perform pg_temp.assert_eq('2 score kept', (pg_temp.st('GS1', 1, 1)).score, 5);
  perform pg_temp.assert_eq('2 message kept', (pg_temp.sess('GS1')).status_message, 'C wins');
end $$;

-- 3. Session finished, games row still active: already_finished completes the flip, without touching scores.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS3', 3);
  v_out jsonb;
begin
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GS3';
  v_out := public.finish_scrabble_session('GS3', v_v, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(31), 'score', -1)));
  perform pg_temp.assert_eq('3 status', v_out->>'status', 'already_finished');
  perform pg_temp.assert_eq('3 flip completed', v_out->>'games_flipped', 'true');
  perform pg_temp.assert_eq('3 game finished', (pg_temp.g('GS3')).status, 'finished');
  perform pg_temp.assert_eq('3 scores untouched', (pg_temp.st('GS3', 3, 1)).score, 10);
end $$;

-- 4. Stale version: lost, nothing written.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS4', 4);
  v_out jsonb;
begin
  v_out := public.finish_scrabble_session('GS4', v_v - interval '1 microsecond', '{"status_message":"stale"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(41), 'score', 99)), pg_temp.pid(43));
  perform pg_temp.assert_eq('4 status', v_out->>'status', 'lost');
  perform pg_temp.assert_eq('4 phase', (pg_temp.sess('GS4')).phase, 'playing');
  perform pg_temp.assert_eq('4 score', (pg_temp.st('GS4', 4, 1)).score, 10);
  perform pg_temp.assert_eq('4 leaver kept', (select count(*) from public.players where id = pg_temp.pid(43)), 1::bigint);
  perform pg_temp.assert_eq('4 game active', (pg_temp.g('GS4')).status, 'active');
end $$;

-- 5. Malformed payloads: invalid, nothing written.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS5', 5);
  v_out jsonb;
begin
  perform pg_temp.assert_eq('5a protected column', public.finish_scrabble_session('GS5', v_v, '{"game_id":"X"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5b phase', public.finish_scrabble_session('GS5', v_v, '{"phase":"playing"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5c version', public.finish_scrabble_session('GS5', v_v, '{"updated_at":"2020-01-01"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5d unknown column', public.finish_scrabble_session('GS5', v_v, '{"nope":1}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5e patch shape', public.finish_scrabble_session('GS5', v_v, '[]'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5f states shape', public.finish_scrabble_session('GS5', v_v, '{}'::jsonb, '{}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5g bad player id', public.finish_scrabble_session('GS5', v_v, '{}'::jsonb, '[{"player_id":"x","score":1}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5h unknown state key', public.finish_scrabble_session('GS5', v_v, '{}'::jsonb, '[{"player_id":"00000000-0000-0000-0000-000000000051","id":"x"}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5i score type', public.finish_scrabble_session('GS5', v_v, '{}'::jsonb, '[{"player_id":"00000000-0000-0000-0000-000000000051","score":"9"}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5j rack type', public.finish_scrabble_session('GS5', v_v, '{}'::jsonb, '[{"player_id":"00000000-0000-0000-0000-000000000051","rack":"A"}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5k timed_out type', public.finish_scrabble_session('GS5', v_v, '{}'::jsonb, '[{"player_id":"00000000-0000-0000-0000-000000000051","timed_out":1}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('5 nothing written', (pg_temp.sess('GS5')).phase, 'playing');
  perform pg_temp.assert_eq('5 still active', (pg_temp.g('GS5')).status, 'active');
  perform pg_temp.assert_eq('5 version unchanged', (pg_temp.sess('GS5')).updated_at, v_v);
  perform pg_temp.assert_eq('5l missing game', public.finish_scrabble_session('NOPE', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
end $$;

-- 6. A leaver's score row is removed in the same step; the SEAT is carried in the marker owed by the finish (see 6aa).
do $$
declare
  v_v timestamptz := pg_temp.mk('GS6', 6);
begin
  perform public.finish_scrabble_session('GS6', v_v, '{"status_message":"C left"}'::jsonb, '[]'::jsonb, pg_temp.pid(63));
  perform pg_temp.assert_eq('6 seat awaits the bookkeeping that credits it', (select count(*) from public.players where id = pg_temp.pid(63)), 1::bigint);
  perform pg_temp.assert_eq('6 the marker carries the leaver', (pg_temp.g('GS6')).finish_bookkeeping->>'leaver', pg_temp.pid(63)::text);
  perform pg_temp.assert_eq('6 state removed', (select count(*) from public.scrabble_player_state where player_id = pg_temp.pid(63)), 0::bigint);
  perform pg_temp.assert_eq('6 finished', (pg_temp.g('GS6')).status, 'finished');
  -- the status-only patch still listed the leaver: the published rotation drops exactly that seat
  perform pg_temp.assert_eq('6 rotation without the leaver', (pg_temp.sess('GS6')).turn_order, array[pg_temp.pid(61), pg_temp.pid(62)]);
end $$;

-- 6b. An already finished round never removes anyone from the published result and rewrites no scores.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSA', 0);
  v_out jsonb;
begin
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GSA';
  v_out := public.finish_scrabble_session('GSA', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(1), 'score', -5)), pg_temp.pid(3));
  perform pg_temp.assert_eq('6b status', v_out->>'status', 'already_finished');
  perform pg_temp.assert_eq('6b player kept', (select count(*) from public.players where id = pg_temp.pid(3)), 1::bigint);
  perform pg_temp.assert_eq('6b state kept', (select count(*) from public.scrabble_player_state where player_id = pg_temp.pid(3)), 1::bigint);
  perform pg_temp.assert_eq('6b score untouched', (pg_temp.st('GSA', 0, 1)).score, 10);
end $$;

-- 6c. Payload identity hardening: a JSON null / non-string / duplicated / foreign player id is invalid, nothing is written.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSB', 12);
  v_other timestamptz := pg_temp.mk('GSC', 11);
begin
  perform pg_temp.assert_eq('6c null player id', public.finish_scrabble_session('GSB', v_v, '{}'::jsonb, '[{"player_id":null,"score":99}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c numeric player id', public.finish_scrabble_session('GSB', v_v, '{}'::jsonb, '[{"player_id":5,"score":99}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c duplicate player id', public.finish_scrabble_session('GSB', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(121), 'score', 1), jsonb_build_object('player_id', pg_temp.pid(121), 'score', 2)))->>'status', 'invalid');
  -- a player id with hex letters, so its lower- and upper-case spellings really differ as text
  alter table public.players disable trigger players_seat_only_while_waiting;
  insert into public.players (id, game_id, name) values ('abcdef00-0000-0000-0000-00000000abcd', 'GSB', 'Hex');
  alter table public.players enable trigger players_seat_only_while_waiting;
  insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('GSB', 'abcdef00-0000-0000-0000-00000000abcd', '[]', 0, 9);
  perform pg_temp.assert_eq('6c duplicate player id, mixed case', public.finish_scrabble_session('GSB', v_v, '{}'::jsonb,
    '[{"player_id":"abcdef00-0000-0000-0000-00000000abcd","score":1},{"player_id":"ABCDEF00-0000-0000-0000-00000000ABCD","score":2}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6c player of another game', public.finish_scrabble_session('GSB', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', 1)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c removal of another game player', public.finish_scrabble_session('GSB', v_v, '{}'::jsonb, '[]'::jsonb, pg_temp.pid(111))->>'status', 'invalid');
  perform pg_temp.assert_eq('6c nothing written', (pg_temp.sess('GSB')).phase, 'playing');
  -- ...and neither local target of the rejected duplicate payloads was written
  perform pg_temp.assert_eq('6c local scores untouched', ((pg_temp.st('GSB', 12, 1)).score,
    (select score from public.scrabble_player_state where player_id = 'abcdef00-0000-0000-0000-00000000abcd'))::text, '(10,0)');
  perform pg_temp.assert_eq('6c game active', (pg_temp.g('GSB')).status, 'active');
  perform pg_temp.assert_eq('6c other game untouched', (pg_temp.sess('GSC')).phase, 'playing');
  -- the foreign rows the rejected batches named are untouched too: score, state row and seat
  perform pg_temp.assert_eq('6c foreign rows untouched', ((pg_temp.st('GSC', 11, 1)).score,
    (select count(*) from public.scrabble_player_state where player_id = pg_temp.pid(111)),
    (select count(*) from public.players where id = pg_temp.pid(111)))::text, '(10,1,1)');
end $$;

-- 6d. Round identity: a finish decided about another round is lost; a replayed (waiting) game is never re-finished.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSD', 13);
begin
  update public.games set session_started_at = '2026-02-01T00:00:00Z', sessions_played = 3, game_duration_seconds = 120 where id = 'GSD';
  perform pg_temp.assert_eq('6d other round (started_at)', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null,
    '{"session_started_at":"2026-01-01T00:00:00Z"}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d other round (sessions_played)', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":2}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d round mismatch is flagged as such', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":2}'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6d stale version has no round reason', public.finish_scrabble_session('GSD', v_v - interval '1 microsecond', '{}'::jsonb, '[]'::jsonb)->>'reason', null);
  perform pg_temp.assert_eq('6d round shape', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"x":1}'::jsonb)->>'status', 'invalid');
  -- malformed fields are `invalid` (never a cast error); a valid value naming another round / limit stays `lost`
  perform pg_temp.assert_eq('6d text sessions_played', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":"bad"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d fractional sessions_played', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":1.5}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d huge sessions_played', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":99999999999}'::jsonb)->>'status', 'invalid');
  -- a value that fits the 32-bit column is a well-formed round field: it names another round (`lost`), it is never `invalid`
  perform pg_temp.assert_eq('6d ten-digit sessions_played (fits int4)', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":1000000000}'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6d ten-digit sessions_played is lost, not invalid', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":1000000000}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d ten-digit duration is lost, not invalid', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"game_duration_seconds":1000000000}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d unparsable started_at', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"session_started_at":"not a date"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d numeric started_at', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"session_started_at":5}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d text duration', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"game_duration_seconds":"x"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d explicit null is compared (game has a value)', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":null}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d older time limit (extension happened)', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"game_duration_seconds":60}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d older time limit reason', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"game_duration_seconds":60}'::jsonb)->>'reason', 'round');
  perform pg_temp.assert_eq('6d finish: fractional score', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(131), 'score', 1.5)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6d finish: huge clock', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(131), 'clock_ms_remaining', 99999999999)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6d finish: bad patch value', public.finish_scrabble_session('GSD', v_v, '{"winner_player_id":"not-a-uuid"}'::jsonb, '[]'::jsonb, null,
    '{"sessions_played":3,"session_started_at":"2026-02-01T00:00:00Z","game_duration_seconds":120}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6d nothing written', (pg_temp.sess('GSD')).phase, 'playing');
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GSD';
  perform pg_temp.assert_eq('6d already finished but another round', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null, '{"sessions_played":2}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6d game untouched', (pg_temp.g('GSD')).status, 'active');
  perform pg_temp.assert_eq('6d matching round', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb, null,
    '{"sessions_played":3,"session_started_at":"2026-02-01T00:00:00Z","game_duration_seconds":120}'::jsonb)->>'status', 'already_finished');
  perform pg_temp.assert_eq('6d flipped', (pg_temp.g('GSD')).status, 'finished');
  update public.games set status = 'waiting', finished_at = null, finish_bookkeeping = null where id = 'GSD';
  perform pg_temp.assert_eq('6d replay: no flip', public.finish_scrabble_session('GSD', v_v, '{}'::jsonb, '[]'::jsonb)->>'games_flipped', 'false');
  perform pg_temp.assert_eq('6d replay: still waiting', (pg_temp.g('GSD')).status, 'waiting');
end $$;

-- 6e. apply_scrabble_move: the session claim and the mover's state commit together.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSE', 14);
  v_v2 timestamptz;
  v_mal timestamptz;
  v_out jsonb;
begin
  v_out := public.apply_scrabble_move('GSE', v_v, '{"status_message":"moved","current_turn_index":1,"bag":["Z"]}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'score', 77, 'rack', '["Q"]'::jsonb, 'clock_ms_remaining', 5, 'timed_out', true)));
  perform pg_temp.assert_eq('6e applied', v_out->>'status', 'applied');
  perform pg_temp.assert_eq('6e session patched', (pg_temp.sess('GSE')).status_message, 'moved');
  perform pg_temp.assert_eq('6e turn', (pg_temp.sess('GSE')).current_turn_index, 1);
  perform pg_temp.assert_eq('6e version advanced', (pg_temp.sess('GSE')).updated_at > v_v, true);
  perform pg_temp.assert_eq('6e still playing', (pg_temp.sess('GSE')).phase, 'playing');
  perform pg_temp.assert_eq('6e state', ((pg_temp.st('GSE', 14, 1)).score, (pg_temp.st('GSE', 14, 1)).rack, (pg_temp.st('GSE', 14, 1)).clock_ms_remaining, (pg_temp.st('GSE', 14, 1)).timed_out)::text, '(77,"[""Q""]",5,t)');
  -- an empty patch still advances the version
  -- integer columns are validated before the cast: fractional / out-of-range is `invalid`; negative scores and a null clock stay valid
  perform pg_temp.assert_eq('6e fractional score', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'score', 1.5)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6e huge score', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'score', 99999999999)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6e fractional clock', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'clock_ms_remaining', 2.5)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6e negative score and null clock are valid', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'score', -3, 'clock_ms_remaining', null)))->>'status', 'applied');
  perform pg_temp.assert_eq('6e negative score stored', (pg_temp.st('GSE', 14, 1)).score, -3);
  perform pg_temp.assert_eq('6e explicit null clears the stored clock', (pg_temp.st('GSE', 14, 1)).clock_ms_remaining is null, true);
  -- a patch value that cannot be converted is `invalid`, not a raised error; valid uuids stay accepted
  perform pg_temp.assert_eq('6e bad patch value', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{"winner_player_id":"not-a-uuid"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6e valid uuid patch value', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, jsonb_build_object('winner_player_id', pg_temp.pid(141)), '[]'::jsonb)->>'status', 'applied');
  update public.scrabble_player_state set score = 77 where game_id = 'GSE' and player_id = pg_temp.pid(141);
  v_v2 := (pg_temp.sess('GSE')).updated_at;
  perform pg_temp.assert_eq('6e empty patch', public.apply_scrabble_move('GSE', v_v2, '{}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6e empty patch advances the version', (pg_temp.sess('GSE')).updated_at > v_v2, true);
  -- stale version: lost, nothing written
  v_out := public.apply_scrabble_move('GSE', v_v, '{"status_message":"stale"}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'score', 1)));
  perform pg_temp.assert_eq('6e stale', v_out->>'status', 'lost');
  perform pg_temp.assert_eq('6e stale: nothing written', (pg_temp.st('GSE', 14, 1)).score, 77);
  -- malformed
  v_mal := (pg_temp.sess('GSE')).updated_at;
  perform pg_temp.assert_eq('6e phase finished', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{"phase":"finished"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6e protected column', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{"game_id":"X"}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6e unknown column', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{"nope":1}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6e null player id', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb, '[{"player_id":null,"score":1}]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6e bad key', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'id', 'x')))->>'status', 'invalid');
  perform pg_temp.assert_eq('6e bad type', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'score', '1')))->>'status', 'invalid');
  perform pg_temp.assert_eq('6e duplicate', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'score', 1), jsonb_build_object('player_id', pg_temp.pid(141), 'score', 2)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6e malformed: nothing written', (pg_temp.st('GSE', 14, 1)).score, 77);
  perform pg_temp.assert_eq('6e malformed: the version is unchanged', (pg_temp.sess('GSE')).updated_at, v_mal);
  -- a write for a player who left is ignored, not rejected
  perform pg_temp.assert_eq('6e departed player ignored', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', 5)))->>'status', 'applied');
  perform pg_temp.assert_eq('6e departed player: the other game''s score is untouched', (pg_temp.st('GSC', 11, 1)).score, 10);
  -- a finished round accepts no move
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GSE';
  perform pg_temp.assert_eq('6e finished round', public.apply_scrabble_move('GSE', (pg_temp.sess('GSE')).updated_at, '{}'::jsonb, '[]'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6e unknown game', public.apply_scrabble_move('NOPE', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  begin perform public.apply_scrabble_move(null, v_v, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 6e: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_scrabble_move('GSE', null, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 6e: null version accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_scrabble_move('GSE', v_v, null, '[]'::jsonb); raise exception 'FAIL 6e: null patch accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_scrabble_move('GSE', v_v, '{}'::jsonb, null); raise exception 'FAIL 6e: null states accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

-- 6e2. A move is applied only to an ACTIVE game: Admin End leaves the session `playing`, a waiting orphan has no live round.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZX1', 61);
begin
  update public.games set status = 'finished' where id = 'GZX1';
  perform pg_temp.assert_eq('6e2 admin-ended game', public.apply_scrabble_move('GZX1', v_v, '{"status_message":"late"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(611), 'score', 99)))->>'status', 'lost');
  perform pg_temp.assert_eq('6e2 nothing written', ((pg_temp.sess('GZX1')).updated_at = v_v, (pg_temp.st('GZX1', 61, 1)).score)::text, '(t,10)');
  update public.games set status = 'waiting' where id = 'GZX1';
  perform pg_temp.assert_eq('6e2 waiting orphan', public.apply_scrabble_move('GZX1', v_v, '{}'::jsonb, '[]'::jsonb)->>'reason', 'game_waiting');
  update public.games set status = 'active' where id = 'GZX1';
  perform pg_temp.assert_eq('6e2 active game applies', public.apply_scrabble_move('GZX1', v_v, '{"status_message":"ok"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
end $$;

-- 6e3. A finished round whose games flip never landed (game `active`, session `finished`) is replayable: the seat operations
--      Play Again needs are allowed; a genuinely running round still conflicts.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZY1', 62);
begin
  perform pg_temp.assert_eq('6e3 running round', public.reset_lobby_spectators('GZY1', '{}')->>'status', 'conflict');
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GZY1';
  perform pg_temp.assert_eq('6e3 admitted finished session: reset', public.reset_lobby_spectators('GZY1', array[pg_temp.pid(621)])->>'status', 'reset');
  perform pg_temp.assert_eq('6e3 admitted finished session: seat', public.set_player_spectator('GZY1', pg_temp.pid(622), false)->>'status', 'updated');
end $$;

-- 6e4. retire_scrabble_session retires a `playing` session ONLY for the claimed round; a non-object round payload is `invalid`;
--      the result is stamped at publication time.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZR4', 65);
  t0 timestamptz;
  t1 timestamptz;
begin
  update public.games set sessions_played = 3, status = 'finished' where id = 'GZR4';
  perform pg_temp.assert_eq('6e4 overtaken: counter', public.retire_scrabble_session('GZR4', 2, 'finished')->>'status', 'changed');
  perform pg_temp.assert_eq('6e4 overtaken: status', public.retire_scrabble_session('GZR4', 3, 'active')->>'status', 'changed');
  perform pg_temp.assert_eq('6e4 overtaken: still playing', (pg_temp.sess('GZR4')).phase, 'playing');
  update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GZR4';
  perform pg_temp.assert_eq('6e4 owed bookkeeping: refused', public.retire_scrabble_session('GZR4', 3, 'finished')->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6e4 owed bookkeeping: still playing', (pg_temp.sess('GZR4')).phase, 'playing');
  update public.games set finish_bookkeeping = null where id = 'GZR4';
  perform pg_temp.assert_eq('6e4 claimed round is retired', public.retire_scrabble_session('GZR4', 3, 'finished')->>'status', 'retired');
  perform pg_temp.assert_eq('6e4 retired', ((pg_temp.sess('GZR4')).phase, (pg_temp.sess('GZR4')).turn_deadline_at is null)::text, '(finished,t)');
  perform pg_temp.assert_eq('6e4 again: nothing to retire', public.retire_scrabble_session('GZR4', 3, 'finished')->>'status', 'none');
  perform pg_temp.assert_eq('6e4 priv', has_function_privilege('anon', 'public.retire_scrabble_session(text, integer, text)', 'execute'), false);
  v_v := pg_temp.mk('GZR5', 66);
  perform pg_temp.assert_eq('6e4 round array', public.finish_scrabble_session('GZR5', v_v, '{}'::jsonb, '[]'::jsonb, null, '[]'::jsonb)->>'reason', 'round');
  perform pg_sleep(0.05);
  t0 := clock_timestamp();
  perform public.finish_scrabble_session('GZR5', v_v, '{}'::jsonb, '[]'::jsonb);
  t1 := clock_timestamp();
  -- statement_timestamp() (or now()) would be EARLIER than t0: only a stamp taken while the RPC runs falls inside the bounds
  perform pg_temp.assert_eq('6e4 finished_at is the publication time', (pg_temp.g('GZR5')).finished_at between t0 and t1, true);
end $$;

-- 6e5. Malformed elements are `invalid` (never a raised error) in the finish, the move and the start; an already-published game
--      reports the stored publication time, not a new one.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZV1', 67);
  v_out jsonb;
begin
  perform pg_temp.assert_eq('6e5 finish: scalar element', public.finish_scrabble_session('GZV1', v_v, '{}'::jsonb, '[42]'::jsonb)->>'reason', 'state_write');
  perform pg_temp.assert_eq('6e5 finish: non-uuid player id', public.finish_scrabble_session('GZV1', v_v, '{}'::jsonb, '[{"player_id":"x"}]'::jsonb)->>'reason', 'state_write');
  perform pg_temp.assert_eq('6e5 move: scalar element', public.apply_scrabble_move('GZV1', v_v, '{}'::jsonb, '[42]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6e5 move: non-uuid player id', public.apply_scrabble_move('GZV1', v_v, '{}'::jsonb, '[{"player_id":"x"}]'::jsonb)->>'status', 'invalid');
  insert into public.games (id, title, host_token, game_type, status) values ('GZV2', 'v', 'tok-GZV2', 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(681), 'GZV2', 'A'), (pg_temp.pid(682), 'GZV2', 'B');
  perform pg_temp.assert_eq('6e5 start: scalar element', public.start_scrabble_game('GZV2', jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(681), pg_temp.pid(682)), 'phase', 'playing'), '[42]'::jsonb)->>'reason', 'state_row');
  perform pg_temp.assert_eq('6e5 start: non-uuid player id', public.start_scrabble_game('GZV2', jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(681), pg_temp.pid(682)), 'phase', 'playing'), '[{"player_id":"x"}]'::jsonb)->>'reason', 'state_row');
  perform pg_temp.assert_eq('6e5 nothing written', (pg_temp.sess('GZV1')).updated_at = v_v, true);
  update public.games set status = 'finished', finished_at = '2026-03-01T00:00:00Z' where id = 'GZV1';
  v_out := public.finish_scrabble_session('GZV1', v_v, '{}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6e5 no flip', (v_out->>'games_flipped')::boolean, false);
  perform pg_temp.assert_eq('6e5 stored publication time', (v_out->>'finished_at')::timestamptz, timestamptz '2026-03-01T00:00:00Z');
end $$;

-- 6e6. The next turn's clock starts under the locks at the moment the move publishes (standard deadline / chess turn start),
--      bounded by the wall clock around the call (now() is the transaction start and would accept an earlier stamp).
do $$
declare
  v_v timestamptz := pg_temp.mk('GZW1', 69);
  v_w timestamptz := pg_temp.mk('GZW2', 70);
  t0 timestamptz;
  t1 timestamptz;
begin
  update public.games set timer_seconds = 30 where id in ('GZW1', 'GZW2');
  perform pg_sleep(0.05);
  t0 := clock_timestamp();
  perform pg_temp.assert_eq('6e6 standard move', public.apply_scrabble_move('GZW1', v_v,
    jsonb_build_object('status_message', 'x', 'turn_deadline_at', now() - interval '1 hour'), '[]'::jsonb, true)->>'status', 'applied');
  t1 := clock_timestamp();
  perform pg_temp.assert_eq('6e6 standard: deadline = publication time + 30 s', (pg_temp.sess('GZW1')).turn_deadline_at between t0 + interval '30 seconds' and t1 + interval '30 seconds', true);
  perform pg_temp.assert_eq('6e6 standard: no chess start', (pg_temp.sess('GZW1')).turn_started_at is null, true);
  update public.scrabble_sessions set clock_mode = 'chess' where game_id = 'GZW1';
  perform pg_sleep(0.05);
  t0 := clock_timestamp();
  perform public.apply_scrabble_move('GZW1', (pg_temp.sess('GZW1')).updated_at, '{}'::jsonb, '[]'::jsonb, true);
  t1 := clock_timestamp();
  perform pg_temp.assert_eq('6e6 chess: the turn starts at publication', (pg_temp.sess('GZW1')).turn_started_at between t0 and t1, true);
  perform pg_temp.assert_eq('6e6 chess: no deadline', (pg_temp.sess('GZW1')).turn_deadline_at is null, true);
  -- an unflagged move leaves the running clock exactly as it is
  v_v := (pg_temp.sess('GZW1')).turn_started_at;
  perform pg_temp.assert_eq('6e6 unflagged move applies', public.apply_scrabble_move('GZW1', (pg_temp.sess('GZW1')).updated_at,
    '{"status_message":"unflagged"}'::jsonb, '[]'::jsonb, false)->>'status', 'applied');
  perform pg_temp.assert_eq('6e6 unflagged move stores its patch', (pg_temp.sess('GZW1')).status_message, 'unflagged');
  perform pg_temp.assert_eq('6e6 unflagged move keeps the clock', (pg_temp.sess('GZW1')).turn_started_at, v_v);
  t0 := clock_timestamp();
  perform pg_temp.assert_eq('6e6 leave restarts the clock', public.leave_scrabble_seat('GZW2', pg_temp.pid(702), v_w,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(701), pg_temp.pid(703))), true)->>'status', 'left');
  t1 := clock_timestamp();
  perform pg_temp.assert_eq('6e6 leave: deadline = publication time + 30 s', (pg_temp.sess('GZW2')).turn_deadline_at between t0 + interval '30 seconds' and t1 + interval '30 seconds', true);
end $$;

-- 6e7. A jsonb column keeps its shape: a mistyped bag / board / last_move is `invalid` in the finish, the move and the leave, and the
--      start; omitted values and arrays (also empty) stay valid.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZJ1', 71);
begin
  perform pg_temp.assert_eq('6e7 move: numeric bag', public.apply_scrabble_move('GZJ1', v_v, '{"bag":42}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e7 move: an empty board is unusable', public.apply_scrabble_move('GZJ1', v_v, '{"board":[]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e7 move: a ragged board is unusable', public.apply_scrabble_move('GZJ1', v_v, jsonb_build_object('board', pg_temp.grid() || '[[]]'::jsonb), '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e7 move: a short row is unusable', public.apply_scrabble_move('GZJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{3}', '[null]'::jsonb)), '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e7 move: object board', public.apply_scrabble_move('GZJ1', v_v, '{"board":{"a":1}}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e7 move: array last_move', public.apply_scrabble_move('GZJ1', v_v, '{"last_move":[1]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e7 finish: string bag', public.finish_scrabble_session('GZJ1', v_v, '{"bag":"x"}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e7 leave: numeric bag', public.leave_scrabble_seat('GZJ1', pg_temp.pid(712), v_v, '{"bag":1,"turn_order":[]}'::jsonb)->>'reason', 'json_shape');
  insert into public.games (id, title, host_token, game_type, status) values ('GZJ2', 'j', 'tok-GZJ2', 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(961), 'GZJ2', 'A'), (pg_temp.pid(962), 'GZJ2', 'B');
  perform pg_temp.assert_eq('6e7 start: numeric bag', public.start_scrabble_game('GZJ2',
    jsonb_build_object('bag', 7, 'phase', 'playing', 'turn_order', jsonb_build_array(pg_temp.pid(961), pg_temp.pid(962))),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(961)), jsonb_build_object('player_id', pg_temp.pid(962))))->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e7 nothing written', (pg_temp.sess('GZJ1')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6e7 arrays and null last_move are valid', public.apply_scrabble_move('GZJ1', v_v, jsonb_build_object('bag', '[]'::jsonb, 'board', pg_temp.grid(), 'last_move', null), '[]'::jsonb)->>'status', 'applied');
end $$;

-- 6f. A game that was already ended otherwise keeps its finished_at: the finish still lands on the session, flips nothing.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSF', 15);
  v_out jsonb;
begin
  update public.games set status = 'finished', finished_at = '2026-03-01T00:00:00Z' where id = 'GSF';
  v_out := public.finish_scrabble_session('GSF', v_v, '{}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6f status', v_out->>'status', 'finished');
  perform pg_temp.assert_eq('6f no flip', v_out->>'games_flipped', 'false');
  perform pg_temp.assert_eq('6f the session did finish', (pg_temp.sess('GSF')).phase, 'finished');
  perform pg_temp.assert_eq('6f finished_at kept', (pg_temp.g('GSF')).finished_at, '2026-03-01T00:00:00Z'::timestamptz);
end $$;

-- 6f2. A GAMEPLAY finish (a patch, state writes) on a game that is no longer active writes nothing: the result was published
--      by Admin End. A finish carrying a removal keeps its own `retained` answer.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZF2', 64);
  v_out jsonb;
begin
  update public.games set status = 'finished', finished_at = '2026-03-01T00:00:00Z' where id = 'GZF2';
  v_out := public.finish_scrabble_session('GZF2', v_v, '{"status_message":"late"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(641), 'score', 999)));
  perform pg_temp.assert_eq('6f2 lost', (v_out->>'status', v_out->>'reason')::text, '(lost,game_ended)');
  perform pg_temp.assert_eq('6f2 nothing written', ((pg_temp.sess('GZF2')).phase, (pg_temp.sess('GZF2')).updated_at = v_v, (pg_temp.st('GZF2', 64, 1)).score)::text, '(playing,t,10)');
  perform pg_temp.assert_eq('6f2 state writes alone are gameplay too', public.finish_scrabble_session('GZF2', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(641), 'score', 999)))->>'status', 'lost');
  perform pg_temp.assert_eq('6f2 removal keeps retained', public.finish_scrabble_session('GZF2', v_v, '{}'::jsonb, '[]'::jsonb, pg_temp.pid(643))->>'status', 'retained');
  -- the same finish on an ACTIVE game lands
  update public.games set status = 'active' where id = 'GZF2';
  perform pg_temp.assert_eq('6f2 control: active', public.finish_scrabble_session('GZF2', v_v, '{"status_message":"late"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(641), 'score', 999)))->>'status', 'finished');
end $$;


-- 7. NULL arguments raise.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS9', 9);
begin
  begin perform public.finish_scrabble_session(null, v_v, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 9a: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GS9', null, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 9b: null version accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GS9', v_v, null, '[]'::jsonb); raise exception 'FAIL 9c: null patch accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GS9', v_v, '{}'::jsonb, null); raise exception 'FAIL 9d: null states accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  perform pg_temp.assert_eq('9 nothing written', (pg_temp.sess('GS9')).phase, 'playing');
end $$;

-- 8. Privileges.
select pg_temp.assert_eq('priv anon', has_function_privilege('anon', 'public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, uuid, jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv authenticated', has_function_privilege('authenticated', 'public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, uuid, jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv public', has_function_privilege('public', 'public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, uuid, jsonb)', 'execute'), false);
select pg_temp.assert_eq('priv service_role', has_function_privilege('service_role', 'public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, uuid, jsonb)', 'execute'), true);

select pg_temp.assert_eq('priv move anon', has_function_privilege('anon', 'public.apply_scrabble_move(text, timestamptz, jsonb, jsonb, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv move authenticated', has_function_privilege('authenticated', 'public.apply_scrabble_move(text, timestamptz, jsonb, jsonb, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv move service_role', has_function_privilege('service_role', 'public.apply_scrabble_move(text, timestamptz, jsonb, jsonb, boolean)', 'execute'), true);

-- 6g. start_scrabble_game: one transaction under the games lock.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSG', 17);
  v_row jsonb;
  v_states jsonb;
  v_out jsonb;
begin
  v_row := jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(171), pg_temp.pid(172)), 'current_turn_index', 0,
    'board', pg_temp.grid(), 'bag', '["Z","Y"]'::jsonb, 'phase', 'playing', 'consecutive_passes', 0, 'status_message', 'dealt', 'clock_mode', 'chess');
  update public.games set scrabble_clock_mode = 'chess', scrabble_clock_seconds = 300 where id = 'GSG';
  v_states := jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(171), 'rack', '["A"]'::jsonb, 'score', 0, 'player_order', 0, 'clock_ms_remaining', 300000, 'timed_out', false),
    jsonb_build_object('player_id', pg_temp.pid(172), 'rack', '["B"]'::jsonb, 'score', 0, 'player_order', 1, 'clock_ms_remaining', 300000, 'timed_out', false));
  -- the third seat of the fixture is a spectator here: the deals below cover the two seated players
  update public.players set spectator = true where id = pg_temp.pid(173);
  -- a round in progress is never re-dealt (this is also what serializes two overlapping starts): the game is `active`
  perform pg_temp.assert_eq('6g in progress', public.start_scrabble_game('GSG', v_row, v_states)->>'status', 'not_waiting');
  perform pg_temp.assert_eq('6g in progress: scores untouched', (pg_temp.st('GSG', 17, 1)).score, 10);
  update public.games set status = 'active' where id = 'GSG';
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GSG';
  -- a deal is only allowed while the game is `waiting`: a stale start that reaches the lock after another start already
  -- ran the round (the game is active / finished) must not re-deal the finished round
  perform pg_temp.assert_eq('6g game active: refused', public.start_scrabble_game('GSG', v_row, v_states)->>'status', 'not_waiting');
  update public.games set status = 'finished' where id = 'GSG';
  perform pg_temp.assert_eq('6g game finished: refused', public.start_scrabble_game('GSG', v_row, v_states)->>'status', 'not_waiting');
  perform pg_temp.assert_eq('6g refused: previous result intact', ((pg_temp.st('GSG', 17, 1)).score, (pg_temp.sess('GSG')).phase)::text, '(10,finished)');
  update public.games set status = 'waiting' where id = 'GSG';
  -- a deal built from SETTINGS THAT CHANGED after they were read (the lobby switched clock mode / bank) never activates
  perform pg_temp.assert_eq('6g stale settings: standard deal in a chess lobby', public.start_scrabble_game('GSG', v_row || '{"clock_mode":"standard"}'::jsonb, v_states)->>'status', 'settings_changed');
  perform pg_temp.assert_eq('6g stale settings: other bank', public.start_scrabble_game('GSG', v_row, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(171), 'clock_ms_remaining', 5000), jsonb_build_object('player_id', pg_temp.pid(172), 'clock_ms_remaining', 5000)))->>'status', 'settings_changed');
  perform pg_temp.assert_eq('6g stale settings: another dictionary', public.start_scrabble_game('GSG', v_row, v_states, 'german')->>'status', 'settings_changed');
  update public.games set scrabble_clock_mode = 'standard' where id = 'GSG';
  perform pg_temp.assert_eq('6g stale settings: chess deal in a standard lobby', public.start_scrabble_game('GSG', v_row, v_states)->>'status', 'settings_changed');
  update public.games set scrabble_clock_mode = 'chess' where id = 'GSG';
  perform pg_temp.assert_eq('6g stale settings: nothing written, still waiting', ((pg_temp.g('GSG')).status, (pg_temp.sess('GSG')).phase)::text, '(waiting,finished)');
  -- a player seated after the roster was read is missing from the deal: refused (nothing written) unless the caller deals
  -- a PARTIAL roster on purpose (a tournament room)
  update public.players set spectator = false where id = pg_temp.pid(173);
  perform pg_temp.assert_eq('6g seated player missing from the deal', public.start_scrabble_game('GSG', v_row, v_states)->>'reason', 'roster_changed');
  perform pg_temp.assert_eq('6g roster refusal: still waiting', (pg_temp.g('GSG')).status, 'waiting');
  -- an explicit NULL flag is the default (full roster required), never an opt-out
  perform pg_temp.assert_eq('6g null flag still requires the full roster', public.start_scrabble_game('GSG', v_row, v_states, null, null)->>'reason', 'roster_changed');
  perform pg_temp.assert_eq('6g null flag: still waiting', (pg_temp.g('GSG')).status, 'waiting');
  update public.players set spectator = true where id = pg_temp.pid(173);
  -- a previous round's post-finish bookkeeping is still owed: the deal must not replace the rows it reads
  update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GSG';
  perform pg_temp.assert_eq('6g bookkeeping owed', public.start_scrabble_game('GSG', v_row, v_states)->>'status', 'bookkeeping_pending');
  update public.games set finish_bookkeeping = null where id = 'GSG';
  -- malformed deals change nothing (the previous result stays intact)
  perform pg_temp.assert_eq('6g turn_order seat without a state row', public.start_scrabble_game('GSG',
    v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(171), pg_temp.pid(172), pg_temp.pid(173))), v_states)->>'status', 'invalid');
  perform pg_temp.assert_eq('6g state row without a turn_order seat', public.start_scrabble_game('GSG',
    v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(171))), v_states)->>'status', 'invalid');
  perform pg_temp.assert_eq('6g duplicate turn_order seat (both distinct seats kept)', public.start_scrabble_game('GSG',
    v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(171), pg_temp.pid(172), pg_temp.pid(171))), v_states)->>'reason', 'turn_order_mismatch');
  -- a foreign seat is in BOTH turn_order and the state rows, so only the game-membership check (players.game_id) can reject it
  v_out := public.start_scrabble_game('GSG',
    v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(171), pg_temp.pid(172), pg_temp.pid(111))),
    v_states || jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'rack', '[]'::jsonb)));
  perform pg_temp.assert_eq('6g unknown seat is a retryable roster change', (v_out->>'status', v_out->>'reason')::text, '(invalid,roster_changed)');
  v_out := public.start_scrabble_game('GSG',
    v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(111))),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111))));
  perform pg_temp.assert_eq('6g seat of another game', (v_out->>'status', v_out->>'reason')::text, '(invalid,roster_changed)');
  perform pg_temp.assert_eq('6g duplicate state rows fail the duplicate check', public.start_scrabble_game('GSG', v_row,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(171)), jsonb_build_object('player_id', pg_temp.pid(171))))->>'reason', 'state_row_duplicate');
  perform pg_temp.assert_eq('6g no seats', public.start_scrabble_game('GSG', v_row, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6g phase must be playing', public.start_scrabble_game('GSG', v_row || '{"phase":"finished"}'::jsonb, v_states)->>'status', 'invalid');
  perform pg_temp.assert_eq('6g protected column', public.start_scrabble_game('GSG', v_row || '{"id":"x"}'::jsonb, v_states)->>'status', 'invalid');
  perform pg_temp.assert_eq('6g unknown column', public.start_scrabble_game('GSG', v_row || '{"nope":1}'::jsonb, v_states)->>'status', 'invalid');
  perform pg_temp.assert_eq('6g unconvertible value', public.start_scrabble_game('GSG', v_row || '{"winner_player_id":"not-a-uuid"}'::jsonb, v_states)->>'status', 'invalid');
  -- both seats are dealt, only ONE score is fractional: the score check (not a seat mismatch) must be what rejects it
  v_out := public.start_scrabble_game('GSG', v_row, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(171), 'score', 1.5), jsonb_build_object('player_id', pg_temp.pid(172))));
  perform pg_temp.assert_eq('6g fractional score', (v_out->>'status', v_out->>'reason')::text, '(invalid,state_row)');
  perform pg_temp.assert_eq('6g 2-d turn_order', public.start_scrabble_game('GSG',
    v_row || jsonb_build_object('turn_order', jsonb_build_array(jsonb_build_array(pg_temp.pid(171), pg_temp.pid(172)))), v_states)->>'reason', 'turn_order_dimensions');
  perform pg_temp.assert_eq('6g failed deals: previous result intact', ((pg_temp.st('GSG', 17, 1)).score, (pg_temp.sess('GSG')).phase)::text, '(10,finished)');
  perform pg_temp.assert_eq('6g failed deals: all previous seats intact', (select count(*) from public.scrabble_player_state where game_id = 'GSG'), 3::bigint);
  update public.games set replay_pending = true where id = 'GSG';
  -- the previous round's result sits on the finished session: a rematch deal that does not name it must still clear it
  update public.scrabble_sessions set winner_player_id = pg_temp.pid(171), is_tie = true, consecutive_passes = 4, last_move = '{"x":1}'::jsonb where game_id = 'GSG';
  -- a valid deal replaces the racks and the session together
  v_out := public.start_scrabble_game('GSG', v_row, v_states, 'enable');
  perform pg_temp.assert_eq('6g started', v_out->>'status', 'started');
  -- the activation is part of the SAME transaction: the game is `active` the moment the deal exists
  perform pg_temp.assert_eq('6g activated with the deal', (select (status, session_started_at is not null, current_round_number, rounds_count, replay_pending)::text
    from public.games where id = 'GSG'), '(active,t,1,1,f)');
  perform pg_temp.assert_eq('6g session republished', ((pg_temp.sess('GSG')).phase, (pg_temp.sess('GSG')).status_message, (pg_temp.sess('GSG')).bag)::text, '(playing,dealt,"[""Z"", ""Y""]")');
  perform pg_temp.assert_eq('6g rematch clears the previous result', ((pg_temp.sess('GSG')).winner_player_id is null, (pg_temp.sess('GSG')).is_tie,
    (pg_temp.sess('GSG')).consecutive_passes, (pg_temp.sess('GSG')).last_move is null)::text, '(t,f,0,t)');
  perform pg_temp.assert_eq('6g seats replaced', (select count(*) from public.scrabble_player_state where game_id = 'GSG'), 2::bigint);
  perform pg_temp.assert_eq('6g new racks', ((pg_temp.st('GSG', 17, 1)).rack, (pg_temp.st('GSG', 17, 1)).score, (pg_temp.st('GSG', 17, 2)).clock_ms_remaining)::text, '("[""A""]",0,300000)');
  perform pg_temp.assert_eq('6g other game untouched', (pg_temp.st('GSC', 11, 1)).score, 10);
  perform pg_temp.assert_eq('6g other game session untouched', ((pg_temp.sess('GSC')).phase, (pg_temp.sess('GSC')).status_message)::text, '(playing,playing)');
  -- a second start finds the game no longer `waiting`: refused, nothing is re-dealt, nothing is flipped again
  perform pg_temp.assert_eq('6g second start once active', public.start_scrabble_game('GSG', v_row, v_states)->>'status', 'not_waiting');
  perform pg_temp.assert_eq('6g second start: nothing re-dealt', (pg_temp.sess('GSG')).status_message, 'dealt');
  -- a `waiting` game never has a live round (the start is atomic): a session row left under it is an orphan and is replaced
  update public.games set status = 'waiting' where id = 'GSG';
  update public.scrabble_player_state set score = 77 where game_id = 'GSG';
  perform pg_temp.assert_eq('6g orphan session under a waiting game is replaced', public.start_scrabble_game('GSG', v_row || '{"status_message":"redealt"}'::jsonb, v_states)->>'status', 'started');
  perform pg_temp.assert_eq('6g orphan replaced', ((pg_temp.st('GSG', 17, 1)).score, (pg_temp.sess('GSG')).status_message)::text, '(0,redealt)');
  -- a game with no session yet: the session row is created
  insert into public.games (id, title, host_token, game_type, status) values ('GSH', 'deal test', 'tok-GSH', 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(181), 'GSH', 'A'), (pg_temp.pid(182), 'GSH', 'B');
  perform pg_temp.assert_eq('6g fresh start', public.start_scrabble_game('GSH',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(181), pg_temp.pid(182)), 'phase', 'playing', 'status_message', 'fresh'),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(181)), jsonb_build_object('player_id', pg_temp.pid(182))))->>'status', 'started');
  perform pg_temp.assert_eq('6g fresh session', ((pg_temp.sess('GSH')).phase, (pg_temp.sess('GSH')).status_message)::text, '(playing,fresh)');
  -- a tournament room deals only its expected members: the roster check is opted out of
  insert into public.games (id, title, host_token, game_type, status) values ('GSP', 'partial', 'tok-GSP', 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(401), 'GSP', 'A'), (pg_temp.pid(402), 'GSP', 'B'), (pg_temp.pid(403), 'GSP', 'Stray');
  perform pg_temp.assert_eq('6g partial roster refused by default', public.start_scrabble_game('GSP',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(401), pg_temp.pid(402)), 'phase', 'playing'),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(401)), jsonb_build_object('player_id', pg_temp.pid(402))))->>'reason', 'roster_changed');
  perform pg_temp.assert_eq('6g partial roster on purpose', public.start_scrabble_game('GSP',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(401), pg_temp.pid(402)), 'phase', 'playing'),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(401)), jsonb_build_object('player_id', pg_temp.pid(402))), null, false)->>'status', 'started');
  perform pg_temp.assert_eq('6g partial roster: the non-dealt seat is no longer reported as a player, dealt seats stay',
    (select string_agg(spectator::text, ',' order by id) from public.players where game_id = 'GSP'), 'false,false,true');
  perform pg_temp.assert_eq('6g unknown game', public.start_scrabble_game('NOPE', v_row, v_states)->>'status', 'invalid');
  begin perform public.start_scrabble_game(null, v_row, v_states); raise exception 'FAIL 6g: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.start_scrabble_game('GSG', null, v_states); raise exception 'FAIL 6g: null session row accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.start_scrabble_game('GSG', v_row, null); raise exception 'FAIL 6g: null state rows accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

select pg_temp.assert_eq('priv deal anon', has_function_privilege('anon', 'public.start_scrabble_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), false);
select pg_temp.assert_eq('priv deal authenticated', has_function_privilege('authenticated', 'public.start_scrabble_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), false);
select pg_temp.assert_eq('priv is_int4 anon', has_function_privilege('anon', 'public.scrabble_is_int4(text)', 'execute'), false);
select pg_temp.assert_eq('priv deal service_role', has_function_privilege('service_role', 'public.start_scrabble_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), true);

-- 6i. remove_scrabble_lobby_seat: rows and turn_order entry in one transaction; a live round is never touched.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSI', 19);
begin
  -- a LIVE round that lists the player: nothing is deleted
  perform pg_temp.assert_eq('6i live', public.remove_scrabble_lobby_seat('GSI', pg_temp.pid(191))->>'status', 'live');
  perform pg_temp.assert_eq('6i live: rows and seat intact', ((select count(*) from public.players where game_id = 'GSI'),
    (select count(*) from public.scrabble_player_state where game_id = 'GSI'), array_length((pg_temp.sess('GSI')).turn_order, 1))::text, '(3,3,3)');
  -- the same round, finished (a reopened lobby): the seat leaves turn_order, the rows go
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GSI';
  update public.games set status = 'waiting' where id = 'GSI';
  perform pg_temp.assert_eq('6i reopened lobby', public.remove_scrabble_lobby_seat('GSI', pg_temp.pid(191))->>'status', 'removed');
  perform pg_temp.assert_eq('6i seat removed everywhere', ((select count(*) from public.players where id = pg_temp.pid(191)),
    (select count(*) from public.scrabble_player_state where player_id = pg_temp.pid(191)),
    (pg_temp.sess('GSI')).turn_order = array[pg_temp.pid(192), pg_temp.pid(193)])::text, '(0,0,t)');
  perform pg_temp.assert_eq('6i other seats intact', (select count(*) from public.scrabble_player_state where game_id = 'GSI'), 2::bigint);
  perform pg_temp.assert_eq('6i repeat is fine', public.remove_scrabble_lobby_seat('GSI', pg_temp.pid(191))->>'status', 'removed');
  -- another game's player id never matches this game's rows
  perform pg_temp.assert_eq('6i other game untouched', public.remove_scrabble_lobby_seat('GSI', pg_temp.pid(111))->>'status', 'removed');
  perform pg_temp.assert_eq('6i other game rows intact', (select count(*) from public.players where id = pg_temp.pid(111)), 1::bigint);
  perform pg_temp.assert_eq('6i other game score row intact', (select score from public.scrabble_player_state where game_id = 'GSC' and player_id = pg_temp.pid(111)), 10);
  -- an ORPHAN playing session under a `waiting` game (an old deal that never activated): its listed seat is a lobby seat
  insert into public.games (id, title, host_token, game_type, status) values ('GSO', 'orphan', 'tok-GSO', 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(221), 'GSO', 'A'), (pg_temp.pid(222), 'GSO', 'B');
  insert into public.scrabble_sessions (game_id, turn_order, phase) values ('GSO', array[pg_temp.pid(221), pg_temp.pid(222)], 'playing');
  insert into public.scrabble_player_state (game_id, player_id) values ('GSO', pg_temp.pid(221)), ('GSO', pg_temp.pid(222));
  perform pg_temp.assert_eq('6i orphan under a waiting game', public.remove_scrabble_lobby_seat('GSO', pg_temp.pid(222))->>'status', 'removed');
  perform pg_temp.assert_eq('6i orphan: seat, rack and rotation gone', ((select count(*) from public.players where id = pg_temp.pid(222)),
    (select count(*) from public.scrabble_player_state where player_id = pg_temp.pid(222)), (select turn_order = array[pg_temp.pid(221)] from public.scrabble_sessions where game_id = 'GSO'))::text, '(0,0,t)');
  -- a PUBLISHED result (finished round, game not waiting) keeps its seat and rows
  insert into public.games (id, title, host_token, game_type, status) values ('GSK', 'published', 'tok-GSK', 'scrabble', 'finished');
  alter table public.players disable trigger players_seat_only_while_waiting;
  insert into public.players (id, game_id, name) values (pg_temp.pid(211), 'GSK', 'A'), (pg_temp.pid(212), 'GSK', 'B');
  alter table public.players enable trigger players_seat_only_while_waiting;
  insert into public.scrabble_sessions (game_id, turn_order, phase) values ('GSK', array[pg_temp.pid(211), pg_temp.pid(212)], 'finished');
  insert into public.scrabble_player_state (game_id, player_id) values ('GSK', pg_temp.pid(211)), ('GSK', pg_temp.pid(212));
  perform pg_temp.assert_eq('6i published result', public.remove_scrabble_lobby_seat('GSK', pg_temp.pid(211))->>'status', 'retained');
  perform pg_temp.assert_eq('6i published: rows and seat intact', ((select count(*) from public.players where game_id = 'GSK'),
    (select count(*) from public.scrabble_player_state where game_id = 'GSK'), array_length((select turn_order from public.scrabble_sessions where game_id = 'GSK'), 1))::text, '(2,2,2)');
  -- a viewer in no turn_order of a PUBLISHED game (its leave read `active`, the finish won the race) is retained too: the locked status decides
  alter table public.players disable trigger players_seat_only_while_waiting;
  insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(213), 'GSK', 'V', true);
  alter table public.players enable trigger players_seat_only_while_waiting;
  perform pg_temp.assert_eq('6i unlisted viewer of a published game', public.remove_scrabble_lobby_seat('GSK', pg_temp.pid(213))->>'status', 'retained');
  perform pg_temp.assert_eq('6i unlisted viewer: row intact', (select count(*) from public.players where id = pg_temp.pid(213)), 1::bigint);
  update public.games set status = 'active' where id = 'GSK';
  update public.scrabble_sessions set phase = 'playing' where game_id = 'GSK';
  perform pg_temp.assert_eq('6i unlisted viewer of an active game is removed', public.remove_scrabble_lobby_seat('GSK', pg_temp.pid(213))->>'status', 'removed');
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GSK';
  update public.games set status = 'waiting' where id = 'GSK';
  perform pg_temp.assert_eq('6i same session, reopened lobby', public.remove_scrabble_lobby_seat('GSK', pg_temp.pid(211))->>'status', 'removed');
  -- no session at all
  insert into public.games (id, title, host_token, game_type, status) values ('GSJ', 'lobby', 'tok-GSJ', 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values (pg_temp.pid(201), 'GSJ', 'A');
  perform pg_temp.assert_eq('6i no session', public.remove_scrabble_lobby_seat('GSJ', pg_temp.pid(201))->>'status', 'removed');
  perform pg_temp.assert_eq('6i no session: row gone', (select count(*) from public.players where id = pg_temp.pid(201)), 0::bigint);
  perform pg_temp.assert_eq('6i unknown game', public.remove_scrabble_lobby_seat('NOPE', pg_temp.pid(201))->>'status', 'invalid');
  begin perform public.remove_scrabble_lobby_seat(null, pg_temp.pid(201)); raise exception 'FAIL 6i: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.remove_scrabble_lobby_seat('GSI', null); raise exception 'FAIL 6i: null player id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

select pg_temp.assert_eq('priv lobby seat anon', has_function_privilege('anon', 'public.remove_scrabble_lobby_seat(text, uuid)', 'execute'), false);
select pg_temp.assert_eq('priv lobby seat authenticated', has_function_privilege('authenticated', 'public.remove_scrabble_lobby_seat(text, uuid)', 'execute'), false);
select pg_temp.assert_eq('priv lobby seat service_role', has_function_privilege('service_role', 'public.remove_scrabble_lobby_seat(text, uuid)', 'execute'), true);

-- 6j. leave_scrabble_seat: claim + patch + the leaver's rows in ONE step.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSL', 23);
begin
  perform pg_temp.assert_eq('6j stale version', public.leave_scrabble_seat('GSL', pg_temp.pid(231), v_v - interval '1 second', '{"status_message":"x"}'::jsonb)->>'status', 'lost');
  perform pg_temp.assert_eq('6j stale: nothing deleted', (select count(*) from public.players where game_id = 'GSL'), 3::bigint);
  perform pg_temp.assert_eq('6j phase finished (the rotation drops the leaver, so only the phase guard can reject it)', public.leave_scrabble_seat('GSL', pg_temp.pid(231), v_v,
    jsonb_build_object('phase', 'finished', 'turn_order', jsonb_build_array(pg_temp.pid(232), pg_temp.pid(233))))->>'reason', 'phase_finished');
  perform pg_temp.assert_eq('6j protected column', public.leave_scrabble_seat('GSL', pg_temp.pid(231), v_v, '{"game_id":"X"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6j unconvertible value', public.leave_scrabble_seat('GSL', pg_temp.pid(231), v_v, '{"winner_player_id":"not-a-uuid"}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('6j 2-d turn_order', public.leave_scrabble_seat('GSL', pg_temp.pid(231), v_v, jsonb_build_object('turn_order', jsonb_build_array(jsonb_build_array(pg_temp.pid(232), pg_temp.pid(233)))))->>'status', 'invalid');
  perform pg_temp.assert_eq('6j empty patch keeps the leaver in turn_order', (public.leave_scrabble_seat('GSL', pg_temp.pid(231), v_v, '{}'::jsonb))::text, '{"reason": "seat_not_removed", "status": "invalid"}');
  perform pg_temp.assert_eq('6j a patch that keeps the leaver', public.leave_scrabble_seat('GSL', pg_temp.pid(231), v_v, jsonb_build_object('status_message', 'x'))->>'reason', 'seat_not_removed');
  perform pg_temp.assert_eq('6j rejected: nothing changed', ((select count(*) from public.players where game_id = 'GSL'), (pg_temp.sess('GSL')).updated_at = v_v)::text, '(3,t)');
  perform pg_temp.assert_eq('6j left', public.leave_scrabble_seat('GSL', pg_temp.pid(231), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(232), pg_temp.pid(233)), 'status_message', 'A left'))->>'status', 'left');
  perform pg_temp.assert_eq('6j patch applied, rows gone, version advanced', ((pg_temp.sess('GSL')).status_message,
    (pg_temp.sess('GSL')).turn_order = array[pg_temp.pid(232), pg_temp.pid(233)], (select count(*) from public.players where id = pg_temp.pid(231)),
    (select count(*) from public.scrabble_player_state where player_id = pg_temp.pid(231)), (pg_temp.sess('GSL')).updated_at > v_v)::text, '("A left",t,0,0,t)');
  perform pg_temp.assert_eq('6j other seats intact', (select count(*) from public.scrabble_player_state where game_id = 'GSL'), 2::bigint);
  perform pg_temp.assert_eq('6j other game intact', (select count(*) from public.players where id = pg_temp.pid(111)), 1::bigint);
  begin perform public.leave_scrabble_seat(null, pg_temp.pid(232), v_v, '{}'::jsonb); raise exception 'FAIL 6j: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
end $$;

select pg_temp.assert_eq('priv leave anon', has_function_privilege('anon', 'public.leave_scrabble_seat(text, uuid, timestamptz, jsonb, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv leave authenticated', has_function_privilege('authenticated', 'public.leave_scrabble_seat(text, uuid, timestamptz, jsonb, boolean)', 'execute'), false);
select pg_temp.assert_eq('priv leave service_role', has_function_privilege('service_role', 'public.leave_scrabble_seat(text, uuid, timestamptz, jsonb, boolean)', 'execute'), true);

-- 6k. State integers are validated against the database type's full signed 32-bit range (not a nine-digit text length),
--     in all three RPCs; negative scores and explicit null clocks stay valid.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSQ', 26);
  v_w jsonb;
begin
  perform pg_temp.assert_eq('6k is_int4 boundary values', (public.scrabble_is_int4('2147483647'), public.scrabble_is_int4('-2147483648'),
    public.scrabble_is_int4('1000000000'), public.scrabble_is_int4('2147483648'), public.scrabble_is_int4('-2147483649'),
    public.scrabble_is_int4('99999999999'), public.scrabble_is_int4('1.5'), public.scrabble_is_int4('1e3'), public.scrabble_is_int4(''))::text,
    '(t,t,t,f,f,f,f,f,f)');
  -- move: a 10-digit clock that fits an integer is applied, one past the range is invalid and changes nothing
  perform pg_temp.assert_eq('6k move: 2147483647 clock', public.apply_scrabble_move('GSQ', v_v, '{"status_message":"m"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(261), 'clock_ms_remaining', 2147483647, 'score', -5)))->>'status', 'applied');
  perform pg_temp.assert_eq('6k move: stored', ((pg_temp.st('GSQ', 26, 1)).clock_ms_remaining, (pg_temp.st('GSQ', 26, 1)).score)::text, '(2147483647,-5)');
  v_v := (pg_temp.sess('GSQ')).updated_at;
  perform pg_temp.assert_eq('6k move: 2147483648 clock', public.apply_scrabble_move('GSQ', v_v, '{"status_message":"m2"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(261), 'clock_ms_remaining', 2147483648)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6k move: 2147483648 score', public.apply_scrabble_move('GSQ', v_v, '{"status_message":"m2"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(261), 'score', 2147483648)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6k move: explicit null clock', public.apply_scrabble_move('GSQ', v_v, '{"status_message":"m3"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(261), 'clock_ms_remaining', null)))->>'status', 'applied');
  v_v := (pg_temp.sess('GSQ')).updated_at;
  -- finish
  v_w := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(262), 'score', 1000000000, 'clock_ms_remaining', 1000000000));
  perform pg_temp.assert_eq('6k finish: past range', public.finish_scrabble_session('GSQ', v_v, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(262), 'score', -2147483649)))->>'status', 'invalid');
  perform pg_temp.assert_eq('6k finish: nothing written', (pg_temp.sess('GSQ')).phase, 'playing');
  perform pg_temp.assert_eq('6k finish: 1000000000 fits', public.finish_scrabble_session('GSQ', v_v, '{}'::jsonb, v_w)->>'status', 'finished');
  perform pg_temp.assert_eq('6k finish: stored', ((pg_temp.st('GSQ', 26, 2)).score, (pg_temp.st('GSQ', 26, 2)).clock_ms_remaining)::text, '(1000000000,1000000000)');
  -- start
  insert into public.games (id, title, host_token, game_type, status, scrabble_clock_mode, scrabble_clock_seconds)
    values ('GSY', 'range test', 'tok-GSY', 'scrabble', 'waiting', 'chess', 600);
  insert into public.players (id, game_id, name) values (pg_temp.pid(291), 'GSY', 'A'), (pg_temp.pid(292), 'GSY', 'B');
  v_w := jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(291), pg_temp.pid(292)), 'phase', 'playing', 'clock_mode', 'chess');
  perform pg_temp.assert_eq('6k start: past range', public.start_scrabble_game('GSY', v_w, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(291), 'score', 2147483648), jsonb_build_object('player_id', pg_temp.pid(292))))->>'reason', 'state_row');
  perform pg_temp.assert_eq('6k start: nothing written', (select count(*) from public.scrabble_sessions where game_id = 'GSY'), 0::bigint);
  perform pg_temp.assert_eq('6k start: a 1000000000 player_order fits', public.start_scrabble_game('GSY', v_w, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(291), 'player_order', 1000000000, 'clock_ms_remaining', 600000, 'score', -3),
    jsonb_build_object('player_id', pg_temp.pid(292), 'clock_ms_remaining', 600000)))->>'status', 'started');
end $$;

-- 6k1. The start persists ONE resolved clock mode: a deal that omits it must not keep the mode of the finished session row it
--      replaces; a live-leave patch is never applied to a `waiting` game's orphan session; the finish rejects an unknown state
--      target as a whole (nothing of it is applied).
do $$
declare
  v_v timestamptz := pg_temp.mk('GSR', 43);
  v_before text;
  v_out jsonb;
begin
  update public.games set status = 'waiting' where id = 'GSR';
  update public.scrabble_sessions set phase = 'finished', clock_mode = 'chess', board = '[{"x":1}]'::jsonb, bag = '["Z"]'::jsonb,
    winner_player_id = pg_temp.pid(431), is_tie = true, consecutive_passes = 3, last_move = '{"m":1}'::jsonb where game_id = 'GSR';
  update public.players set spectator = true where id = pg_temp.pid(433);
  perform pg_temp.assert_eq('6k1 rematch deal without a clock mode', public.start_scrabble_game('GSR',
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(431), pg_temp.pid(432)), 'phase', 'playing'),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(431)), jsonb_build_object('player_id', pg_temp.pid(432))))->>'status', 'started');
  perform pg_temp.assert_eq('6k1 the persisted clock mode is the resolved one', (pg_temp.sess('GSR')).clock_mode, 'standard');
  -- a SPARSE rematch deal keeps nothing of the finished round: board, bag, result and counters are the fresh-start defaults
  perform pg_temp.assert_eq('6k1 sparse rematch resets the round', ((pg_temp.sess('GSR')).board = pg_temp.grid(), (pg_temp.sess('GSR')).bag, (pg_temp.sess('GSR')).winner_player_id is null,
    (pg_temp.sess('GSR')).is_tie, (pg_temp.sess('GSR')).consecutive_passes, (pg_temp.sess('GSR')).last_move is null)::text, '(t,[],t,f,0,t)');
  -- leave of a waiting game
  update public.games set status = 'waiting' where id = 'GSR';
  v_v := (pg_temp.sess('GSR')).updated_at;
  perform pg_temp.assert_eq('6k1 waiting game: no live leave', public.leave_scrabble_seat('GSR', pg_temp.pid(431), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(432))))->>'status', 'waiting');
  perform pg_temp.assert_eq('6k1 waiting game: nothing written', ((pg_temp.sess('GSR')).updated_at = v_v, (select count(*) from public.players where game_id = 'GSR'))::text, '(t,3)');
  -- finish with an unknown second target
  update public.games set status = 'active' where id = 'GSR';
  v_before := ((pg_temp.sess('GSR')).phase, (pg_temp.sess('GSR')).updated_at, (pg_temp.g('GSR')).status,
    (select string_agg(score::text, ',' order by player_id) from public.scrabble_player_state where game_id = 'GSR'))::text;
  v_out := public.finish_scrabble_session('GSR', v_v, '{}'::jsonb, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(431), 'score', 99),
    jsonb_build_object('player_id', '00000000-0000-4000-8000-00000000dead', 'score', 1)));
  perform pg_temp.assert_eq('6k1 unknown state target', (v_out->>'status', v_out->>'reason')::text, '(invalid,state_write)');
  perform pg_temp.assert_eq('6k1 unknown state target: session, game and every state row unchanged',
    ((pg_temp.sess('GSR')).phase, (pg_temp.sess('GSR')).updated_at, (pg_temp.g('GSR')).status,
     (select string_agg(score::text, ',' order by player_id) from public.scrabble_player_state where game_id = 'GSR'))::text, v_before);
end $$;

-- 6s3. A SEAT cannot be created in a scrabble round that is not waiting (a join that read the lobby before the start): refused
--      with the distinct code UF409 under the games lock; spectators and other game types are untouched.
do $$
begin
  perform pg_temp.mk('GST', 44);
  begin
    insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(445), 'GST', 'Late', false);
    raise exception 'FAIL 6s3: a seat was created in an active scrabble round';
  exception when sqlstate 'UF409' then null; end;
  insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(445), 'GST', 'Watcher', true);
  perform pg_temp.assert_eq('6s3 a spectator may join', (select spectator from public.players where id = pg_temp.pid(445)), true);
end $$;

-- 6s4. An unsupported clock mode is `invalid` (never a raised constraint violation) in every function that writes a patch.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSU', 45);
  v_w jsonb := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(451), 'score', 1));
begin
  perform pg_temp.assert_eq('6s4 finish', public.finish_scrabble_session('GSU', v_v, '{"clock_mode":"bogus"}'::jsonb, v_w)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6s4 move', public.apply_scrabble_move('GSU', v_v, '{"clock_mode":"bogus"}'::jsonb, v_w)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6s4 leave', public.leave_scrabble_seat('GSU', pg_temp.pid(451), v_v, '{"clock_mode":"bogus"}'::jsonb)->>'reason', 'patch_value');
  -- an unsupported phase is `invalid` too (the phase constraint would otherwise RAISE); `playing` and an omitted phase stay accepted
  perform pg_temp.assert_eq('6s4 move bogus phase', public.apply_scrabble_move('GSU', v_v, '{"phase":"bogus"}'::jsonb, v_w)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6s4 leave bogus phase', public.leave_scrabble_seat('GSU', pg_temp.pid(451), v_v,
    jsonb_build_object('phase', 'bogus', 'turn_order', jsonb_build_array(pg_temp.pid(452), pg_temp.pid(453))))->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6s4 nothing written', ((pg_temp.sess('GSU')).updated_at = v_v, (select count(*) from public.players where game_id = 'GSU'))::text, '(t,3)');
  perform pg_temp.assert_eq('6s4 both valid modes stay accepted', public.apply_scrabble_move('GSU', v_v, '{"clock_mode":"chess"}'::jsonb, v_w)->>'status', 'applied');
end $$;

-- 6k5. A reopened lobby's seat is NOT removed while the finished round's bookkeeping is still owed (it reads the score rows).
do $$
declare
  v_v timestamptz := pg_temp.mk('GSV', 46);
begin
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GSV';
  update public.games set status = 'waiting', finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GSV';
  perform pg_temp.assert_eq('6k5 owed bookkeeping', public.remove_scrabble_lobby_seat('GSV', pg_temp.pid(461))->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6k5 nothing removed', ((select count(*) from public.players where game_id = 'GSV'), (select count(*) from public.scrabble_player_state where game_id = 'GSV'),
    array_length((pg_temp.sess('GSV')).turn_order, 1))::text, '(3,3,3)');
  update public.games set finish_bookkeeping = null where id = 'GSV';
  perform pg_temp.assert_eq('6k5 once settled the removal proceeds', public.remove_scrabble_lobby_seat('GSV', pg_temp.pid(461))->>'status', 'removed');
end $$;

-- 6k6. A move on a `waiting` game's orphan session is refused (nothing applied); a finish with a removal after the game was
--      ended otherwise keeps the seat; a deal never gives a spectator a rack; the chess bank is the RESOLVED one; the turn
--      index is resolved against the new rotation.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSW2', 47);
  v_w jsonb := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(471), 'score', 5));
  v_out jsonb;
begin
  update public.games set status = 'waiting' where id = 'GSW2';
  perform pg_temp.assert_eq('6k6 move on a waiting game', public.apply_scrabble_move('GSW2', v_v, '{"status_message":"m"}'::jsonb, v_w)->>'reason', 'game_waiting');
  perform pg_temp.assert_eq('6k6 nothing applied', ((pg_temp.sess('GSW2')).updated_at = v_v, (pg_temp.st('GSW2', 47, 1)).score)::text, '(t,10)');
  -- Admin End won the race with a two-seat leave
  update public.games set status = 'finished' where id = 'GSW2';
  v_out := public.finish_scrabble_session('GSW2', v_v, '{"status_message":"x"}'::jsonb, '[]'::jsonb, pg_temp.pid(471));
  perform pg_temp.assert_eq('6k6 finishing leave after Admin End retains the seat', (v_out->>'status', (select count(*) from public.players where id = pg_temp.pid(471)))::text, '(retained,1)');
  perform pg_temp.assert_eq('6k6 a leave patch after Admin End retains the seat', public.leave_scrabble_seat('GSW2', pg_temp.pid(471), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(472), pg_temp.pid(473))))->>'status', 'retained');
  perform pg_temp.assert_eq('6k6 ...and nothing was deleted', (select count(*) from public.players where game_id = 'GSW2'), 3::bigint);
end $$;

do $$
declare
  v_row jsonb;
begin
  insert into public.games (id, title, host_token, game_type, status, scrabble_clock_mode, scrabble_clock_seconds)
    values ('GSX2', 'deal checks', 'tok-GSX2', 'scrabble', 'waiting', 'chess', 0);
  insert into public.players (id, game_id, name, spectator) values (pg_temp.pid(481), 'GSX2', 'A', false), (pg_temp.pid(482), 'GSX2', 'B', false), (pg_temp.pid(483), 'GSX2', 'Spec', true);
  v_row := jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(481), pg_temp.pid(482)), 'phase', 'playing', 'clock_mode', 'chess');
  -- a stored bank of 0 resolves to the 600-second default: a deal built for another bank is refused
  perform pg_temp.assert_eq('6k6 stored zero bank, other deal', public.start_scrabble_game('GSX2', v_row, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(481), 'clock_ms_remaining', 900000), jsonb_build_object('player_id', pg_temp.pid(482), 'clock_ms_remaining', 900000)))->>'status', 'settings_changed');
  -- a spectator is never dealt a rack or a turn
  perform pg_temp.assert_eq('6k6 a spectator in the deal', public.start_scrabble_game('GSX2',
    v_row || jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(481), pg_temp.pid(482), pg_temp.pid(483))), jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(481), 'clock_ms_remaining', 600000), jsonb_build_object('player_id', pg_temp.pid(482), 'clock_ms_remaining', 600000),
    jsonb_build_object('player_id', pg_temp.pid(483), 'clock_ms_remaining', 600000)))->>'reason', 'roster_changed');
  -- the turn index must name a seat of the new rotation
  perform pg_temp.assert_eq('6k6 turn index outside the rotation', public.start_scrabble_game('GSX2', v_row || '{"current_turn_index":2}'::jsonb, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(481), 'clock_ms_remaining', 600000), jsonb_build_object('player_id', pg_temp.pid(482), 'clock_ms_remaining', 600000)))->>'reason', 'turn_index');
  -- a rematch with fewer seats and no index starts at seat 0 (the finished session's index is not kept)
  insert into public.scrabble_sessions (game_id, turn_order, phase, current_turn_index)
    values ('GSX2', array[pg_temp.pid(481), pg_temp.pid(482), pg_temp.pid(483)], 'finished', 2);
  perform pg_temp.assert_eq('6k6 rematch deal', public.start_scrabble_game('GSX2', v_row, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(481), 'clock_ms_remaining', 600000), jsonb_build_object('player_id', pg_temp.pid(482), 'clock_ms_remaining', 600000)))->>'status', 'started');
  perform pg_temp.assert_eq('6k6 the index was resolved against the new rotation', (pg_temp.sess('GSX2')).current_turn_index, 0);
end $$;

-- 6k7. A spectator-to-seat UPDATE is refused while the round is active (a start committed after the route's check).
do $$
begin
  perform pg_temp.mk('GSZ', 95);
  update public.players set spectator = true where id = pg_temp.pid(953);
  begin
    update public.players set spectator = false where id = pg_temp.pid(953);
    raise exception 'FAIL 6k7: a spectator became a seat in an active scrabble round';
  exception when sqlstate 'UF409' then null; end;
  update public.games set status = 'finished' where id = 'GSZ';
  update public.players set spectator = false where id = pg_temp.pid(953);
  perform pg_temp.assert_eq('6k7 a finished game (Play Again resets) is not refused', (select spectator from public.players where id = pg_temp.pid(953)), false);
end $$;

-- 6k2. A JSON null aimed at a NOT NULL column is `invalid` (never a raised error) in every function that writes a patch.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSN', 28);
  v_w jsonb := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(281), 'score', 1));
begin
  perform pg_temp.assert_eq('6k2 finish', public.finish_scrabble_session('GSN', v_v, '{"current_turn_index":null}'::jsonb, v_w)->>'reason', 'null_required_column');
  perform pg_temp.assert_eq('6k2 finish: score and version unchanged', ((pg_temp.st('GSN', 28, 1)).score, (pg_temp.sess('GSN')).updated_at = v_v)::text, '(10,t)');
  perform pg_temp.assert_eq('6k2 move', public.apply_scrabble_move('GSN', v_v, '{"current_turn_index":null}'::jsonb, v_w)->>'reason', 'null_required_column');
  perform pg_temp.assert_eq('6k2 move: score and version unchanged', ((pg_temp.st('GSN', 28, 1)).score, (pg_temp.sess('GSN')).updated_at = v_v)::text, '(10,t)');
  perform pg_temp.assert_eq('6k2 leave', public.leave_scrabble_seat('GSN', pg_temp.pid(281), v_v, '{"current_turn_index":null}'::jsonb)->>'reason', 'null_required_column');
  update public.games set status = 'waiting' where id = 'GSN';
  perform pg_temp.assert_eq('6k2 start', public.start_scrabble_game('GSN', '{"phase":"playing","turn_order":[],"current_turn_index":null}'::jsonb, v_w)->>'reason', 'null_required_column');
  update public.games set status = 'active' where id = 'GSN';
  perform pg_temp.assert_eq('6k2 a null on a NULLABLE column is fine', public.apply_scrabble_move('GSN', v_v, '{"winner_player_id":null}'::jsonb, v_w)->>'status', 'applied');
  perform pg_temp.assert_eq('6k2 nothing else written', (select count(*) from public.players where game_id = 'GSN'), 3::bigint);
end $$;

-- 6l. A `waiting` game has no live round: a finish (a leave of a two-seat room whose start never flipped) cannot publish a
--     winner for it, and nothing is written. A finished session of a reopened lobby is still `already_finished`.
do $$
declare
  v_v timestamptz := pg_temp.mk('GSX', 27);
  v_out jsonb;
begin
  update public.games set status = 'waiting' where id = 'GSX';
  v_out := public.finish_scrabble_session('GSX', v_v, '{"status_message":"w"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(271), 'score', 99)));
  perform pg_temp.assert_eq('6l waiting game refused', (v_out->>'status', v_out->>'reason')::text, '(invalid,game_waiting)');
  perform pg_temp.assert_eq('6l nothing written', ((pg_temp.sess('GSX')).phase, (pg_temp.st('GSX', 27, 1)).score, (pg_temp.g('GSX')).status)::text, '(playing,10,waiting)');
  update public.games set status = 'active' where id = 'GSX';
  perform pg_temp.assert_eq('6l the same finish on an active game works', public.finish_scrabble_session('GSX', v_v, '{"status_message":"w"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(271), 'score', 99)))->>'status', 'finished');
  -- a finished session under a waiting game (reopened lobby) is still the idempotent repair answer, not `invalid`
  update public.games set status = 'waiting' where id = 'GSX';
  perform pg_temp.assert_eq('6l reopened lobby: already_finished', public.finish_scrabble_session('GSX', v_v, '{}'::jsonb, '[]'::jsonb)->>'status', 'already_finished');
end $$;

-- 6k3. The seat on turn must exist in the resulting rotation after a move or a leave; a deal is bound to the lobby it was built for.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZK1', 91);
  v_row jsonb;
  v_states jsonb;
  v_rejected timestamptz;
begin
  perform pg_temp.assert_eq('6k3 move: index past the rotation', public.apply_scrabble_move('GZK1', v_v, '{"current_turn_index":3}'::jsonb, '[]'::jsonb)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6k3 move: negative index', public.apply_scrabble_move('GZK1', v_v, '{"current_turn_index":-1}'::jsonb, '[]'::jsonb)->>'reason', 'turn_index');
  -- the STORED index is the third seat; the leave patch does not mention it: the validator reads the merged session
  update public.scrabble_sessions set current_turn_index = 2 where game_id = 'GZK1';
  v_v := (pg_temp.sess('GZK1')).updated_at;
  v_rejected := v_v;
  perform pg_temp.assert_eq('6k3 leave: rotation shortened under the STORED index', public.leave_scrabble_seat('GZK1', pg_temp.pid(913), v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(911), pg_temp.pid(912))))->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6k3 leave: another seat dropped from the rotation', public.leave_scrabble_seat('GZK1', pg_temp.pid(913), v_v,
    jsonb_build_object('current_turn_index', 0, 'turn_order', jsonb_build_array(pg_temp.pid(911), pg_temp.pid(911))))->>'reason', 'seat_order');
  perform pg_temp.assert_eq('6k3 move: replacing the dealt rotation', public.apply_scrabble_move('GZK1', v_v,
    jsonb_build_object('current_turn_index', 0, 'turn_order', jsonb_build_array(pg_temp.pid(999), pg_temp.pid(912), pg_temp.pid(913))), '[]'::jsonb)->>'reason', 'turn_order');
  perform pg_temp.assert_eq('6k3 move: null rotation seat', public.apply_scrabble_move('GZK1', v_v, '{"turn_order":[null,null,null]}'::jsonb, '[]'::jsonb)->>'reason', 'turn_index');
  -- the FINISH validates a supplied rotation too: null seats and a [2:n] lower bound are `invalid`; an omitted or valid one is fine
  perform pg_temp.assert_eq('6k3 finish: null rotation seats', public.finish_scrabble_session('GZK1', v_v, '{"turn_order":[null,null,null]}'::jsonb, '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6k3 finish: nonstandard lower bound', public.finish_scrabble_session('GZK1', v_v,
    jsonb_build_object('turn_order', '[2:4]={' || pg_temp.pid(911) || ',' || pg_temp.pid(912) || ',' || pg_temp.pid(913) || '}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6k3 move: nonstandard lower bound', public.apply_scrabble_move('GZK1', v_v,
    jsonb_build_object('turn_order', '[2:4]={' || pg_temp.pid(911) || ',' || pg_temp.pid(912) || ',' || pg_temp.pid(913) || '}'), '[]'::jsonb)->>'reason', 'turn_index');
  perform pg_temp.assert_eq('6k3 finish: zero-based lower bound', public.finish_scrabble_session('GZK1', v_v,
    jsonb_build_object('turn_order', '[0:2]={' || pg_temp.pid(911) || ',' || pg_temp.pid(912) || ',' || pg_temp.pid(913) || '}'), '[]'::jsonb)->>'reason', 'patch_value');
  perform pg_temp.assert_eq('6k3 finish: substituted seat', public.finish_scrabble_session('GZK1', v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(999), pg_temp.pid(912), pg_temp.pid(913))), '[]'::jsonb)->>'reason', 'turn_order');
  perform pg_temp.assert_eq('6k3 finish: added seat', public.finish_scrabble_session('GZK1', v_v,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(911), pg_temp.pid(912), pg_temp.pid(913), pg_temp.pid(999))), '[]'::jsonb)->>'reason', 'turn_order');
  -- checked BEFORE the fixture is rewritten: none of the rejected calls advanced the version it was claimed against
  perform pg_temp.assert_eq('6k3 nothing written', (pg_temp.sess('GZK1')).updated_at = v_rejected, true);
  update public.scrabble_sessions set current_turn_index = 0 where game_id = 'GZK1';
  v_v := (pg_temp.sess('GZK1')).updated_at;
  perform pg_temp.assert_eq('6k3 an omitted index that still names a seat is fine', public.apply_scrabble_move('GZK1', v_v, '{"status_message":"ok"}'::jsonb, '[]'::jsonb)->>'status', 'applied');
  -- start bound to the lobby read (round counter)
  insert into public.games (id, title, host_token, game_type, status, sessions_played) values ('GZK2', 'bind', 'tok-GZK2', 'scrabble', 'waiting', 4);
  insert into public.players (id, game_id, name) values (pg_temp.pid(921), 'GZK2', 'A'), (pg_temp.pid(922), 'GZK2', 'B');
  v_row := jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(921), pg_temp.pid(922)), 'phase', 'playing', 'board', pg_temp.grid());
  v_states := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(921)), jsonb_build_object('player_id', pg_temp.pid(922)));
  perform pg_temp.assert_eq('6k3 start for another lobby generation', public.start_scrabble_game('GZK2', v_row, v_states, null, true, 3)->>'status', 'round_changed');
  perform pg_temp.assert_eq('6k3 refused start wrote nothing', ((select status from public.games where id = 'GZK2'), (select count(*) from public.scrabble_sessions where game_id = 'GZK2'))::text, '(waiting,0)');
  perform pg_temp.assert_eq('6k3 start for the current lobby', public.start_scrabble_game('GZK2', v_row, v_states, null, true, 4)->>'status', 'started');
end $$;

-- 6k4. The finish's rotation is EXACTLY the locked rotation minus the leaving seat; a rack holds string tiles only.
do $$
declare
  v1 timestamptz := pg_temp.mk('GRV1', 31);
  v2 timestamptz := pg_temp.mk('GRV2', 32);
  v3 timestamptz := pg_temp.mk('GRV3', 33);
  v4 timestamptz := pg_temp.mk('GRV4', 34);
  v5 timestamptz := pg_temp.mk('GRV5', 35);
  v6 timestamptz := pg_temp.mk('GRV6', 36);
begin
  -- C (313) leaves a locked [A,B,C]
  perform pg_temp.assert_eq('6k4 duplicated seat, B dropped', public.finish_scrabble_session('GRV1', v1,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(311), pg_temp.pid(311))), '[]'::jsonb, pg_temp.pid(313))->>'reason', 'turn_order');
  perform pg_temp.assert_eq('6k4 a remaining seat dropped', public.finish_scrabble_session('GRV1', v1,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(311))), '[]'::jsonb, pg_temp.pid(313))->>'reason', 'turn_order');
  perform pg_temp.assert_eq('6k4 the leaver kept in the rotation', public.finish_scrabble_session('GRV1', v1,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(311), pg_temp.pid(312), pg_temp.pid(313))), '[]'::jsonb, pg_temp.pid(313))->>'reason', 'turn_order');
  perform pg_temp.assert_eq('6k4 reordered', public.finish_scrabble_session('GRV1', v1,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(312), pg_temp.pid(311))), '[]'::jsonb, pg_temp.pid(313))->>'reason', 'turn_order');
  perform pg_temp.assert_eq('6k4 nothing was written', (pg_temp.sess('GRV1')).updated_at = v1, true);
  -- a status-only patch (no rotation) and the explicit [A,B] are both valid; the published rotation never lists the leaver
  perform pg_temp.assert_eq('6k4 status-only patch with a leaver', public.finish_scrabble_session('GRV2', v2,
    '{"status_message":"C left"}'::jsonb, '[]'::jsonb, pg_temp.pid(323))->>'status', 'finished');
  perform pg_temp.assert_eq('6k4 status-only: rotation without the leaver', (pg_temp.sess('GRV2')).turn_order, array[pg_temp.pid(321), pg_temp.pid(322)]);
  perform pg_temp.assert_eq('6k4 explicit rotation minus the leaver', public.finish_scrabble_session('GRV3', v3,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(331), pg_temp.pid(332))), '[]'::jsonb, pg_temp.pid(333))->>'status', 'finished');
  -- without a leaver the rotation is the locked one, unchanged
  perform pg_temp.assert_eq('6k4 no leaver: reordered', public.finish_scrabble_session('GRV4', v4,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(342), pg_temp.pid(341), pg_temp.pid(343))), '[]'::jsonb)->>'reason', 'turn_order');
  perform pg_temp.assert_eq('6k4 no leaver: shortened', public.finish_scrabble_session('GRV4', v4,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(341), pg_temp.pid(342))), '[]'::jsonb)->>'reason', 'turn_order');
  perform pg_temp.assert_eq('6k4 no leaver: the locked rotation', public.finish_scrabble_session('GRV4', v4,
    jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(341), pg_temp.pid(342), pg_temp.pid(343))), '[]'::jsonb)->>'status', 'finished');
  -- racks: a null / number / object tile is refused by the finish AND the move; empty racks and '?' tiles are fine
  perform pg_temp.assert_eq('6k4 finish: null tile', public.finish_scrabble_session('GRV5', v5, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(351), 'rack', jsonb_build_array(null))))->>'reason', 'state_write');
  perform pg_temp.assert_eq('6k4 finish: numeric tile', public.finish_scrabble_session('GRV5', v5, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(351), 'rack', jsonb_build_array('A', 7))))->>'reason', 'state_write');
  perform pg_temp.assert_eq('6k4 move: null tile', public.apply_scrabble_move('GRV6', v6, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(361), 'rack', jsonb_build_array(null))))->>'reason', 'state_write');
  perform pg_temp.assert_eq('6k4 move: object tile', public.apply_scrabble_move('GRV6', v6, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(361), 'rack', jsonb_build_array(jsonb_build_object('t', 'A')))))->>'reason', 'state_write');
  perform pg_temp.assert_eq('6k4 move: string tiles incl. ? and an empty rack', public.apply_scrabble_move('GRV6', v6, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(361), 'rack', jsonb_build_array('A', '?')),
                      jsonb_build_object('player_id', pg_temp.pid(362), 'rack', '[]'::jsonb)))->>'status', 'applied');
  perform pg_temp.assert_eq('6k4 finish: string tiles incl. ?', public.finish_scrabble_session('GRV5', v5, '{}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(351), 'rack', jsonb_build_array('Q', '?'))))->>'status', 'finished');
end $$;

-- 6aa. A finishing leave is credited exactly once (the same rule as Uno): the leaver's SEAT outlives the finish transaction, is read
--      by the room-points bookkeeping and goes together with the marker (complete_finish_bookkeeping / fail_finish_bookkeeping).
--      pg_temp.bk_award stands in for awardRoomGamePoints' read (every non-spectator seat linked to a room member earns the 25
--      party-completion points of a non-competitive game) and applies it through the REAL fenced writer.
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
  select coalesce(jsonb_agg(jsonb_build_object('member_id', p.room_member_id, 'points', 25)), '[]'::jsonb) into v_awards
    from public.players p where p.game_id = gid and coalesce(p.spectator, false) = false and p.room_member_id is not null;
  return public.award_room_game_points_fenced(gid, owner, v_awards);
end $$;
create function pg_temp.seat(n int, k int) returns bigint language sql as $$ select count(*) from public.players where id = pg_temp.pid(n * 10 + k) $$;

do $$
declare
  v_v timestamptz := pg_temp.mk('GSC1', 81);
  v_o1 uuid := '00000000-0000-0000-0000-0000000000a1';
  v_o2 uuid := '00000000-0000-0000-0000-0000000000a2';
  v_o3 uuid := '00000000-0000-0000-0000-0000000000a3';
begin
  perform pg_temp.mkroom('GSC1', 81);
  perform public.finish_scrabble_session('GSC1', v_v, '{"status_message":"C left"}'::jsonb, '[]'::jsonb, pg_temp.pid(813));
  perform pg_temp.assert_eq('6aa score row gone, seat still there', ((select count(*) from public.scrabble_player_state where player_id = pg_temp.pid(813)), pg_temp.seat(81, 3))::text, '(0,1)');
  perform pg_temp.assert_eq('6aa rotation without the leaver', (pg_temp.sess('GSC1')).turn_order, array[pg_temp.pid(811), pg_temp.pid(812)]);
  perform pg_temp.assert_eq('6aa the marker names the leaver', (pg_temp.g('GSC1')).finish_bookkeeping->>'leaver', pg_temp.pid(813)::text);
  perform pg_temp.assert_eq('6aa a repeat leave waits', public.remove_scrabble_lobby_seat('GSC1', pg_temp.pid(813))->>'status', 'bookkeeping_pending');
  -- first runner fails, the retry still reads the seat
  perform public.claim_finish_bookkeeping('GSC1', 300, v_o1);
  perform pg_temp.assert_eq('6aa failed run retries', public.fail_finish_bookkeeping('GSC1', v_o1, 5), 'retry');
  perform pg_temp.assert_eq('6aa seat kept for the retry', pg_temp.seat(81, 3), 1::bigint);
  -- a second runner stalls, a third takes over; the stalled one is fenced everywhere
  perform public.claim_finish_bookkeeping('GSC1', 300, v_o2);
  update public.games set finish_bookkeeping = jsonb_set(finish_bookkeeping, '{lease_until}', to_jsonb('2020-01-01T00:00:00.000Z'::text)) where id = 'GSC1';
  perform pg_temp.assert_eq('6aa takeover', public.claim_finish_bookkeeping('GSC1', 300, v_o3)->>'status', 'claimed');
  perform pg_temp.assert_eq('6aa stale award fenced', pg_temp.bk_award('GSC1', v_o2), 'not_owner');
  perform pg_temp.assert_eq('6aa stale completion fenced', public.complete_finish_bookkeeping('GSC1', v_o2), 'not_owner');
  perform pg_temp.assert_eq('6aa stale: nothing deleted or credited', (pg_temp.seat(81, 3), pg_temp.pts(81, 3))::text, '(1,0/0)');
  perform pg_temp.assert_eq('6aa award by the owner', pg_temp.bk_award('GSC1', v_o3), 'awarded');
  perform pg_temp.assert_eq('6aa the LEAVER is credited', pg_temp.pts(81, 3), '25/1');
  perform pg_temp.assert_eq('6aa the others are credited', (pg_temp.pts(81, 1), pg_temp.pts(81, 2))::text, '(25/1,25/1)');
  perform pg_temp.assert_eq('6aa completed', public.complete_finish_bookkeeping('GSC1', v_o3), 'completed');
  perform pg_temp.assert_eq('6aa the seat went with the marker', (pg_temp.seat(81, 3), (pg_temp.g('GSC1')).finish_bookkeeping is null)::text, '(0,t)');
  perform pg_temp.assert_eq('6aa credited exactly once', (pg_temp.bk_award('GSC1', null), pg_temp.pts(81, 1), pg_temp.pts(81, 2), pg_temp.pts(81, 3))::text, '(already_awarded,25/1,25/1,25/1)');
  perform pg_temp.assert_eq('6aa repeated completion', public.complete_finish_bookkeeping('GSC1', v_o3), 'none');
  perform pg_temp.assert_eq('6aa a repeat leave afterwards', public.remove_scrabble_lobby_seat('GSC1', pg_temp.pid(813))->>'status', 'removed');
end $$;

do $$
declare
  v_v timestamptz := pg_temp.mk('GSC2', 82);
  v_o1 uuid := '00000000-0000-0000-0000-0000000000b1';
begin
  perform pg_temp.mkroom('GSC2', 82);
  perform public.finish_scrabble_session('GSC2', v_v, '{"status_message":"B left"}'::jsonb, '[]'::jsonb, pg_temp.pid(822));
  perform public.claim_finish_bookkeeping('GSC2', 300, v_o1);
  perform pg_temp.assert_eq('6aa gave up', public.fail_finish_bookkeeping('GSC2', v_o1, 1), 'gave_up');
  perform pg_temp.assert_eq('6aa gave up: seat released with the marker', (pg_temp.seat(82, 2), (pg_temp.g('GSC2')).finish_bookkeeping is null)::text, '(0,t)');
  -- a finish without a leaver: no leaver key, no seat ever deleted by the completion
  perform pg_temp.mk('GSC3', 83);
  perform public.finish_scrabble_session('GSC3', (pg_temp.sess('GSC3')).updated_at, '{}'::jsonb, '[]'::jsonb);
  perform pg_temp.assert_eq('6aa no leaver key', (pg_temp.g('GSC3')).finish_bookkeeping ? 'leaver', false);
  perform public.claim_finish_bookkeeping('GSC3', 300, v_o1);
  perform pg_temp.assert_eq('6aa completes without a leaver', public.complete_finish_bookkeeping('GSC3', v_o1), 'completed');
  perform pg_temp.assert_eq('6aa all seats kept', (select count(*) from public.players where game_id = 'GSC3'), 3::bigint);
end $$;

-- 6bk. The start is the guard of the previous round's bookkeeping, decided on the LOCKED row BEFORE any write: a finished round whose
--      post-finish bookkeeping is owed keeps its session and score rows while a start is attempted (also one whose authorization
--      predates the finish), and a fresh start is valid once the bookkeeping settles.
do $$
declare
  v_v timestamptz := pg_temp.mk('GBK9', 49);
  v_row jsonb;
  v_states jsonb;
begin
  update public.games set status = 'waiting', sessions_played = 7 where id = 'GBK9';
  update public.scrabble_sessions set phase = 'finished', status_message = 'old result' where game_id = 'GBK9';
  update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GBK9';
  v_row := jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(491), pg_temp.pid(492), pg_temp.pid(493)), 'phase', 'playing', 'status_message', 'new deal');
  v_states := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(491)), jsonb_build_object('player_id', pg_temp.pid(492)), jsonb_build_object('player_id', pg_temp.pid(493)));
  perform pg_temp.assert_eq('6bk owed: refused', public.start_scrabble_game('GBK9', v_row, v_states, null, true, 7)->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6bk owed without a bound counter: refused', public.start_scrabble_game('GBK9', v_row, v_states)->>'status', 'bookkeeping_pending');
  perform pg_temp.assert_eq('6bk owed: nothing replaced', ((pg_temp.sess('GBK9')).status_message, (pg_temp.sess('GBK9')).phase,
    (select string_agg(score::text, ',' order by player_order) from public.scrabble_player_state where game_id = 'GBK9'), (pg_temp.g('GBK9')).status)::text,
    '("old result",finished,"10,20,30",waiting)');
  perform pg_temp.assert_eq('6bk stale counter wins over the marker', public.start_scrabble_game('GBK9', v_row, v_states, null, true, 6)->>'status', 'round_changed');
  update public.games set finish_bookkeeping = null where id = 'GBK9';
  perform pg_temp.assert_eq('6bk stale counter without a marker', public.start_scrabble_game('GBK9', v_row, v_states, null, true, 6)->>'status', 'round_changed');
  perform pg_temp.assert_eq('6bk round_changed wrote nothing', ((pg_temp.sess('GBK9')).status_message, (pg_temp.g('GBK9')).status)::text, '("old result",waiting)');
  perform pg_temp.assert_eq('6bk settled: a fresh start for the current lobby', public.start_scrabble_game('GBK9', v_row, v_states, null, true, 7)->>'status', 'started');
  perform pg_temp.assert_eq('6bk settled: replaced and active', ((pg_temp.sess('GBK9')).status_message, (pg_temp.g('GBK9')).status,
    (select string_agg(score::text, ',' order by player_order) from public.scrabble_player_state where game_id = 'GBK9'))::text, '("new deal",active,"0,0,0")');
  -- a request that lost the race to a start that already ran the round (and finished it, marker owed)
  update public.games set status = 'finished', finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'GBK9';
  update public.scrabble_player_state set score = 55 where game_id = 'GBK9' and player_id = pg_temp.pid(491);
  perform pg_temp.assert_eq('6bk finished + owed: not waiting', public.start_scrabble_game('GBK9', v_row, v_states, null, true, 7)->>'status', 'not_waiting');
  perform pg_temp.assert_eq('6bk the finished round keeps its scores', (select string_agg(score::text, ',' order by player_id) from public.scrabble_player_state where game_id = 'GBK9'), '55,0,0');
end $$;

-- 6e9. A start's racks hold string tiles only (the move and the finish already require it: a null tile would fail the later score
--      tally) and its rotation is ONE-based (a `[0:1]={..}` literal keeps its lower bound and the first move answers `turn_index`).
do $$
declare
  v_a uuid := pg_temp.pid(241);
  v_b uuid := pg_temp.pid(242);
begin
  insert into public.games (id, title, host_token, game_type, status) values ('GZQ1', 'q', 'tok-GZQ1', 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values (v_a, 'GZQ1', 'A'), (v_b, 'GZQ1', 'B');
  perform pg_temp.assert_eq('6e9 a null tile in a starting rack', public.start_scrabble_game('GZQ1',
    jsonb_build_object('phase', 'playing', 'turn_order', jsonb_build_array(v_a, v_b)),
    jsonb_build_array(jsonb_build_object('player_id', v_a, 'rack', jsonb_build_array(null)), jsonb_build_object('player_id', v_b)))->>'reason', 'state_row');
  perform pg_temp.assert_eq('6e9 a numeric tile in a starting rack', public.start_scrabble_game('GZQ1',
    jsonb_build_object('phase', 'playing', 'turn_order', jsonb_build_array(v_a, v_b)),
    jsonb_build_array(jsonb_build_object('player_id', v_a, 'rack', jsonb_build_array(7)), jsonb_build_object('player_id', v_b)))->>'reason', 'state_row');
  perform pg_temp.assert_eq('6e9 a zero-based rotation literal', public.start_scrabble_game('GZQ1',
    jsonb_build_object('phase', 'playing', 'turn_order', '[0:1]={' || v_a || ',' || v_b || '}'),
    jsonb_build_array(jsonb_build_object('player_id', v_a), jsonb_build_object('player_id', v_b)))->>'reason', 'turn_order_dimensions');
  perform pg_temp.assert_eq('6e9 refused starts wrote nothing', ((select status from public.games where id = 'GZQ1'),
    (select count(*) from public.scrabble_sessions where game_id = 'GZQ1'), (select count(*) from public.scrabble_player_state where game_id = 'GZQ1'))::text, '(waiting,0,0)');
  perform pg_temp.assert_eq('6e9 omitted, empty and string-tile racks stay valid', public.start_scrabble_game('GZQ1',
    jsonb_build_object('phase', 'playing', 'turn_order', jsonb_build_array(v_a, v_b)),
    jsonb_build_array(jsonb_build_object('player_id', v_a, 'rack', jsonb_build_array('A', '?')), jsonb_build_object('player_id', v_b, 'rack', '[]'::jsonb)))->>'status', 'started');
end $$;

-- 6e8. The bag holds tile strings and a board cell is empty or a tile object with a string letter (a null / numeric entry is
--      stored today and breaks the move that later draws or reads it): invalid in the move, the finish, the leave and the start.
do $$
declare
  v_v timestamptz := pg_temp.mk('GZJ3', 72);
  v_cell jsonb := '{"letter":7,"isBlank":false}';
begin
  perform pg_temp.assert_eq('6e8 move: null tile in the bag', public.apply_scrabble_move('GZJ3', v_v, '{"bag":[null]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 move: numeric tile in the bag', public.apply_scrabble_move('GZJ3', v_v, '{"bag":["A",1]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 move: object tile in the bag', public.apply_scrabble_move('GZJ3', v_v, '{"bag":[{"letter":"A"}]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 finish: null tile in the bag', public.finish_scrabble_session('GZJ3', v_v, '{"bag":[null]}'::jsonb, '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 move: numeric letter on the board', public.apply_scrabble_move('GZJ3', v_v,
    jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{7,7}', v_cell)), '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 move: a string cell', public.apply_scrabble_move('GZJ3', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{7,7}', '"A"')), '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 move: a cell without a letter', public.apply_scrabble_move('GZJ3', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{7,7}', '{"isBlank":true}')), '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 move: a null letter', public.apply_scrabble_move('GZJ3', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{7,7}', '{"letter":null}')), '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 finish: numeric letter on the board', public.finish_scrabble_session('GZJ3', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{7,7}', v_cell)), '[]'::jsonb)->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 leave: numeric letter on the board', public.leave_scrabble_seat('GZJ3', pg_temp.pid(722), v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{7,7}', v_cell), 'turn_order', '[]'::jsonb))->>'reason', 'json_shape');
  perform pg_temp.assert_eq('6e8 nothing written', (pg_temp.sess('GZJ3')).updated_at = v_v, true);
  perform pg_temp.assert_eq('6e8 string tiles, an empty bag and tile cells are valid', public.apply_scrabble_move('GZJ3', v_v,
    jsonb_build_object('bag', '["A","?","B"]'::jsonb, 'board', jsonb_set(pg_temp.grid(), '{7,7}', '{"letter":"A","isBlank":false}')), '[]'::jsonb)->>'status', 'applied');
  perform pg_temp.assert_eq('6e8 empty bag', public.apply_scrabble_move('GZJ3', (pg_temp.sess('GZJ3')).updated_at, '{"bag":[]}'::jsonb, '[]'::jsonb)->>'status', 'applied');
end $$;

select pg_temp.assert_eq('priv deal public', has_function_privilege('public', 'public.start_scrabble_game(text, jsonb, jsonb, text, boolean, integer)', 'execute'), false);

rollback;
