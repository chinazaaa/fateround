-- Repeatable test for public.finish_scrabble_session()
-- (supabase/migrations/20261204200000_finish_scrabble_session.sql).
--
--   psql "$DB" -v ON_ERROR_STOP=1 -f supabase/tests/finish-scrabble-session.sql
-- One transaction, rolled back at the end. Any failed assertion raises and exits non-zero. Run against a fully migrated
-- database. The concurrent cases (a double finish, Admin End vs a finish, ...) are in finish-scrabble-session-locks.sh.
--
-- Cases: a normal finish applies the session patch, the final phase (in the SAME update), the final scores and the games flip
-- atomically (and completes an interrupted departure); a finished round is `lost` for any further call; a stale version is `lost`;
-- a finish decided about another round / an older time limit is `lost`; protected / unknown columns, foreign players and winners, a
-- changed rotation and a changed tile count are `invalid` and change nothing; a malformed value raises and rolls back (the payload
-- SHAPE is deliberately not validated); NULL arguments raise; privileges (anon / authenticated denied, service_role allowed).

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

-- 3b. Protected / unknown patch columns and a changed rotation are `invalid` and change nothing, on a live round.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS3B', 33);
begin
  perform pg_temp.assert_eq('3b an unknown patch column', pg_temp.finish('GS3B', v_v, '{"nope":1}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b a protected patch column', pg_temp.finish('GS3B', v_v, '{"phase":"playing"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b the clock mode is fixed when the round is dealt', pg_temp.finish('GS3B', v_v, '{"clock_mode":"chess"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b the turn timing is the finish''s own', pg_temp.finish('GS3B', v_v, '{"turn_deadline_at":null}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b the version is not patchable', pg_temp.finish('GS3B', v_v, '{"updated_at":"2020-01-01"}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b a changed rotation', pg_temp.finish('GS3B', v_v, jsonb_build_object('turn_order', jsonb_build_array(pg_temp.pid(331))), '[]'), 'invalid');
  perform pg_temp.assert_eq('3b a winner of another game', pg_temp.finish('GS3B', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(11)), '[]'), 'invalid');
  perform pg_temp.assert_eq('3b missing game', pg_temp.finish('NOPE', v_v, '{}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3b the game was not flipped', (pg_temp.g('GS3B')).status, 'active');
  perform pg_temp.assert_eq('3b no marker was left', (pg_temp.g('GS3B')).finish_bookkeeping is null, true);
  perform pg_temp.assert_eq('3b version unchanged', (pg_temp.sess('GS3B')).updated_at, v_v);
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
  update public.scrabble_sessions set status_message = 'someone left', updated_at = clock_timestamp() where game_id = 'GS3F';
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
  -- a winner must be a seat of the LOCKED rotation: C left the rotation but still has a players row (the leave has not deleted it yet)
  v_out := public.finish_scrabble_session('GS3J', v_v, jsonb_build_object('winner_player_id', pg_temp.pid(413)), '[]'::jsonb);
  perform pg_temp.assert_eq('3j a winner outside the rotation is invalid', v_out->>'status' || ',' || (v_out->>'reason'), 'invalid,winner');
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
  perform pg_temp.assert_eq('3k a score write to a departed seat is invalid', public.finish_scrabble_session('GS3K', v_v, '{}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(423), 'score', 99)))->>'reason', 'state_write');
  perform pg_temp.assert_eq('3k a dropped bag tile is invalid', pg_temp.finish('GS3K', v_v, '{"bag":[]}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3k nothing was published', (pg_temp.g('GS3K')).status || ',' || (pg_temp.sess('GS3K')).updated_at::text, 'active,' || v_v::text);
  perform pg_temp.assert_eq('3k the departed rack is untouched', (pg_temp.st('GS3K', 42, 3)).rack, '["C"]'::jsonb);
  -- the seated racks still conserve: the bag tile may move into a SEATED rack
  perform pg_temp.assert_eq('3k a tile moved into a seated rack is fine', pg_temp.finish('GS3K', v_v, '{"bag":[]}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(421), 'rack', jsonb_build_array('A', 'B', 'X')))), 'finished');
  perform pg_temp.assert_eq('3k the departed row was deleted', (select count(*) from public.scrabble_player_state where game_id = 'GS3K' and player_id = pg_temp.pid(423)), 0::bigint);
  perform pg_temp.assert_eq('3k the bag is empty and the seated rack holds the moved tile', (pg_temp.sess('GS3K')).bag::text || ',' || (pg_temp.st('GS3K', 42, 1)).rack::text, '[],["A", "B", "X"]');
end $$;
-- 3l. Content-correctness: a non-array board / bag in the patch would count as zero tiles and be stored; a player named twice in the
--     writes (a holder of ["C"] given [] then ["C","D"]: the doubled before-count hides the created tile) would be counted twice
--     in the tile comparison. Both are `invalid` and write nothing.
do $$
declare
  v_v timestamptz;
begin
  perform pg_temp.mk('GS3L', 43);
  select updated_at into v_v from public.scrabble_sessions where game_id = 'GS3L';
  perform pg_temp.assert_eq('3l a non-array board is invalid', pg_temp.finish('GS3L', v_v, '{"board":{}}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3l a non-array bag is invalid', pg_temp.finish('GS3L', v_v, '{"bag":{}}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3l a duplicated player write is invalid', pg_temp.finish('GS3L', v_v, '{}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(432), 'rack', jsonb_build_array()),
                      jsonb_build_object('player_id', pg_temp.pid(432), 'rack', jsonb_build_array('C', 'D')))), 'invalid');
  perform pg_temp.assert_eq('3l nothing was written', (pg_temp.g('GS3L')).status || ',' || (pg_temp.sess('GS3L')).updated_at::text || ',' || (pg_temp.st('GS3L', 43, 2)).rack::text, 'active,' || v_v::text || ',["C"]');
end $$;
-- 3m. A NON-EMPTY board: every other fixture has an empty board, so a tile counter that returned zero for the board would still
--     pass them. Here the stored board holds a real tile and a blank (cells with `letter` / `isBlank`): a rack-to-board transfer is
--     conserved and persists both the board and the rack; dropping a board tile without a matching transfer (the count would still
--     balance only if boards counted as zero) is `invalid` and leaves the stored state untouched.
do $$
declare
  v_v timestamptz;
  v_board jsonb := '[[{"letter":"Z","isBlank":false},{"letter":"Q","isBlank":true}],[null,null]]';
  v_state text;
begin
  perform pg_temp.mk('GS3M', 44);
  update public.scrabble_sessions set board = v_board where game_id = 'GS3M';
  select updated_at into v_v from public.scrabble_sessions where game_id = 'GS3M';
  v_state := (pg_temp.sess('GS3M')).board::text || '|' || (pg_temp.st('GS3M', 44, 1)).rack::text || '|' || (pg_temp.sess('GS3M')).updated_at::text;
  -- removing a board tile (a letter, then the blank) with no rack gaining it drops a tile
  perform pg_temp.assert_eq('3m a removed board tile is invalid', public.finish_scrabble_session('GS3M', v_v,
    '{"board":[[{"letter":"Z","isBlank":false},null],[null,null]]}', '[]')->>'reason', 'tiles');
  perform pg_temp.assert_eq('3m a removed blank is invalid', public.finish_scrabble_session('GS3M', v_v,
    '{"board":[[null,{"letter":"Q","isBlank":true}],[null,null]]}', '[]')->>'status', 'invalid');
  perform pg_temp.assert_eq('3m a cleared board is invalid', pg_temp.finish('GS3M', v_v, '{"board":[[null,null],[null,null]]}', '[]'), 'invalid');
  perform pg_temp.assert_eq('3m invalid changed nothing', (pg_temp.sess('GS3M')).board::text || '|' || (pg_temp.st('GS3M', 44, 1)).rack::text || '|' || (pg_temp.sess('GS3M')).updated_at::text, v_state);
  perform pg_temp.assert_eq('3m invalid left the game live', (pg_temp.g('GS3M')).status || ',' || (pg_temp.sess('GS3M')).phase, 'active,playing');
  -- a rack-to-board transfer (A leaves the rack, lands on the board) balances and persists both
  perform pg_temp.assert_eq('3m a rack-to-board transfer finishes', public.finish_scrabble_session('GS3M', v_v,
    '{"board":[[{"letter":"Z","isBlank":false},{"letter":"Q","isBlank":true}],[{"letter":"A","isBlank":false},null]]}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(441), 'rack', jsonb_build_array('B'))))->>'status', 'finished');
  perform pg_temp.assert_eq('3m the board persisted', (pg_temp.sess('GS3M')).board,
    '[[{"letter":"Z","isBlank":false},{"letter":"Q","isBlank":true}],[{"letter":"A","isBlank":false},null]]'::jsonb);
  perform pg_temp.assert_eq('3m the rack persisted', (pg_temp.st('GS3M', 44, 1)).rack, '["B"]'::jsonb);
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

-- 5. A malformed VALUE is not answered `invalid`: it raises from the cast / constraint and the whole call rolls back (the payload
--    shape is not validated; the only caller builds typed payloads). Nothing is written.
do $$
declare
  v_v timestamptz := pg_temp.mk('GS5', 5);
  p1 text := '00000000-0000-0000-0000-000000000051';
  v_cases text[][] := array[
    array['{"winner_player_id":"not-a-uuid"}', '[]'],
    array['{"consecutive_passes":null}', '[]'],
    array['{"turn_order":"nope"}', '[]'],
    array['{}', '[{"player_id":"x","score":1}]'],
    array['{}', '[{"player_id":"' || p1 || '","score":"9x"}]'],
    array['{}', '[{"player_id":"' || p1 || '","score":2147483648}]'],
    array['{}', '[{"player_id":"' || p1 || '","rack":"A"}]']
  ];
  i int;
  raised boolean;
begin
  for i in 1 .. array_length(v_cases, 1) loop
    raised := false;
    begin
      perform pg_temp.finish('GS5', v_v, v_cases[i][1], v_cases[i][2]);
    exception when others then
      raised := true;
    end;
    perform pg_temp.assert_eq('5 a malformed value raises (case ' || i || ')', raised, true);
  end loop;
  perform pg_temp.assert_eq('5 nothing written', (pg_temp.sess('GS5')).phase || ',' || (pg_temp.g('GS5')).status, 'playing,active');
  perform pg_temp.assert_eq('5 version unchanged', (pg_temp.sess('GS5')).updated_at, v_v);
  perform pg_temp.assert_eq('5 scores unchanged', (pg_temp.st('GS5', 5, 1)).score, 10);
  perform pg_temp.assert_eq('5 no marker', (pg_temp.g('GS5')).finish_bookkeeping is null, true);
  -- the int4 limits themselves are fine
  perform pg_temp.assert_eq('5 int4 limits are accepted', pg_temp.finish('GS5', v_v, '{}',
    '[{"player_id":"' || p1 || '","score":2147483647},{"player_id":"00000000-0000-0000-0000-000000000052","score":-2147483648,"clock_ms_remaining":null}]'), 'finished');
end $$;

-- 5b. The tiles of a round are conserved: a finish that creates or drops a tile is `invalid`.
do $$
declare
  v_v timestamptz;
begin
  perform pg_temp.mk('GS5B', 10);
  update public.scrabble_sessions set bag = '["X"]' where game_id = 'GS5B';
  select updated_at into v_v from public.scrabble_sessions where game_id = 'GS5B';
  perform pg_temp.assert_eq('5b a dropped bag tile', public.finish_scrabble_session('GS5B', v_v, '{"bag":[]}', '[]')->>'reason', 'tiles');
  perform pg_temp.assert_eq('5b a created rack tile', public.finish_scrabble_session('GS5B', v_v, '{}',
    jsonb_build_array(jsonb_build_object('player_id', pg_temp.pid(101), 'rack', jsonb_build_array('A', 'B', 'Z'))))->>'reason', 'tiles');
  perform pg_temp.assert_eq('5b nothing written', (pg_temp.g('GS5B')).status || ',' || (pg_temp.sess('GS5B')).updated_at::text, 'active,' || v_v::text);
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
  -- a value that fits the 32-bit column is a well-formed round field: it names another round (`lost`), never `invalid`
  perform pg_temp.assert_eq('6 ten-digit sessions_played is lost, not invalid', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"sessions_played":1000000000}')->>'status', 'lost');
  perform pg_temp.assert_eq('6 ten-digit duration is lost, not invalid', public.finish_scrabble_session('GS6', v_v, '{}', '[]', '{"game_duration_seconds":1000000000}')->>'status', 'lost');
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
-- 8. NULL arguments raise.
do $$
declare
  v_v timestamptz := pg_temp.mk('GN1', 18);
begin
  begin perform public.finish_scrabble_session(null, v_v, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 8a: null game id accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GN1', null, '{}'::jsonb, '[]'::jsonb); raise exception 'FAIL 8b: null version accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GN1', v_v, null, '[]'::jsonb); raise exception 'FAIL 8c: null patch accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin perform public.finish_scrabble_session('GN1', v_v, '{}'::jsonb, null); raise exception 'FAIL 8d: null states accepted';
  exception when raise_exception then if sqlerrm like 'FAIL%' then raise; end if; end;
  perform pg_temp.assert_eq('8 nothing written', (pg_temp.sess('GN1')).phase, 'playing');
  perform pg_temp.assert_eq('8 version unchanged', (pg_temp.sess('GN1')).updated_at, v_v);
end $$;

-- 9. Privileges: every new function is service_role only.
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.finish_scrabble_session(text, timestamptz, jsonb, jsonb, jsonb)',
    'public.scrabble_tiles_conserved(text, public.scrabble_sessions, public.scrabble_sessions, jsonb, boolean)'
  ] loop
    perform pg_temp.assert_eq('priv anon ' || f, has_function_privilege('anon', f, 'execute'), false);
    perform pg_temp.assert_eq('priv authenticated ' || f, has_function_privilege('authenticated', f, 'execute'), false);
    perform pg_temp.assert_eq('priv public ' || f, has_function_privilege('public', f, 'execute'), false);
    perform pg_temp.assert_eq('priv service_role ' || f, has_function_privilege('service_role', f, 'execute'), true);
  end loop;
  -- the entry point runs with the definer's rights and a pinned search path
  perform pg_temp.assert_eq('definer + pinned search_path', (
    select count(*) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = 'finish_scrabble_session'
      and p.prosecdef and p.proconfig @> array['search_path=public, pg_temp']), 1::bigint);
end $$;

rollback;
select 'finish-scrabble-session: ok';
