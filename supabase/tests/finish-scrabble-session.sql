-- Repeatable test for public.finish_scrabble_session() and public.apply_scrabble_move()
-- (supabase/migrations/20261204200000_finish_scrabble_session.sql, and the version trigger of 20261204190000).
--
--   psql "$DB" -v ON_ERROR_STOP=1 -f supabase/tests/finish-scrabble-session.sql
-- One transaction, rolled back at the end. Any failed assertion raises and exits non-zero. Run against a fully migrated
-- database. The concurrent cases (a double finish, a move racing a finish, ...) are in finish-scrabble-session-locks.sh.
--
-- Cases: a normal finish applies the session patch, the final phase (in the SAME update), the final scores / mover state and the
-- games flip atomically (and completes an interrupted departure: the state rows of seats outside the rotation are deleted); a
-- finished round is `lost` for any further call (nothing re-tallied, rewritten or published); a stale version is `lost` and changes nothing; a finish decided about another round / an older time limit is `lost`; malformed payloads are
-- `invalid` and change nothing; the tiles of the round are conserved by every step; a move is applied only to an ACTIVE game; the
-- next turn's clock is stamped under the locks; NULL arguments raise; privileges (anon / authenticated denied, service_role allowed).

begin;

create function pg_temp.assert_eq(label text, got anyelement, want anyelement) returns void language plpgsql as $$
begin
  if got is distinct from want then
    raise exception 'FAIL %: got %, want %', label, got, want;
  end if;
end $$;

create function pg_temp.pid(n int) returns uuid language sql as $$ select ('00000000-0000-0000-0000-000000000' || lpad(n::text, 3, '0'))::uuid $$;

-- A live Scrabble game <gid>: players n*10+1..3, a session, three player-state rows (scores 10 / 20 / 30; racks A B / C / empty).
create function pg_temp.mk(gid text, n int) returns timestamptz language plpgsql as $$
begin
  insert into public.games (id, title, host_token, game_type, status) values (gid, 'finish test', 'tok-' || gid, 'scrabble', 'waiting');
  insert into public.players (id, game_id, name) values
    (pg_temp.pid(n * 10 + 1), gid, 'A'), (pg_temp.pid(n * 10 + 2), gid, 'B'), (pg_temp.pid(n * 10 + 3), gid, 'C');
  update public.games set status = 'active' where id = gid;
  insert into public.scrabble_sessions (game_id, turn_order, phase, status_message, turn_deadline_at, turn_started_at)
    values (gid, array[pg_temp.pid(n * 10 + 1), pg_temp.pid(n * 10 + 2), pg_temp.pid(n * 10 + 3)], 'playing', 'playing', now(), now());
  insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values
    (gid, pg_temp.pid(n * 10 + 1), '["A","B"]', 10, 0), (gid, pg_temp.pid(n * 10 + 2), '["C"]', 20, 1),
    (gid, pg_temp.pid(n * 10 + 3), '[]', 30, 2);
  return (select updated_at from public.scrabble_sessions where game_id = gid);
end $$;

-- the empty 15 x 15 board (what emptyScrabbleBoard() builds), and the same with one tile placed
create function pg_temp.grid() returns jsonb language sql as $$
  select jsonb_agg((select jsonb_agg('null'::jsonb) from generate_series(1, 15))) from generate_series(1, 15) $$;
create function pg_temp.grid_with(letter text) returns jsonb language sql as $$
  select jsonb_set(pg_temp.grid(), '{7,7}', jsonb_build_object('letter', letter, 'isBlank', false)) $$;

create function pg_temp.sess(gid text) returns public.scrabble_sessions language sql as $$ select * from public.scrabble_sessions where game_id = gid $$;
create function pg_temp.g(gid text) returns public.games language sql as $$ select * from public.games where id = gid $$;
create function pg_temp.st(gid text, n int, k int) returns public.scrabble_player_state language sql as $$
  select * from public.scrabble_player_state where game_id = gid and player_id = pg_temp.pid(n * 10 + k) $$;
create function pg_temp.finish(gid text, v timestamptz, patch jsonb, states jsonb) returns text language sql as $$
  select public.finish_scrabble_session(gid, v, patch, states)->>'status' $$;
create function pg_temp.finish(gid text, v timestamptz, patch text, states text) returns text language sql as $$
  select pg_temp.finish(gid, v, patch::jsonb, states::jsonb) $$;
create function pg_temp.finish(gid text, v timestamptz, patch jsonb, states text) returns text language sql as $$
  select pg_temp.finish(gid, v, patch, states::jsonb) $$;
create function pg_temp.move(gid text, v timestamptz, patch jsonb, states jsonb) returns text language sql as $$
  select public.apply_scrabble_move(gid, v, patch, states)->>'status' $$;
create function pg_temp.move(gid text, v timestamptz, patch text, states text) returns text language sql as $$
  select pg_temp.move(gid, v, patch::jsonb, states::jsonb) $$;
create function pg_temp.move(gid text, v timestamptz, patch jsonb, states text) returns text language sql as $$
  select pg_temp.move(gid, v, patch, states::jsonb) $$;
create function pg_temp.move(gid text, v timestamptz, patch text, states jsonb) returns text language sql as $$
  select pg_temp.move(gid, v, patch::jsonb, states) $$;
create function pg_temp.finish(gid text, v timestamptz, patch text, states jsonb) returns text language sql as $$
  select pg_temp.finish(gid, v, patch::jsonb, states) $$;

-- Every UPDATE of a session row is logged: a finish must publish its patch AND its final phase in ONE update.
create temp table session_log (seq serial, game_id text, old_phase text, new_phase text, new_message text, new_deadline timestamptz);
create function pg_temp.log_session() returns trigger language plpgsql as $$
begin
  insert into session_log (game_id, old_phase, new_phase, new_message, new_deadline) values (new.game_id, old.phase, new.phase, new.status_message, new.turn_deadline_at);
  return new;
end $$;
create trigger zz_log_session after update on public.scrabble_sessions for each row execute function pg_temp.log_session();

-- 1. Normal finish: ONE session update carries the patch and the final phase.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS1', 1);
  v_out jsonb;
begin
  delete from session_log;
  v_out := public.finish_scrabble_session(
    'GS1', v_v,
    jsonb_build_object('winner_player_id', pg_temp.pid(13), 'is_tie', false, 'status_message', 'C wins', 'consecutive_passes', 6),
    jsonb_build_array(
      jsonb_build_object('player_id', pg_temp.pid(11), 'score', 5),
      jsonb_build_object('player_id', pg_temp.pid(12), 'score', 18, 'clock_ms_remaining', 0, 'timed_out', true),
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
  perform pg_temp.assert_eq('1 B state', ((pg_temp.st('GS1', 1, 2)).score, (pg_temp.st('GS1', 1, 2)).clock_ms_remaining, (pg_temp.st('GS1', 1, 2)).timed_out)::text, '(18,0,t)');
  perform pg_temp.assert_eq('1 score C', (pg_temp.st('GS1', 1, 3)).score, 40);
  perform pg_temp.assert_eq('1 game finished', (pg_temp.g('GS1')).status, 'finished');
  perform pg_temp.assert_eq('1 finished_at', (pg_temp.g('GS1')).finished_at is not null, true);
  perform pg_temp.assert_eq('1 marker', ((pg_temp.g('GS1')).finish_bookkeeping->>'finished_at')::timestamptz, (pg_temp.g('GS1')).finished_at);
  perform pg_temp.assert_eq('1 marker attempts', (pg_temp.g('GS1')).finish_bookkeeping->>'attempts', '0');
  perform pg_temp.assert_eq('1 ONE session update', (select count(*) from session_log where game_id = 'GS1'), 1::bigint);
  perform pg_temp.assert_eq('1 that update is the final one', (select (old_phase, new_phase, new_message, new_deadline)::text from session_log where game_id = 'GS1'), '(playing,finished,"C wins",)');
  perform pg_temp.assert_eq('1 the version advanced', (pg_temp.sess('GS1')).updated_at > v_v, true);
end $$;

-- 1b. Every seat is in the rotation: a finish deletes no state row.
do $$
begin
  perform pg_temp.assert_eq('1b all three seats kept', (select count(*) from public.scrabble_player_state where game_id = 'GS1'), 3::bigint);
end $$;

-- 2. A finished round is `lost` for any further call: nothing is re-tallied, rewritten or published (a bare request, a stale gameplay
--    payload, one built against the current version), whether or not the games row is published.
do $$
declare
  v_out jsonb;
  v_v timestamptz;
begin
  v_out := public.finish_scrabble_session('GS1', (pg_temp.sess('GS1')).updated_at, '{"status_message":"again"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(11), 'score', -999)));
  perform pg_temp.assert_eq('2 status', v_out->>'status' || ',' || (v_out->>'games_flipped'), 'lost,false');
  perform pg_temp.assert_eq('2 score kept', (pg_temp.st('GS1', 1, 1)).score, 5);
  perform pg_temp.assert_eq('2 message kept', (pg_temp.sess('GS1')).status_message, 'C wins');
  perform pg_temp.assert_eq('2 a bare request on a published round', pg_temp.finish('GS1', (pg_temp.sess('GS1')).updated_at, '{}', '[]'), 'lost');

  -- a session a leave finished while the games row is still active: lost as well; this function publishes nothing for it
  v_v := pg_temp.mk('GS3', 3);
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GS3';
  v_out := public.finish_scrabble_session('GS3', (pg_temp.sess('GS3')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(31), 'score', -1)));
  perform pg_temp.assert_eq('3 finished session, game still active: lost', v_out->>'status' || ',' || (v_out->>'games_flipped'), 'lost,false');
  perform pg_temp.assert_eq('3 nothing published', (pg_temp.g('GS3')).status, 'active');
  perform pg_temp.assert_eq('3 no marker owed', (pg_temp.g('GS3')).finish_bookkeeping is null, true);
  perform pg_temp.assert_eq('3 scores untouched', (pg_temp.st('GS3', 3, 1)).score, 10);
  perform pg_temp.assert_eq('3 a bare request is lost too', pg_temp.finish('GS3', (pg_temp.sess('GS3')).updated_at, '{}', '[]'), 'lost'); -- the CURRENT version (the leave advanced it), so only the finished phase can make it lost
  perform pg_temp.assert_eq('3 still nothing published', (pg_temp.g('GS3')).status, 'active');
end $$;

-- 3b. A MALFORMED request is `invalid` and changes nothing, also against a finished session (the structural validation comes first).
do $$
declare
  v_v timestamptz := pg_temp.mk('GS3B', 33);
begin
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GS3B';
  perform pg_temp.assert_eq('3b patch as an array', public.finish_scrabble_session('GS3B', v_v, '[]'::jsonb, '[]'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('3b state writes as an object', public.finish_scrabble_session('GS3B', v_v, '{}'::jsonb, '{}'::jsonb)->>'status', 'invalid');
  perform pg_temp.assert_eq('3b an unknown patch column', pg_temp.finish('GS3B', v_v, '{"nope":1}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b a protected patch column', pg_temp.finish('GS3B', v_v, '{"phase":"playing"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b a mistyped bag', pg_temp.finish('GS3B', v_v, '{"bag":"ABC"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b a malformed state write', pg_temp.finish('GS3B', v_v, '{}', '[{"player_id":"nope"}]'), 'invalid');
  perform pg_temp.assert_eq('3b a duplicated state write', pg_temp.finish('GS3B', v_v, '{}', jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(331), 'score', 1), jsonb_build_object('player_id', pg_temp.pid(331), 'score', 2))), 'invalid');
  perform pg_temp.assert_eq('3b an unconvertible winner', pg_temp.finish('GS3B', v_v, '{"winner_player_id":"not-a-uuid"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b an unconvertible turn_order', pg_temp.finish('GS3B', v_v, '{"turn_order":"nope"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b the game was not flipped', (pg_temp.g('GS3B')).status, 'active');
  perform pg_temp.assert_eq('3b no marker was left', (pg_temp.g('GS3B')).finish_bookkeeping is null, true);
end $$;

-- 3d. A state write naming a player WITHOUT a state row in this game (nobody, or a player of ANOTHER game) is `invalid` at the
--     current version, and a winner of another game is `invalid`: nothing is written, flipped or marked.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS3D', 35);
  v_out jsonb;
begin
  perform pg_temp.mk('GS3E', 36);
  v_out := public.finish_scrabble_session('GS3D', v_v, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(999), 'score', 5)));
  perform pg_temp.assert_eq('3d unknown player', v_out->>'status' || ',' || (v_out->>'reason') || ',' || (v_out->>'games_flipped'), 'invalid,state_write,false');
  v_out := public.finish_scrabble_session('GS3D', v_v, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(361), 'score', 5)));
  perform pg_temp.assert_eq('3d player of another game', v_out->>'status' || ',' || (v_out->>'reason') || ',' || (v_out->>'games_flipped'), 'invalid,state_write,false');
  v_out := public.finish_scrabble_session('GS3D', v_v, '{}'::jsonb, jsonb_build_array(
    jsonb_build_object('player_id', pg_temp.pid(351), 'score', 5), jsonb_build_object('player_id', pg_temp.pid(361), 'score', 5)));
  perform pg_temp.assert_eq('3d one foreign write among valid ones', v_out->>'status', 'invalid');
  v_out := public.finish_scrabble_session('GS3D', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(361)), '[]'::jsonb);
  perform pg_temp.assert_eq('3d a winner of another game', v_out->>'status' || ',' || (v_out->>'reason') || ',' || (v_out->>'games_flipped'), 'invalid,winner,false');
  perform pg_temp.assert_eq('3d the game was not flipped', (pg_temp.g('GS3D')).status, 'active');
  perform pg_temp.assert_eq('3d no marker was left', (pg_temp.g('GS3D')).finish_bookkeeping is null, true);
  perform pg_temp.assert_eq('3d no score was applied', (pg_temp.st('GS3D', 35, 1)).score, 10);
end $$;

-- 3f. A finish that lost its claim to a leave is `lost` (a 409), not `invalid`: the leaver's state row is gone, so the stale payload's
--     state write would fail its target check, but the version is compared first for a round that is still live.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS3F', 37);
  v_out jsonb;
begin
  delete from public.scrabble_player_state where game_id = 'GS3F' and player_id = pg_temp.pid(371);
  update public.scrabble_sessions set status_message = 'someone left' where game_id = 'GS3F';
  v_out := public.finish_scrabble_session('GS3F', v_v, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(371), 'score', 5)));
  perform pg_temp.assert_eq('3f a stale finish naming a departed player is lost', v_out->>'status' || ',' || (v_out->>'games_flipped'), 'lost,false');
  perform pg_temp.assert_eq('3f nothing was published', (pg_temp.g('GS3F')).status, 'active');
  v_out := public.finish_scrabble_session('GS3F', (pg_temp.sess('GS3F')).updated_at, '{}'::jsonb, jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(371), 'score', 5)));
  perform pg_temp.assert_eq('3f a current finish naming a departed player is still invalid', v_out->>'status' || ',' || (v_out->>'reason'), 'invalid,state_write');
end $$;

-- 3j. An INTERRUPTED DEPARTURE does not block a finish: a leave committed the shrunken rotation (A, B) and stopped before deleting
--     C's state row. The finish retry completes the departure in the same transaction: C's row is deleted, only the seated players'
--     rows are written, and the round publishes (the retry is not `lost` forever). A finish that is lost, invalid or rejected for its
--     rotation deletes nothing.
do $$
declare
  v_out jsonb;
  v_v timestamptz;
begin
  perform pg_temp.mk('GS3J', 41);
  update public.scrabble_sessions set turn_order = array[pg_temp.pid(411), pg_temp.pid(412)] where game_id = 'GS3J';
  select updated_at into v_v from public.scrabble_sessions where game_id = 'GS3J';
  -- nothing is deleted by a finish that does not apply
  perform pg_temp.assert_eq('3j a stale version is lost', pg_temp.finish('GS3J', v_v - interval '1 microsecond', '{}', '[]'), 'lost');
  perform pg_temp.assert_eq('3j a changed rotation is invalid', pg_temp.finish('GS3J', v_v, jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(411), pg_temp.pid(412), pg_temp.pid(413))), '[]'), 'invalid');
  perform pg_temp.assert_eq('3j a malformed payload is invalid', pg_temp.finish('GS3J', v_v, '{"bag":"x"}', '[]'), 'invalid');
  -- a winner must be a seat of the LOCKED rotation: C left the rotation but still has a players row (the leave has not deleted it yet)
  v_out := public.finish_scrabble_session('GS3J', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(413)), '[]'::jsonb);
  perform pg_temp.assert_eq('3j a winner outside the rotation is invalid', v_out->>'status' || ',' || (v_out->>'reason'), 'invalid,winner');
  v_out := public.apply_scrabble_move('GS3J', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(413)), '[]'::jsonb);
  perform pg_temp.assert_eq('3j a move naming a winner outside the rotation is invalid', v_out->>'status' || ',' || (v_out->>'reason'), 'invalid,winner');
  perform pg_temp.assert_eq('3j a winner outside the rotation changed nothing', (pg_temp.sess('GS3J')).updated_at, v_v);
  perform pg_temp.assert_eq('3j the departing row is still there', (select count(*) from public.scrabble_player_state where game_id = 'GS3J'), 3::bigint);
  perform pg_temp.assert_eq('3j nothing was published', (pg_temp.g('GS3J')).status, 'active');
  v_out := public.finish_scrabble_session('GS3J', v_v, jsonb_build_object('status_message', 'done', 'winner_player_id', pg_temp.pid(412)),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(411), 'score', 11), jsonb_build_object('player_id', pg_temp.pid(412), 'score', 22)));
  perform pg_temp.assert_eq('3j the finish publishes', v_out->>'status' || ',' || (v_out->>'games_flipped'), 'finished,true');
  perform pg_temp.assert_eq('3j the departing row was deleted', (select count(*) from public.scrabble_player_state where game_id = 'GS3J' and player_id = pg_temp.pid(413)), 0::bigint);
  perform pg_temp.assert_eq('3j the seated rows were written', ((pg_temp.st('GS3J', 41, 1)).score, (pg_temp.st('GS3J', 41, 2)).score)::text, '(11,22)');
  perform pg_temp.assert_eq('3j the game is published with its marker', (pg_temp.g('GS3J')).status || ',' || ((pg_temp.g('GS3J')).finish_bookkeeping is not null), 'finished,true');
  perform pg_temp.assert_eq('3j a winner inside the rotation is published', (pg_temp.sess('GS3J')).winner_player_id, pg_temp.pid(412));
  perform pg_temp.assert_eq('3j the rotation is unchanged', (pg_temp.sess('GS3J')).turn_order, array[pg_temp.pid(411), pg_temp.pid(412)]);
end $$;

-- 3k. Tiles are counted over the racks the finish KEEPS: C left the rotation (its row survives only until the finish deletes it). A
--     call that moves the bag's tile into C's rack would be "conserved" if C's rack were counted, and the finish would then delete
--     that rack and publish a round that dropped a tile. A write to a seat outside the rotation is `invalid` (finish and move alike),
--     and C's pre-existing rack is no part of the round a normal finish compares.
do $$
declare
  v_v timestamptz;
begin
  perform pg_temp.mk('GS3K', 42);
  update public.scrabble_sessions set turn_order = array[pg_temp.pid(421), pg_temp.pid(422)], bag = '["X"]' where game_id = 'GS3K';
  update public.scrabble_player_state set rack = '["C"]' where game_id = 'GS3K' and player_id = pg_temp.pid(423);
  select updated_at into v_v from public.scrabble_sessions where game_id = 'GS3K';
  perform pg_temp.assert_eq('3k a tile moved into the departed rack is invalid', pg_temp.finish('GS3K', v_v, '{"bag":[]}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(423), 'rack', jsonb_build_array('C', 'X')))), 'invalid');
  perform pg_temp.assert_eq('3k a move into the departed rack is invalid', pg_temp.move('GS3K', v_v, '{"bag":[]}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(423), 'rack', jsonb_build_array('C', 'X')))), 'invalid');
  perform pg_temp.assert_eq('3k a dropped bag tile is invalid', pg_temp.finish('GS3K', v_v, '{"bag":[]}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3k nothing was published', (pg_temp.g('GS3K')).status || ',' || (pg_temp.sess('GS3K')).updated_at::text, 'active,' || v_v::text);
  perform pg_temp.assert_eq('3k the departed rack is untouched', (pg_temp.st('GS3K', 42, 3)).rack, '["C"]'::jsonb);
  -- the seated racks still conserve: the bag tile may move into a SEATED rack
  perform pg_temp.assert_eq('3k a tile moved into a seated rack is fine', pg_temp.finish('GS3K', v_v, '{"bag":[]}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(421), 'rack', jsonb_build_array('A', 'B', 'X')))), 'finished');
  perform pg_temp.assert_eq('3k the departed row was deleted', (select count(*) from public.scrabble_player_state where game_id = 'GS3K' and player_id = pg_temp.pid(423)), 0::bigint);
end $$;

-- 4. Stale version: lost, nothing written.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS4', 4);
  v_out jsonb;
begin
  v_out := public.finish_scrabble_session('GS4', v_v - interval '1 microsecond', '{"status_message":"stale"}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(41), 'score', 99)));
  perform pg_temp.assert_eq('4 status', v_out->>'status', 'lost');
  perform pg_temp.assert_eq('4 phase', (pg_temp.sess('GS4')).phase, 'playing');
  perform pg_temp.assert_eq('4 score', (pg_temp.st('GS4', 4, 1)).score, 10);
  perform pg_temp.assert_eq('4 game active', (pg_temp.g('GS4')).status, 'active');
  perform pg_temp.assert_eq('4 no marker', (pg_temp.g('GS4')).finish_bookkeeping is null, true);
end $$;

-- 5. Malformed payloads: invalid, nothing written.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS5', 5);
  p1 text := '00000000-0000-0000-0000-000000000051';
begin
  perform pg_temp.assert_eq('5a protected column', pg_temp.finish('GS5', v_v, '{"game_id":"X"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5b phase', pg_temp.finish('GS5', v_v, '{"phase":"playing"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5c version', pg_temp.finish('GS5', v_v, '{"updated_at":"2020-01-01"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5d unknown column', pg_temp.finish('GS5', v_v, '{"nope":1}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5e patch shape', pg_temp.finish('GS5', v_v, '[]', '[]'), 'invalid');
  perform pg_temp.assert_eq('5f states shape', pg_temp.finish('GS5', v_v, '{}', '{}'), 'invalid');
  perform pg_temp.assert_eq('5g bad player id', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"x","score":1}]'), 'invalid');
  perform pg_temp.assert_eq('5h unknown state key', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"' || p1 || '","id":"x"}]'), 'invalid');
  perform pg_temp.assert_eq('5i score type', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"' || p1 || '","score":"9"}]'), 'invalid');
  perform pg_temp.assert_eq('5j rack type', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"' || p1 || '","rack":"A"}]'), 'invalid');
  perform pg_temp.assert_eq('5k timed_out type', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"' || p1 || '","timed_out":1}]'), 'invalid');
  perform pg_temp.assert_eq('5l the turn timing is the finish''s own', pg_temp.finish('GS5', v_v, '{"turn_deadline_at":null}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5m the turn start is the finish''s own', pg_temp.finish('GS5', v_v, '{"turn_started_at":null}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5n null player id', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":null,"score":99}]'), 'invalid');
  perform pg_temp.assert_eq('5o numeric player id', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":5,"score":99}]'), 'invalid');
  perform pg_temp.assert_eq('5p non-object element', pg_temp.finish('GS5', v_v, '{}', '[null]'), 'invalid');
  perform pg_temp.assert_eq('5q duplicate player id', pg_temp.finish('GS5', v_v, '{}',
    '[{"player_id":"' || p1 || '","score":1},{"player_id":"' || p1 || '","score":2}]'), 'invalid');
  perform pg_temp.assert_eq('5r unknown player (no state row in this game)', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"00000000-0000-0000-0000-000000000999","score":1}]'), 'invalid');
  perform pg_temp.assert_eq('5s null in a rack', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"' || p1 || '","rack":["A",null]}]'), 'invalid');
  perform pg_temp.assert_eq('5t numeric tile in a rack', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"' || p1 || '","rack":["A",1]}]'), 'invalid');
  perform pg_temp.assert_eq('5u JSON null into a NOT NULL column', pg_temp.finish('GS5', v_v, '{"bag":null}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5v bad clock mode', pg_temp.finish('GS5', v_v, '{"clock_mode":"blitz"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5w unconvertible value', pg_temp.finish('GS5', v_v, '{"winner_player_id":"not-a-uuid"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5w2 a winner who is no player (foreign key)', pg_temp.finish('GS5', v_v, '{"winner_player_id":"00000000-0000-0000-0000-000000000999"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5w3 a winner of another game', pg_temp.finish('GS5', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(11)), '[]'), 'invalid');
  perform pg_temp.assert_eq('5x missing game', pg_temp.finish('NOPE', v_v, '{}', '[]'), 'invalid');
  perform pg_temp.assert_eq('5y a player of another game', pg_temp.finish('GS5', v_v, '{}', '[{"player_id":"' || pg_temp.pid(11) || '","score":1}]'), 'invalid');
  -- nothing above wrote anything
  perform pg_temp.assert_eq('5 nothing written', (pg_temp.sess('GS5')).phase, 'playing');
  perform pg_temp.assert_eq('5 still active', (pg_temp.g('GS5')).status, 'active');
  perform pg_temp.assert_eq('5 version unchanged', (pg_temp.sess('GS5')).updated_at, v_v);
  perform pg_temp.assert_eq('5 scores unchanged', (pg_temp.st('GS5', 5, 1)).score, 10);
  perform pg_temp.assert_eq('5 no marker', (pg_temp.g('GS5')).finish_bookkeeping is null, true);
end $$;

-- 6. Round identity: a finish decided about another round is lost; a replayed (waiting) game is never re-finished.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS6', 6);
begin
  update public.games set session_started_at = '2026-02-01T00:00:00Z', sessions_played = 3, game_duration_seconds = 120 where id = 'GS6';
  perform pg_temp.assert_eq('6 other round (started_at)', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"session_started_at":"2026-01-01T00:00:00Z"}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 other round (sessions_played)', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":2}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 the mismatch is flagged as a round', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":2}')->>'reason', 'round');
  perform pg_temp.assert_eq('6 a stale version has no round reason', public.finish_scrabble_session('GS6', v_v - interval '1 microsecond', '{}', '[]')->>'reason', null);
  perform pg_temp.assert_eq('6 round shape', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"x":1}')->>'status', 'invalid');
  perform pg_temp.assert_eq('6 round is an array', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '[1]')->>'status', 'invalid');
  perform pg_temp.assert_eq('6 text sessions_played', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":"bad"}')->>'status', 'invalid');
  perform pg_temp.assert_eq('6 fractional sessions_played', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":1.5}')->>'status', 'invalid');
  perform pg_temp.assert_eq('6 huge sessions_played', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":99999999999}')->>'status', 'invalid');
  -- a value that fits the 32-bit column is a well-formed round field: it names another round (`lost`), never `invalid`
  perform pg_temp.assert_eq('6 ten-digit sessions_played is lost, not invalid', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":1000000000}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 ten-digit duration is lost, not invalid', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"game_duration_seconds":1000000000}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 unparsable started_at', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"session_started_at":"not a date"}')->>'status', 'invalid');
  perform pg_temp.assert_eq('6 numeric started_at', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"session_started_at":5}')->>'status', 'invalid');
  perform pg_temp.assert_eq('6 text duration', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"game_duration_seconds":"x"}')->>'status', 'invalid');
  perform pg_temp.assert_eq('6 explicit null is compared (the game has a value)', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":null}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 older time limit (an extension happened)', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"game_duration_seconds":60}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 nothing written', (pg_temp.sess('GS6')).phase, 'playing');
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GS6';
  perform pg_temp.assert_eq('6 already finished but another round', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":2}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 game untouched', (pg_temp.g('GS6')).status, 'active');
  perform pg_temp.assert_eq('6 matching round, finished session', public.finish_scrabble_session('GS6', v_v, '{}', '[]',
    '{"sessions_played":3,"session_started_at":"2026-02-01T00:00:00Z","game_duration_seconds":120}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 not published by it', (pg_temp.g('GS6')).status, 'active');
  -- a replayed game (back to waiting, the old finished session left in place) is never re-finished
  update public.games set status = 'waiting', finished_at = null, finish_bookkeeping = null where id = 'GS6';
  perform pg_temp.assert_eq('6 replay: no flip', public.finish_scrabble_session('GS6', v_v, '{}', '[]')->>'games_flipped', 'false');
  perform pg_temp.assert_eq('6 replay: still waiting', (pg_temp.g('GS6')).status, 'waiting');
  perform pg_temp.assert_eq('6 replay: no marker', (pg_temp.g('GS6')).finish_bookkeeping is null, true);
end $$;

-- 7. A game that was already ended otherwise (Admin End) keeps its finished_at: the finish still lands on the session, flips nothing;
--    a GAMEPLAY finish (a patch or state writes) writes nothing over the published result; a waiting game cannot be finished.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS7', 7);
  v_at timestamptz := '2026-01-01T00:00:00Z';
  v_out jsonb;
begin
  update public.games set status = 'finished', finished_at = v_at where id = 'GS7';
  v_out := public.finish_scrabble_session('GS7', v_v, '{"status_message":"late"}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(71), 'score', 99)));
  perform pg_temp.assert_eq('7 gameplay finish on an ended game', v_out->>'status' || '/' || (v_out->>'reason'), 'lost/game_ended');
  perform pg_temp.assert_eq('7 nothing written', ((pg_temp.sess('GS7')).phase, (pg_temp.st('GS7', 7, 1)).score)::text, '(playing,10)');
  v_out := public.finish_scrabble_session('GS7', v_v, '{}', '[]');
  perform pg_temp.assert_eq('7 bare finalization lands', v_out->>'status' || '/' || (v_out->>'games_flipped'), 'finished/false');
  perform pg_temp.assert_eq('7 session finished', (pg_temp.sess('GS7')).phase, 'finished');
  perform pg_temp.assert_eq('7 finished_at kept', (pg_temp.g('GS7')).finished_at, v_at);
  perform pg_temp.assert_eq('7 no marker written for a flip that did not happen', (pg_temp.g('GS7')).finish_bookkeeping is null, true);
  perform pg_temp.assert_eq('7 the reported time is the stored one', (v_out->>'finished_at')::timestamptz, v_at);

  v_v := pg_temp.mk('GS7B', 8);
  update public.games set status = 'waiting' where id = 'GS7B';
  v_out := public.finish_scrabble_session('GS7B', v_v, '{"status_message":"x"}', '[]');
  perform pg_temp.assert_eq('7 a waiting game has no live round', v_out->>'status' || '/' || (v_out->>'reason'), 'invalid/game_waiting');
  perform pg_temp.assert_eq('7 waiting: nothing written', ((pg_temp.sess('GS7B')).phase, (pg_temp.g('GS7B')).status)::text, '(playing,waiting)');
end $$;

-- 8. Int4 range: scores / clocks are validated against the signed 32-bit range of their columns.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS8', 9);
  p1 text := '00000000-0000-0000-0000-000000000091';
begin
  perform pg_temp.assert_eq('8 max int4 score', pg_temp.finish('GS8', v_v, '{}', '[{"player_id":"' || p1 || '","score":2147483648}]'), 'invalid');
  perform pg_temp.assert_eq('8 min int4 - 1 score', pg_temp.finish('GS8', v_v, '{}', '[{"player_id":"' || p1 || '","score":-2147483649}]'), 'invalid');
  perform pg_temp.assert_eq('8 fractional score', pg_temp.finish('GS8', v_v, '{}', '[{"player_id":"' || p1 || '","score":1.5}]'), 'invalid');
  perform pg_temp.assert_eq('8 huge clock', pg_temp.finish('GS8', v_v, '{}', '[{"player_id":"' || p1 || '","clock_ms_remaining":99999999999}]'), 'invalid');
  perform pg_temp.assert_eq('8 nothing written', (pg_temp.sess('GS8')).phase, 'playing');
  perform pg_temp.assert_eq('8 int4 limits are accepted', pg_temp.finish('GS8', v_v, '{}',
    '[{"player_id":"' || p1 || '","score":2147483647},{"player_id":"00000000-0000-0000-0000-000000000092","score":-2147483648,"clock_ms_remaining":null}]'), 'finished');
  perform pg_temp.assert_eq('8 stored', ((pg_temp.st('GS8', 9, 1)).score, (pg_temp.st('GS8', 9, 2)).score)::text, '(2147483647,-2147483648)');
end $$;

-- 9. apply_scrabble_move: the session claim and the mover's state commit together.
do $$
declare
  v_v timestamptz := pg_temp.mk('GM1', 11);
  v_v2 timestamptz;
  v_out jsonb;
begin
  -- a play: one tile leaves the mover's rack (A B -> B), lands on the board; nothing is drawn (the bag is empty)
  v_out := public.apply_scrabble_move('GM1', v_v,
    jsonb_build_object('status_message', 'moved', 'current_turn_index', 1, 'board', pg_temp.grid_with('A'), 'consecutive_passes', 0),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', 77, 'rack', '["B"]'::jsonb, 'clock_ms_remaining', 5, 'timed_out', true)));
  perform pg_temp.assert_eq('9 applied', v_out->>'status', 'applied');
  perform pg_temp.assert_eq('9 session patched', ((pg_temp.sess('GM1')).status_message, (pg_temp.sess('GM1')).current_turn_index)::text, '(moved,1)');
  perform pg_temp.assert_eq('9 version advanced', (pg_temp.sess('GM1')).updated_at > v_v, true);
  perform pg_temp.assert_eq('9 still playing', (pg_temp.sess('GM1')).phase, 'playing');
  -- the turn changed (0 -> 1) without p_start_turn_clock: the next seat never inherits the previous deadline (the fixture's was now(); the default 30 s timer puts the new one about 30 s ahead)
  perform pg_temp.assert_eq('9 a turn change without the flag stamps the clock', (pg_temp.sess('GM1')).turn_deadline_at > now() + interval '20 seconds', true);
  perform pg_temp.assert_eq('9 state', ((pg_temp.st('GM1', 11, 1)).score, (pg_temp.st('GM1', 11, 1)).rack, (pg_temp.st('GM1', 11, 1)).clock_ms_remaining, (pg_temp.st('GM1', 11, 1)).timed_out)::text, '(77,"[""B""]",5,t)');
  perform pg_temp.assert_eq('9 the game stays active', (pg_temp.g('GM1')).status, 'active');
  perform pg_temp.assert_eq('9 no marker', (pg_temp.g('GM1')).finish_bookkeeping is null, true);
  -- integer columns are validated before the cast; negative scores and a null clock stay valid
  -- a malformed player_id is `invalid` (a shape check in its own statement), never a raised uuid cast error
  perform pg_temp.assert_eq('9 malformed player id', pg_temp.move('GM1', (pg_temp.sess('GM1')).updated_at, '{}', '[{"player_id":"x","score":1}]'), 'invalid');
  perform pg_temp.assert_eq('9 malformed player id (reason)', public.apply_scrabble_move('GM1', (pg_temp.sess('GM1')).updated_at, '{}'::jsonb, '[{"player_id":"x","score":1}]'::jsonb)->>'reason', 'state_write');
  perform pg_temp.assert_eq('9 fractional score', pg_temp.move('GM1', (pg_temp.sess('GM1')).updated_at, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', 1.5))), 'invalid');
  perform pg_temp.assert_eq('9 huge score', pg_temp.move('GM1', (pg_temp.sess('GM1')).updated_at, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', 99999999999))), 'invalid');
  perform pg_temp.assert_eq('9 fractional clock', pg_temp.move('GM1', (pg_temp.sess('GM1')).updated_at, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'clock_ms_remaining', 2.5))), 'invalid');
  perform pg_temp.assert_eq('9 negative score and a null clock are valid', pg_temp.move('GM1', (pg_temp.sess('GM1')).updated_at, '{}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', -3, 'clock_ms_remaining', null))), 'applied');
  perform pg_temp.assert_eq('9 negative score stored', (pg_temp.st('GM1', 11, 1)).score, -3);
  perform pg_temp.assert_eq('9 an explicit null clears the stored clock', (pg_temp.st('GM1', 11, 1)).clock_ms_remaining is null, true);
  -- an empty patch still advances the version
  v_v2 := (pg_temp.sess('GM1')).updated_at;
  perform pg_temp.assert_eq('9 empty patch', pg_temp.move('GM1', v_v2, '{}', '[]'), 'applied');
  perform pg_temp.assert_eq('9 empty patch advances the version', (pg_temp.sess('GM1')).updated_at > v_v2, true);
  -- stale version: lost, nothing written
  perform pg_temp.assert_eq('9 stale', pg_temp.move('GM1', v_v, '{"status_message":"stale"}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', 1))), 'lost');
  perform pg_temp.assert_eq('9 stale: nothing written', ((pg_temp.st('GM1', 11, 1)).score, (pg_temp.sess('GM1')).status_message)::text, '(-3,moved)');
  -- malformed: invalid, the version is unchanged
  v_v2 := (pg_temp.sess('GM1')).updated_at;
  perform pg_temp.assert_eq('9 phase finished (only the finish ends a round)', pg_temp.move('GM1', v_v2, '{"phase":"finished"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 phase playing is not the move''s to set', pg_temp.move('GM1', v_v2, '{"phase":"playing"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 protected column', pg_temp.move('GM1', v_v2, '{"game_id":"X"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 unknown column', pg_temp.move('GM1', v_v2, '{"nope":1}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 the turn timing is stamped by the function', pg_temp.move('GM1', v_v2, '{"turn_deadline_at":null}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 null player id', pg_temp.move('GM1', v_v2, '{}', '[{"player_id":null,"score":1}]'), 'invalid');
  perform pg_temp.assert_eq('9 bad key', pg_temp.move('GM1', v_v2, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'id', 'x'))), 'invalid');
  perform pg_temp.assert_eq('9 bad type', pg_temp.move('GM1', v_v2, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', '1'))), 'invalid');
  perform pg_temp.assert_eq('9 duplicate', pg_temp.move('GM1', v_v2, '{}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(111), 'score', 1), jsonb_build_object('player_id', pg_temp.pid(111), 'score', 2))), 'invalid');
  perform pg_temp.assert_eq('9 a player with no state row in this game', pg_temp.move('GM1', v_v2, '{}', '[{"player_id":"00000000-0000-0000-0000-000000000999","score":5}]'), 'invalid');
  perform pg_temp.assert_eq('9 a player of another game', pg_temp.move('GM1', v_v2, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(11), 'score', 5))), 'invalid');
  perform pg_temp.assert_eq('9 JSON null into a NOT NULL column', pg_temp.move('GM1', v_v2, '{"board":null}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 bad clock mode', pg_temp.move('GM1', v_v2, '{"clock_mode":"blitz"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 unconvertible value', pg_temp.move('GM1', v_v2, '{"winner_player_id":"not-a-uuid"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 a winner who is no player (foreign key)', pg_temp.move('GM1', v_v2, '{"winner_player_id":"00000000-0000-0000-0000-000000000999"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('9 valid uuid patch value', pg_temp.move('GM1', v_v2, jsonb_build_object('winner_player_id', pg_temp.pid(111)), '[]'), 'applied');
  perform pg_temp.assert_eq('9 malformed: nothing written', (pg_temp.st('GM1', 11, 1)).score, -3);
  -- a finished round accepts no move; an unknown game is invalid
  update public.scrabble_sessions set phase = 'finished' where game_id = 'GM1';
  perform pg_temp.assert_eq('9 finished round', pg_temp.move('GM1', (pg_temp.sess('GM1')).updated_at, '{}', '[]'), 'lost');
  perform pg_temp.assert_eq('9 unknown game', pg_temp.move('NOPE', v_v, '{}', '[]'), 'invalid');
end $$;

-- 10. A move is applied only to an ACTIVE game: Admin End leaves the session `playing`, a waiting orphan has no live round.
do $$
declare
  v_v timestamptz := pg_temp.mk('GM2', 12);
begin
  update public.games set status = 'finished' where id = 'GM2';
  perform pg_temp.assert_eq('10 admin-ended game', pg_temp.move('GM2', v_v, '{"status_message":"late"}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(121), 'score', 99))), 'lost');
  perform pg_temp.assert_eq('10 nothing written', ((pg_temp.sess('GM2')).updated_at = v_v, (pg_temp.st('GM2', 12, 1)).score)::text, '(t,10)');
  update public.games set status = 'waiting' where id = 'GM2';
  perform pg_temp.assert_eq('10 waiting orphan', public.apply_scrabble_move('GM2', v_v, '{}', '[]')->>'reason', 'game_waiting');
  perform pg_temp.assert_eq('10 waiting orphan is invalid', pg_temp.move('GM2', v_v, '{}', '[]'), 'invalid');
  update public.games set status = 'active' where id = 'GM2';
  perform pg_temp.assert_eq('10 active game applies', pg_temp.move('GM2', v_v, '{"status_message":"ok"}', '[]'), 'applied');
end $$;

-- 11. The rotation and the turn index: a move never replaces the dealt rotation, and must leave a seat on turn.
do $$
declare
  v_v timestamptz := pg_temp.mk('GM3', 13);
begin
  perform pg_temp.assert_eq('11 a different rotation', pg_temp.move('GM3', v_v, jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(131), pg_temp.pid(132))), '[]'), 'invalid');
  perform pg_temp.assert_eq('11 a substituted seat', pg_temp.move('GM3', v_v, jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(131), pg_temp.pid(132), pg_temp.pid(999))), '[]'), 'invalid');
  perform pg_temp.assert_eq('11 the same rotation is fine', pg_temp.move('GM3', v_v, jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(131), pg_temp.pid(132), pg_temp.pid(133))), '[]'), 'applied');
  v_v := (pg_temp.sess('GM3')).updated_at;
  perform pg_temp.assert_eq('11 turn index past the rotation', pg_temp.move('GM3', v_v, '{"current_turn_index":3}', '[]'), 'invalid');
  perform pg_temp.assert_eq('11 negative turn index', pg_temp.move('GM3', v_v, '{"current_turn_index":-1}', '[]'), 'invalid');
  perform pg_temp.assert_eq('11 the last seat is a valid turn', pg_temp.move('GM3', v_v, '{"current_turn_index":2}', '[]'), 'applied');
  -- a finish never changes the rotation either
  v_v := (pg_temp.sess('GM3')).updated_at;
  perform pg_temp.assert_eq('11 finish: a different rotation', pg_temp.finish('GM3', v_v, jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(131), pg_temp.pid(132))), '[]'), 'invalid');
  perform pg_temp.assert_eq('11 finish: a duplicated seat', pg_temp.finish('GM3', v_v, jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(131), pg_temp.pid(131), pg_temp.pid(133))), '[]'), 'invalid');
  perform pg_temp.assert_eq('11 finish: a multi-dimensional / lower-bound rotation', pg_temp.finish('GM3', v_v, '{"turn_order":"[2:4]={00000000-0000-0000-0000-000000000132,00000000-0000-0000-0000-000000000131,00000000-0000-0000-0000-000000000133}"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('11 finish: the same rotation is fine', pg_temp.finish('GM3', v_v, jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(131), pg_temp.pid(132), pg_temp.pid(133))), '[]'), 'finished');
end $$;

-- 12. The tiles of a round are conserved by every step (bag + board + racks).
do $$
declare
  v_v timestamptz := pg_temp.mk('GT1', 14);
begin
  update public.scrabble_sessions set bag = '["X","Y","Z"]'::jsonb where game_id = 'GT1';
  v_v := (pg_temp.sess('GT1')).updated_at;
  -- the round holds 3 (bag) + 0 (board) + 3 (racks A B / C) = 6 tiles
  perform pg_temp.assert_eq('12 a tile created from nothing (rack)', pg_temp.move('GT1', v_v, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'rack', '["A","B","Q"]'::jsonb))), 'invalid');
  perform pg_temp.assert_eq('12 a tile created from nothing (board)', pg_temp.move('GT1', v_v, jsonb_build_object('board', pg_temp.grid_with('A')), '[]'), 'invalid');
  perform pg_temp.assert_eq('12 a tile dropped (bag)', pg_temp.move('GT1', v_v, '{"bag":["X","Y"]}', '[]'), 'invalid');
  perform pg_temp.assert_eq('12 a tile dropped (rack)', pg_temp.move('GT1', v_v, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'rack', '["A"]'::jsonb))), 'invalid');
  perform pg_temp.assert_eq('12 a rack written without the bag', public.apply_scrabble_move('GT1', v_v, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'rack', '["A","B","C"]'::jsonb)))->>'reason', 'tiles');
  perform pg_temp.assert_eq('12 a finish may not change the tile count either', pg_temp.finish('GT1', v_v, '{"bag":["X"]}', '[]'), 'invalid');
  perform pg_temp.assert_eq('12 a finish may not create a rack tile', pg_temp.finish('GT1', v_v, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'rack', '["A","B","C"]'::jsonb))), 'invalid');
  perform pg_temp.assert_eq('12 nothing written', ((pg_temp.sess('GT1')).updated_at = v_v, (pg_temp.sess('GT1')).bag, (pg_temp.st('GT1', 14, 1)).rack)::text, '(t,"[""X"", ""Y"", ""Z""]","[""A"", ""B""]")');
  -- a play: A leaves the rack for the board and one tile (X) is drawn
  perform pg_temp.assert_eq('12 a play conserves the tiles', pg_temp.move('GT1', v_v, jsonb_build_object('bag', '["Y","Z"]'::jsonb, 'board', pg_temp.grid_with('A')),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'rack', '["B","X"]'::jsonb, 'score', 11))), 'applied');
  v_v := (pg_temp.sess('GT1')).updated_at;
  -- an exchange: the mover's A goes into the bag, Y comes out
  perform pg_temp.assert_eq('12 an exchange conserves the tiles', pg_temp.move('GT1', v_v, '{"bag":["Z","B"]}'::jsonb,
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'rack', '["Y","X"]'::jsonb))), 'applied');
  v_v := (pg_temp.sess('GT1')).updated_at;
  -- a finish that moves the last tile too (a play that goes out) conserves them
  perform pg_temp.assert_eq('12 a finishing play conserves the tiles', pg_temp.finish('GT1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid_with('A'), '{8,8}', '{"letter":"X","isBlank":false}'), 'bag', '["Z","B"]'::jsonb),
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(141), 'rack', '["Y"]'::jsonb, 'score', 40))), 'finished');
  perform pg_temp.assert_eq('12 the final rack', (pg_temp.st('GT1', 14, 1)).rack, '["Y"]'::jsonb);
end $$;

-- 12b. The pass counter is never negative: a supplied negative value is `invalid/patch_value` in the move AND the finish, writes
--      nothing, and (for the finish) is judged before the version guard; zero and a positive value stay valid.
do $$
declare
  v_v timestamptz := pg_temp.mk('GNP1', 50);
begin
  perform pg_temp.assert_eq('12b negative counter (move)', public.apply_scrabble_move('GNP1', v_v, '{"consecutive_passes":-100}', '[]')->>'reason', 'patch_value');
  perform pg_temp.assert_eq('12b negative counter as text (move)', public.apply_scrabble_move('GNP1', v_v, '{"consecutive_passes":"-1"}', '[]')->>'reason', 'patch_value');
  perform pg_temp.assert_eq('12b negative counter (finish)', public.finish_scrabble_session('GNP1', v_v, '{"consecutive_passes":-1}', '[]')->>'reason', 'patch_value');
  perform pg_temp.assert_eq('12b negative counter (finish, stale version)', public.finish_scrabble_session('GNP1', v_v - interval '1 second', '{"consecutive_passes":-1}', '[]')->>'reason', 'patch_value');
  perform pg_temp.assert_eq('12b nothing written', (pg_temp.sess('GNP1')).updated_at, v_v);
  perform pg_temp.assert_eq('12b zero is valid', public.apply_scrabble_move('GNP1', v_v, '{"consecutive_passes":0}', '[]')->>'status', 'applied');
end $$;

-- 12c. The fenced trophy-facts write refuses a Scrabble round that a later finished round replaced (the lease owner still matches),
--      but writes for the same round and for a cleared stamp (Play Again); other game types are unaffected.
do $$
declare
  v_v timestamptz := pg_temp.mk('GNP2', 51);
  v_a timestamptz := '2026-01-01 10:00:00.123456+00';
  v_b timestamptz := '2026-01-01 10:05:00.654321+00';
  v_owner uuid := gen_random_uuid();
  v_rows jsonb := jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(511), 'facts', '{"k":1}'::jsonb));
begin
  update public.games set status = 'finished', finished_at = v_a,
    finish_bookkeeping = jsonb_build_object('finished_at', v_a, 'attempts', 0, 'owner', v_owner) where id = 'GNP2';
  perform pg_temp.assert_eq('12c the same round writes', public.upsert_round_facts_fenced('GNP2', v_owner, v_a, v_rows), 'written');
  update public.games set finished_at = null where id = 'GNP2';
  perform pg_temp.assert_eq('12c a cleared stamp (Play Again) writes', public.upsert_round_facts_fenced('GNP2', v_owner, v_a, v_rows), 'written');
  delete from public.round_facts where game_id = 'GNP2';
  update public.games set finished_at = v_b where id = 'GNP2';
  perform pg_temp.assert_eq('12c a later finished round is superseded', public.upsert_round_facts_fenced('GNP2', v_owner, v_a, v_rows), 'superseded');
  perform pg_temp.assert_eq('12c nothing written', (select count(*) from public.round_facts where game_id = 'GNP2'), 0::bigint);
  perform pg_temp.assert_eq('12c another owner is still not_owner', public.upsert_round_facts_fenced('GNP2', gen_random_uuid(), v_a, v_rows), 'not_owner');
  update public.games set game_type = 'uno' where id = 'GNP2';
  perform pg_temp.assert_eq('12c other game types are unaffected', public.upsert_round_facts_fenced('GNP2', v_owner, v_a, v_rows), 'written');
end $$;

-- 13. A jsonb column keeps its shape: a mistyped bag / board / last_move is `invalid` in the finish and the move; omitted values and
--     arrays (also empty) stay valid.
do $$
declare
  v_v timestamptz := pg_temp.mk('GJ1', 15);
begin
  perform pg_temp.assert_eq('13 bag as a string', public.apply_scrabble_move('GJ1', v_v, '{"bag":"ABC"}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 bag as an object', public.apply_scrabble_move('GJ1', v_v, '{"bag":{}}', '[]')->>'reason', 'json_shape');
  -- The bag-element cases keep the tile COUNT: the bag holds two tiles, and the payload replaces them with two entries (one of the
  -- wrong type). Only the element-type check can reject them -- a payload that changed the count would also fail the tile
  -- conservation check and prove nothing about the element types.
  update public.scrabble_sessions set bag = '["P","Q"]'::jsonb where game_id = 'GJ1';
  v_v := (pg_temp.sess('GJ1')).updated_at;
  perform pg_temp.assert_eq('13 a null tile in the bag (same count)', public.apply_scrabble_move('GJ1', v_v, '{"bag":["P",null]}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a numeric tile in the bag (same count)', public.apply_scrabble_move('GJ1', v_v, '{"bag":["P",1]}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 an object tile in the bag (same count)', public.apply_scrabble_move('GJ1', v_v, '{"bag":["P",{}]}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: a null tile in the bag (same count)', public.finish_scrabble_session('GJ1', v_v, '{"bag":["P",null]}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: a numeric tile in the bag (same count)', public.finish_scrabble_session('GJ1', v_v, '{"bag":["P",1]}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a reordered string bag of the same count is valid', pg_temp.move('GJ1', v_v, '{"bag":["Q","P"]}', '[]'), 'applied');
  v_v := (pg_temp.sess('GJ1')).updated_at;
  perform pg_temp.assert_eq('13 board as a string', public.apply_scrabble_move('GJ1', v_v, '{"board":"x"}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 an empty board', public.apply_scrabble_move('GJ1', v_v, '{"board":[]}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a ragged board', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0}', '[null]')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a numeric cell', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '5')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a cell without a string letter', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":1,"isBlank":false}')), '[]')->>'reason', 'json_shape');
  -- an occupied square carries ONE visible letter (the shape check runs before the tile count, so the reason proves it is the cell check)
  perform pg_temp.assert_eq('13 a cell with an empty letter', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"","isBlank":false}')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a cell with a multi-character letter', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"AB","isBlank":false}')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a cell with a whitespace letter', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":" ","isBlank":false}')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: a cell with an empty letter', public.finish_scrabble_session('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"","isBlank":false}')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a string isBlank', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"A","isBlank":"false"}')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a missing isBlank', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"A"}')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: a string isBlank', public.finish_scrabble_session('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"A","isBlank":"false"}')), '[]')->>'reason', 'json_shape');
  -- an occupied square names the letter a blank stands for: '?' (the unassigned blank of a rack / the bag) is not a board letter
  perform pg_temp.assert_eq('13 a board cell holding the unassigned blank', public.apply_scrabble_move('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"?","isBlank":true}')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: a board cell holding the unassigned blank', public.finish_scrabble_session('GJ1', v_v, jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"?","isBlank":true}')), '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 an assigned blank on the board is a valid shape', public.scrabble_patch_shapes_ok(jsonb_build_object('board', jsonb_set(pg_temp.grid(), '{0,0}', '{"letter":"A","isBlank":true}'))), true);
  perform pg_temp.assert_eq('13 the unassigned blank stays valid in a bag', public.scrabble_patch_shapes_ok('{"bag":["?","A"]}'), true);
  perform pg_temp.assert_eq('13 last_move as a number', pg_temp.move('GJ1', v_v, '{"last_move":5}', '[]'), 'invalid');
  -- last_move is validated against ScrabbleLastMove (the board reads last_move.tiles): an object missing a field or with a mistyped one
  -- is rejected; omitted and an explicit null stay valid.
  perform pg_temp.assert_eq('13 last_move as an empty object', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move without tiles', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"player_id":"A","kind":"pass","words":[],"score":0}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move with tiles as an object', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"player_id":"A","kind":"pass","words":[],"score":0,"tiles":{}}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move with a tile without a column', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"player_id":"A","kind":"play","words":["A"],"score":1,"tiles":[{"row":1}]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move with an unknown kind', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"player_id":"A","kind":"dance","words":[],"score":0,"tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move missing player_id (not NULL)', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"kind":"pass","words":[],"score":0,"tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: last_move missing player_id (not NULL)', public.finish_scrabble_session('GJ1', v_v, '{"last_move":{"kind":"pass","words":[],"score":0,"tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move missing kind (not NULL)', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"player_id":"A","words":[],"score":0,"tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: last_move missing kind (not NULL)', public.finish_scrabble_session('GJ1', v_v, '{"last_move":{"player_id":"A","words":[],"score":0,"tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move missing score (not NULL)', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"player_id":"A","kind":"pass","words":[],"tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: last_move missing score (not NULL)', public.finish_scrabble_session('GJ1', v_v, '{"last_move":{"player_id":"A","kind":"pass","words":[],"tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move with a numeric word', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"player_id":"A","kind":"play","words":[1],"score":0,"tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 last_move with a string score', public.apply_scrabble_move('GJ1', v_v, '{"last_move":{"player_id":"A","kind":"pass","words":[],"score":"0","tiles":[]}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 finish: last_move as an empty object', public.finish_scrabble_session('GJ1', v_v, '{"last_move":{}}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('13 a full last_move is valid', pg_temp.move('GJ1', v_v,
    '{"last_move":{"player_id":"A","kind":"play","words":["AB"],"score":4,"tiles":[{"row":7,"col":7},{"row":7,"col":8}]}}', '[]'), 'applied');
  v_v := (pg_temp.sess('GJ1')).updated_at;
  perform pg_temp.assert_eq('13 finish: bag as a string', pg_temp.finish('GJ1', v_v, '{"bag":"ABC"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('13 finish: board as a string', pg_temp.finish('GJ1', v_v, '{"board":"x"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('13 finish: last_move as a number', pg_temp.finish('GJ1', v_v, '{"last_move":5}', '[]'), 'invalid');
  perform pg_temp.assert_eq('13 nothing written', (pg_temp.sess('GJ1')).updated_at, v_v);
  perform pg_temp.assert_eq('13 a same-count bag, null last_move and a full empty board are valid', pg_temp.move('GJ1', v_v,
    jsonb_build_object('bag', '["P","Q"]'::jsonb, 'last_move', null, 'board', pg_temp.grid()), '[]'), 'applied');
end $$;

-- 14. The next turn's clock starts under the locks at the moment the move publishes (standard deadline / chess turn start),
--     bounded by the wall clock around the call (now() is the transaction start and would accept an earlier stamp).
do $$
declare
  v_v timestamptz := pg_temp.mk('GK1', 16);
  t0 timestamptz;
  t1 timestamptz;
begin
  update public.games set timer_seconds = 30 where id = 'GK1';
  v_v := (pg_temp.sess('GK1')).updated_at;
  perform pg_sleep(0.05);
  t0 := clock_timestamp();
  perform pg_temp.assert_eq('14 standard move', public.apply_scrabble_move('GK1', v_v, '{"status_message":"x"}', '[]', true)->>'status', 'applied');
  t1 := clock_timestamp();
  perform pg_temp.assert_eq('14 standard: deadline = publication time + 30 s', (pg_temp.sess('GK1')).turn_deadline_at between t0 + interval '30 seconds' and t1 + interval '30 seconds', true);
  perform pg_temp.assert_eq('14 standard: no chess start', (pg_temp.sess('GK1')).turn_started_at is null, true);
  -- an untimed room stamps no deadline
  update public.games set timer_seconds = 0 where id = 'GK1';
  perform public.apply_scrabble_move('GK1', (pg_temp.sess('GK1')).updated_at, '{}', '[]', true);
  perform pg_temp.assert_eq('14 untimed: no deadline', (pg_temp.sess('GK1')).turn_deadline_at is null, true);
  update public.games set timer_seconds = 30 where id = 'GK1';
  -- chess: the turn starts at publication, no deadline
  update public.scrabble_sessions set clock_mode = 'chess' where game_id = 'GK1';
  perform pg_sleep(0.05);
  t0 := clock_timestamp();
  perform public.apply_scrabble_move('GK1', (pg_temp.sess('GK1')).updated_at, '{}', '[]', true);
  t1 := clock_timestamp();
  perform pg_temp.assert_eq('14 chess: the turn starts at publication', (pg_temp.sess('GK1')).turn_started_at between t0 and t1, true);
  perform pg_temp.assert_eq('14 chess: no deadline', (pg_temp.sess('GK1')).turn_deadline_at is null, true);
  -- an unflagged move leaves the running clock exactly as it is
  v_v := (pg_temp.sess('GK1')).turn_started_at;
  perform pg_temp.assert_eq('14 unflagged move applies', pg_temp.move('GK1', (pg_temp.sess('GK1')).updated_at, '{"status_message":"unflagged"}', '[]'), 'applied');
  perform pg_temp.assert_eq('14 unflagged move keeps the clock', (pg_temp.sess('GK1')).turn_started_at, v_v);
end $$;

-- 15. The version token: every update (also in the same instant) strictly increases updated_at.
do $$
declare
  v_v timestamptz := pg_temp.mk('GV1', 17);
  v_a timestamptz;
  v_b timestamptz;
begin
  update public.scrabble_sessions set status_message = 'one', updated_at = v_v where game_id = 'GV1';
  v_a := (pg_temp.sess('GV1')).updated_at;
  update public.scrabble_sessions set status_message = 'two', updated_at = v_a where game_id = 'GV1';
  v_b := (pg_temp.sess('GV1')).updated_at;
  perform pg_temp.assert_eq('15 first update advances', v_a > v_v, true);
  perform pg_temp.assert_eq('15 a writer that restores the old stamp still advances', v_b > v_a, true);
  -- A stored version AHEAD of the wall clock (the case clock_timestamp() alone cannot satisfy): the next update must still land
  -- strictly past it, by exactly one microsecond when the writer supplies an older value.
  alter table public.scrabble_sessions disable trigger scrabble_sessions_bump_version;
  update public.scrabble_sessions set updated_at = clock_timestamp() + interval '1 hour' where game_id = 'GV1';
  alter table public.scrabble_sessions enable trigger scrabble_sessions_bump_version;
  v_a := (pg_temp.sess('GV1')).updated_at;
  update public.scrabble_sessions set status_message = 'three', updated_at = v_v where game_id = 'GV1';
  v_b := (pg_temp.sess('GV1')).updated_at;
  perform pg_temp.assert_eq('15 a stored future version advances past it', v_b > v_a, true);
  perform pg_temp.assert_eq('15 by one microsecond over a future version', v_b - v_a, interval '1 microsecond');
end $$;

-- 16. NULL arguments raise.
do $$
declare
  v_v timestamptz := pg_temp.mk('GN1', 18);
begin
  begin perform public.finish_scrabble_session(null, v_v, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 16a: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GN1', null, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 16b: null version accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GN1', v_v, null, '[]'::jsonb); raise exception 'FAIL 16c: null patch accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GN1', v_v, '{}'::jsonb, null); raise exception 'FAIL 16d: null states accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_scrabble_move(null, v_v, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 16e: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_scrabble_move('GN1', null, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 16f: null version accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_scrabble_move('GN1', v_v, null, '[]'::jsonb); raise exception 'FAIL 16g: null patch accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.apply_scrabble_move('GN1', v_v, '{}'::jsonb, null); raise exception 'FAIL 16h: null states accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  perform pg_temp.assert_eq('16 nothing written', (pg_temp.sess('GN1')).phase, 'playing');
  perform pg_temp.assert_eq('16 version unchanged', (pg_temp.sess('GN1')).updated_at, v_v);
end $$;

-- 16b. Tile symbols and the fixed clock mode. A rack / bag entry is ONE visible character ('?' for a blank): the empty string, a longer
--      string and whitespace are `invalid` in the finish and the move (they pass a bare string check and keep the tile count, but no
--      letter or blank could ever consume them). The clock mode is fixed when the round is dealt: a patch naming it is `invalid`
--      (a timed standard session accepting {"clock_mode":"chess"} would run chess with no time banks).
do $$
declare
  v_v timestamptz := pg_temp.mk('GR16B', 44);
begin
  update public.scrabble_sessions set bag = '["P","Q"]'::jsonb where game_id = 'GR16B';
  v_v := (pg_temp.sess('GR16B')).updated_at;
  perform pg_temp.assert_eq('16b finish: an empty rack tile', public.finish_scrabble_session('GR16B', v_v, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(441), 'rack', jsonb_build_array('', 'B'))))->>'reason', 'state_write');
  perform pg_temp.assert_eq('16b finish: a two-letter rack tile', public.finish_scrabble_session('GR16B', v_v, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(441), 'rack', jsonb_build_array('AB', 'B'))))->>'reason', 'state_write');
  perform pg_temp.assert_eq('16b move: an empty rack tile', public.apply_scrabble_move('GR16B', v_v, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(441), 'rack', jsonb_build_array('', 'B'))))->>'reason', 'state_write');
  perform pg_temp.assert_eq('16b move: a whitespace rack tile', public.apply_scrabble_move('GR16B', v_v, '{}', jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(441), 'rack', jsonb_build_array(' ', 'B'))))->>'reason', 'state_write');
  perform pg_temp.assert_eq('16b move: an empty bag tile (same count)', public.apply_scrabble_move('GR16B', v_v, '{"bag":["P",""]}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('16b finish: an empty bag tile (same count)', public.finish_scrabble_session('GR16B', v_v, '{"bag":["P",""]}', '[]')->>'reason', 'json_shape');
  perform pg_temp.assert_eq('16b finish: a clock mode change', public.finish_scrabble_session('GR16B', v_v, '{"clock_mode":"chess"}', '[]')->>'reason', 'patch_column: clock_mode');
  perform pg_temp.assert_eq('16b move: a clock mode change', public.apply_scrabble_move('GR16B', v_v, '{"clock_mode":"chess"}', '[]')->>'reason', 'patch_column: clock_mode');
  perform pg_temp.assert_eq('16b move: the same mode is refused too', public.apply_scrabble_move('GR16B', v_v, '{"clock_mode":"standard"}', '[]')->>'reason', 'patch_column: clock_mode');
  perform pg_temp.assert_eq('16b nothing written (version)', (pg_temp.sess('GR16B')).updated_at, v_v);
  perform pg_temp.assert_eq('16b nothing written (mode)', (pg_temp.sess('GR16B')).clock_mode, 'standard');
  -- a blank ('?') and letters of any edition are tile symbols (a same-count rack rewrite is accepted)
  perform pg_temp.assert_eq('16b a blank and an accented letter are valid tiles', public.apply_scrabble_move('GR16B', v_v, '{}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(441), 'rack', jsonb_build_array('?', 'Ñ'))))->>'status', 'applied');
end $$;

-- 17. Privileges: every new function is service_role only.
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, jsonb)',
    'public.apply_scrabble_move(text, timestamptz, jsonb, jsonb, boolean)',
    'public.scrabble_is_int4(text)',
    'public.scrabble_is_tile(text)',
    'public.scrabble_last_move_ok(jsonb)',
    'public.scrabble_patch_nulls_required_column(jsonb)',
    'public.scrabble_patch_shapes_ok(jsonb)',
    'public.scrabble_state_write_malformed(jsonb)',
    'public.scrabble_tiles_conserved(text, public.scrabble_sessions, public.scrabble_sessions, jsonb, boolean)'
  ] loop
    perform pg_temp.assert_eq('priv anon ' || f, has_function_privilege('anon', f, 'execute'), false);
    perform pg_temp.assert_eq('priv authenticated ' || f, has_function_privilege('authenticated', f, 'execute'), false);
    perform pg_temp.assert_eq('priv public ' || f, has_function_privilege('public', f, 'execute'), false);
    perform pg_temp.assert_eq('priv service_role ' || f, has_function_privilege('service_role', f, 'execute'), true);
  end loop;
  -- the two entry points run with the definer's rights and a pinned search path
  perform pg_temp.assert_eq('definer + pinned search_path', (
    select count(*) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in ('finish_scrabble_session', 'apply_scrabble_move')
      and p.prosecdef and p.proconfig @> array['search_path=public, pg_temp']), 2::bigint);
end $$;

rollback;
select 'finish-scrabble-session: ok';
