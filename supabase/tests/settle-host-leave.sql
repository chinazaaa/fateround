-- Host leave handoff: repeatable test for public.settle_host_leave()
-- (supabase/migrations/20261204100000_settle_host_leave.sql), end_game_if_host_alone(), lock_host_successor(),
-- remove_player_if_game_open() and the two players triggers.
--
--   psql "$DB" -v ON_ERROR_STOP=1 -f supabase/tests/settle-host-leave.sql
-- One transaction, rolled back at the end. Any failed assertion raises and exits non-zero.
--
-- The function runs under `FOR UPDATE` on the games row and decides against the CURRENT row and roster, so the
-- cases below are the interleavings the app used to race: a retained seat, a replay, a landed nominee, a claimed
-- host, a nominee who left, no eligible successor.

begin;

-- games.host_user_id references auth.users: the users the cases below link as hosts.
insert into auth.users (id) values ('11111111-1111-1111-1111-111111111111'), ('22222222-2222-2222-2222-222222222222')
  on conflict (id) do nothing;

create function pg_temp.assert_eq(label text, got anyelement, want anyelement) returns void language plpgsql as $$
begin
  if got is distinct from want then
    raise exception 'FAIL %: got %, want %', label, got, want;
  end if;
end $$;

create function pg_temp.mk(gid text, status text, extra jsonb default '{}') returns void language plpgsql as $$
begin
  insert into public.games (id, title, host_token, game_type, status) values (gid, 'settle test', 'tok-' || gid, 'uno', case when status = 'finished' then 'waiting' else status end);
  insert into public.players (id, game_id, name, joined_at, is_bot, spectator) values
    (('00000000-0000-0000-0000-0000000001' || lpad(ascii(substr(gid, 3))::text, 2, '0'))::uuid, gid, 'Late', now() - interval '1 minute', false, false),
    (('00000000-0000-0000-0000-0000000002' || lpad(ascii(substr(gid, 3))::text, 2, '0'))::uuid, gid, 'Early', now() - interval '10 minutes', false, false),
    (('00000000-0000-0000-0000-0000000003' || lpad(ascii(substr(gid, 3))::text, 2, '0'))::uuid, gid, 'Bot', now() - interval '20 minutes', true, false);
  if status = 'finished' then
    update public.games set status = 'finished' where id = gid;
  end if;
end $$;

-- Re-use of a game id whose 3rd character the fixtures above already took: delete it (everything cascades) and make it again.
create function pg_temp.remk(gid text, status text) returns void language plpgsql as $$
begin
  -- (the session first: the seat-delete trigger rewrites the session row while the cascade removes the seats)
  delete from public.word_rush_sessions where game_id = gid;
  delete from public.games where id = gid;
  perform pg_temp.mk(gid, status);
end $$;

-- Fixed ids per game: late = ...01<n>, early = ...02<n>, bot = ...03<n>, host = ...09<n>.
create function pg_temp.late(gid text) returns uuid language sql as $$ select ('00000000-0000-0000-0000-0000000001' || lpad(ascii(substr(gid, 3))::text, 2, '0'))::uuid $$;
create function pg_temp.early(gid text) returns uuid language sql as $$ select ('00000000-0000-0000-0000-0000000002' || lpad(ascii(substr(gid, 3))::text, 2, '0'))::uuid $$;
create function pg_temp.hostid(gid text) returns uuid language sql as $$ select ('00000000-0000-0000-0000-0000000009' || lpad(ascii(substr(gid, 3))::text, 2, '0'))::uuid $$;
create function pg_temp.settle(gid text, with_user boolean default true, sp integer default 1, track boolean default false) returns jsonb language sql as $$
  select public.settle_host_leave(gid, pg_temp.hostid(gid), case when with_user then '11111111-1111-1111-1111-111111111111'::uuid end, null, sp, track)
$$;
create function pg_temp.g(gid text) returns public.games language sql as $$ select * from public.games where id = gid $$;

-- 1. Hostless live game: the OLDEST non-bot player is nominated; the user linkage is cleared.
select pg_temp.mk('ST1', 'active');
update public.games set host_user_id = '11111111-1111-1111-1111-111111111111' where id = 'ST1';
select pg_temp.assert_eq('1 status', pg_temp.settle('ST1')->>'status', 'nominated');
select pg_temp.assert_eq('1 nominee is the oldest eligible', (pg_temp.g('ST1')).pending_host_player_id, pg_temp.early('ST1'));
select pg_temp.assert_eq('1 host_user_id cleared', (pg_temp.g('ST1')).host_user_id, null::uuid);
select pg_temp.assert_eq('1 stays live', (pg_temp.g('ST1')).status, 'active');
-- Idempotent: the nominee now exists, so a repeat settles and changes nothing.
select pg_temp.assert_eq('1 repeat', pg_temp.settle('ST1')->>'status', 'settled');
select pg_temp.assert_eq('1 repeat keeps nominee', (pg_temp.g('ST1')).pending_host_player_id, pg_temp.early('ST1'));

-- 2. The first pick left: the successor is chosen from the CURRENT roster (no FK violation on a departed nominee).
select pg_temp.mk('ST2', 'active');
delete from public.players where id = pg_temp.early('ST2');
select pg_temp.assert_eq('2 status', pg_temp.settle('ST2')->>'status', 'nominated');
select pg_temp.assert_eq('2 nominee', (pg_temp.g('ST2')).pending_host_player_id, pg_temp.late('ST2'));

-- 3. Nobody eligible (only a bot and a spectator left) AFTER the host seat is gone: the settlement never finishes the game (a finish now
-- would record a result whose host seat no longer exists; the finish that keeps the seat is end_game_if_host_alone's, made before the
-- delete). It drops the dead nomination, releases the linkage and leaves the room live and hostless for the reaper.
select pg_temp.mk('ST3', 'active');
delete from public.players where id in (pg_temp.early('ST3'), pg_temp.late('ST3'));
-- A non-bot SPECTATOR stays: not eligible either.
insert into public.players (id, game_id, name, joined_at, is_bot, spectator) values ('00000000-0000-0000-0000-0000000004ff', 'ST3', 'Spec', now() - interval '30 minutes', false, true);
update public.games set host_user_id = '11111111-1111-1111-1111-111111111111', pending_host_player_id = '00000000-0000-0000-0000-0000000004ff' where id = 'ST3';
create temp table st3_first as select pg_temp.settle('ST3', true, 1, true) as r;
select pg_temp.assert_eq('3 status (nobody eligible after the seat is gone: settled, not finished)', (select r->>'status' from st3_first), 'settled');
select pg_temp.assert_eq('3 reports no_successor', (select r->>'no_successor' from st3_first), 'true');
select pg_temp.assert_eq('3 game NOT finished', (pg_temp.g('ST3')).status, 'active');
select pg_temp.assert_eq('3 no result reason', (pg_temp.g('ST3')).result_reason, null::text);
select pg_temp.assert_eq('3 no finished_at', (pg_temp.g('ST3')).finished_at is null, true);
select pg_temp.assert_eq('3 no bookkeeping marker', (pg_temp.g('ST3')).finish_bookkeeping is null, true);
select pg_temp.assert_eq('3 dead nomination cleared', (pg_temp.g('ST3')).pending_host_player_id, null::uuid);
select pg_temp.assert_eq('3 host_user_id cleared', (pg_temp.g('ST3')).host_user_id, null::uuid);
select pg_temp.assert_eq('3 a repeat changes nothing', pg_temp.settle('ST3', true, 1, true)->>'status', 'settled');

-- 4. A waiting game: the same (never finished by the settlement).
select pg_temp.mk('ST4', 'waiting');
delete from public.players where id in (pg_temp.early('ST4'), pg_temp.late('ST4'));
select pg_temp.assert_eq('4 waiting: settled, not finished', pg_temp.settle('ST4', false)->>'status', 'settled');
select pg_temp.assert_eq('4 still waiting', (pg_temp.g('ST4')).status, 'waiting');

-- 5. The leaver's seat still exists: no handoff at all.
select pg_temp.mk('ST5', 'active');
insert into public.players (id, game_id, name, joined_at) values (pg_temp.hostid('ST5'), 'ST5', 'Host', now());
select pg_temp.assert_eq('5 status', pg_temp.settle('ST5')->>'status', 'seat_retained');
select pg_temp.assert_eq('5 game status reported', pg_temp.settle('ST5')->>'game_status', 'active');
select pg_temp.assert_eq('5 finish identity reported (none yet)', pg_temp.settle('ST5') -> 'finished_at', 'null'::jsonb);
update public.games set status = 'finished', finished_at = '2026-01-02 03:04:05+00' where id = 'ST5';
select pg_temp.assert_eq('5 finish identity reported', (pg_temp.settle('ST5') ->> 'finished_at')::timestamptz, '2026-01-02 03:04:05+00'::timestamptz);
update public.games set status = 'active', finished_at = null where id = 'ST5';
select pg_temp.assert_eq('5 no nominee', (pg_temp.g('ST5')).pending_host_player_id, null::uuid);

-- 6. A valid nominee already exists (manual transfer landed): settled, nothing overwritten, linkage cleared.
select pg_temp.mk('ST6', 'active');
update public.games set pending_host_player_id = pg_temp.late('ST6'), host_user_id = '11111111-1111-1111-1111-111111111111' where id = 'ST6';
select pg_temp.assert_eq('6 status', pg_temp.settle('ST6')->>'status', 'settled');
select pg_temp.assert_eq('6 nominee kept', (pg_temp.g('ST6')).pending_host_player_id, pg_temp.late('ST6'));
select pg_temp.assert_eq('6 linkage cleared', (pg_temp.g('ST6')).host_user_id, null::uuid);

-- 7. Another existing player already claimed host: settled, and THEIR linkage survives.
select pg_temp.mk('ST7', 'active');
update public.games set host_player_id = pg_temp.late('ST7'), host_user_id = '22222222-2222-2222-2222-222222222222' where id = 'ST7';
select pg_temp.assert_eq('7 status', pg_temp.settle('ST7')->>'status', 'settled');
select pg_temp.assert_eq('7 host kept', (pg_temp.g('ST7')).host_player_id, pg_temp.late('ST7'));
select pg_temp.assert_eq('7 claimant linkage kept', (pg_temp.g('ST7')).host_user_id, '22222222-2222-2222-2222-222222222222'::uuid);
select pg_temp.assert_eq('7 no nomination', (pg_temp.g('ST7')).pending_host_player_id, null::uuid);

-- 7b. Another player hosts but the user linkage still equals the captured value: it belongs to the new host's
--     seat reference, so the clear (conditional on the game still referencing the outgoing host) must not apply.
select pg_temp.remk('STB', 'active');
update public.games set host_player_id = pg_temp.late('STB'), host_user_id = '11111111-1111-1111-1111-111111111111' where id = 'STB';
select pg_temp.assert_eq('7b status', pg_temp.settle('STB')->>'status', 'settled');
select pg_temp.assert_eq('7b linkage kept', (pg_temp.g('STB')).host_user_id, '11111111-1111-1111-1111-111111111111'::uuid);

-- 8. Already finished (by anyone): reported as finished (the caller runs the session-bound cleanup); the outgoing
--    linkage is cleared only while it still matches, and never for a different session.
select pg_temp.mk('ST8', 'finished');
update public.games set host_user_id = '11111111-1111-1111-1111-111111111111', finished_at = now(), result_reason = 'host_ended' where id = 'ST8';
select pg_temp.assert_eq('8 session changed: kept', pg_temp.settle('ST8', true, 2)->>'session_changed', 'true');
select pg_temp.assert_eq('8 linkage kept for another session', (pg_temp.g('ST8')).host_user_id, '11111111-1111-1111-1111-111111111111'::uuid);
select pg_temp.assert_eq('8 status', pg_temp.settle('ST8')->>'status', 'finished');
select pg_temp.assert_eq('8 not finished by this call', pg_temp.settle('ST8')->>'finished_now', 'false');
select pg_temp.assert_eq('8 linkage cleared', (pg_temp.g('ST8')).host_user_id, null::uuid);
select pg_temp.assert_eq('8 reason reported', pg_temp.settle('ST8')->>'result_reason', 'host_ended');

-- 9. A replay (session identity differs) is decided against the CURRENT row: a hostless replayed game still gets
--    a nominee, and the linkage (bound to the inspected session) is left alone.
select pg_temp.mk('ST9', 'active');
update public.games set sessions_played = 3, host_user_id = '11111111-1111-1111-1111-111111111111' where id = 'ST9';
create temp table st9_first as select pg_temp.settle('ST9', true, 1) as r;
select pg_temp.assert_eq('9 status (the call that nominates)', (select r->>'status' from st9_first), 'nominated');
select pg_temp.assert_eq('9 changed flag (the call that nominates)', (select r->>'session_changed' from st9_first), 'true');
create temp table st9_repeat as select pg_temp.settle('ST9', true, 1) as r;
select pg_temp.assert_eq('9 the repeat settles', (select r->>'status' from st9_repeat), 'settled');
select pg_temp.assert_eq('9 ...and still reports the change', (select r->>'session_changed' from st9_repeat), 'true');
-- The linkage belongs to the inspected session only: a replayed session keeps it, the nomination still happens.
select pg_temp.assert_eq('9 linkage of another session kept', (pg_temp.g('ST9')).host_user_id, '11111111-1111-1111-1111-111111111111'::uuid);

-- 9b. Hostless live game whose host_user_id belongs to a DIFFERENT user than the captured one: the nomination
--     happens and that user's linkage survives (the nomination no longer clears it unconditionally).
select pg_temp.remk('STC', 'active');
update public.games set host_user_id = '22222222-2222-2222-2222-222222222222' where id = 'STC';
select pg_temp.assert_eq('9b status', pg_temp.settle('STC')->>'status', 'nominated');
select pg_temp.assert_eq('9b other user linkage kept', (pg_temp.g('STC')).host_user_id, '22222222-2222-2222-2222-222222222222'::uuid);

-- 9c. Same with nobody to hand it to (settled, never finished).
select pg_temp.remk('STD', 'active');
delete from public.players where id in (pg_temp.early('STD'), pg_temp.late('STD'));
update public.games set host_user_id = '22222222-2222-2222-2222-222222222222' where id = 'STD';
select pg_temp.assert_eq('9c settled, not finished', pg_temp.settle('STD')->>'status', 'settled');
select pg_temp.assert_eq('9c other user linkage kept', (pg_temp.g('STD')).host_user_id, '22222222-2222-2222-2222-222222222222'::uuid);

-- 9d. A REPLAYED session (sessions_played differs) and a game that merely STARTED (same sessions_played) are both only settled
--     (the settlement never finishes), with nobody left to hand it to; the live game stays live.
select pg_temp.mk('STT', 'active');
delete from public.players where id in (pg_temp.early('STT'), pg_temp.late('STT'));
-- The caller captured a NULL session_started_at (pg_temp.settle passes none); the game since STARTED, so its start time is set.
update public.games set sessions_played = 5, session_started_at = now(), host_user_id = '11111111-1111-1111-1111-111111111111' where id = 'STT';
select pg_temp.assert_eq('9d replay: settled, not finished', pg_temp.settle('STT', true, 1)->>'status', 'settled');
select pg_temp.assert_eq('9d replay: still active', (pg_temp.g('STT')).status, 'active');
select pg_temp.assert_eq('9d replay: the other session linkage kept', (pg_temp.g('STT')).host_user_id, '11111111-1111-1111-1111-111111111111'::uuid);
select pg_temp.assert_eq('9d the same generation, a start time that moved: settled', pg_temp.settle('STT', true, 5)->>'status', 'settled');
select pg_temp.assert_eq('9d ...still active, linkage released', (pg_temp.g('STT')).status || ':' || coalesce((pg_temp.g('STT')).host_user_id::text, 'null'), 'active:null');

-- 10. A game that is gone, and NULL arguments.
select pg_temp.assert_eq('10 missing', public.settle_host_leave('NOPE1', pg_temp.hostid('ST1'), null, null, 1, false)->>'status', 'game_missing');
do $$ begin
  perform public.settle_host_leave(null, '00000000-0000-0000-0000-000000000001', null, null, 1, false);
  raise exception 'FAIL: NULL game id accepted';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;
do $$ begin
  perform public.settle_host_leave('ST1', null, null, null, 1, false);
  raise exception 'FAIL: NULL player id accepted';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;
do $$ begin
  perform public.settle_host_leave('ST1', '00000000-0000-0000-0000-000000000001', null, null, 1, null);
  raise exception 'FAIL: NULL track flag accepted';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;

-- 12. end_game_if_host_alone: ends the game while the host is still seated ONLY when nobody else is eligible.
create function pg_temp.alone(gid text, sp integer default 1, track boolean default true) returns jsonb language sql as $$
  select public.end_game_if_host_alone(gid, pg_temp.hostid(gid), null, sp, track)
$$;
select pg_temp.remk('STE', 'active');
insert into public.players (id, game_id, name, joined_at) values (pg_temp.hostid('STE'), 'STE', 'Host', now());
update public.games set host_player_id = pg_temp.hostid('STE') where id = 'STE';
select pg_temp.assert_eq('12 eligible players: continue', pg_temp.alone('STE')->>'status', 'continue');
select pg_temp.assert_eq('12 untouched', (pg_temp.g('STE')).status, 'active');
delete from public.players where id in (pg_temp.early('STE'), pg_temp.late('STE'));
insert into public.players (id, game_id, name, joined_at, is_bot, spectator) values ('00000000-0000-0000-0000-0000000005ff', 'STE', 'Spec', now(), false, true);
select pg_temp.assert_eq('12 session changed: continue', pg_temp.alone('STE', 2)->>'status', 'continue');
insert into public.rounds (game_id, round_number, status, started_at) values ('STE', 1, 'active', now()), ('STE', 2, 'pending', null);
create temp table ste_first as select pg_temp.alone('STE') as r;
select pg_temp.assert_eq('12 only bot/spectator: finished', (select r->>'status' from ste_first), 'finished');
select pg_temp.assert_eq('12 the winning call owns the finish (the route owes the bookkeeping for it)', (select r->>'finished_now' from ste_first), 'true');
select pg_temp.assert_eq('12 ...the finish has a committed timestamp (two NULLs would otherwise agree)', (pg_temp.g('STE')).finished_at is not null, true);
select pg_temp.assert_eq('12 ...and reports the finish it wrote', ((select r->>'finished_at' from ste_first))::timestamptz, (pg_temp.g('STE')).finished_at);
select pg_temp.assert_eq('12 the active round closes in the finish transaction, at the finish time', (select count(*) from public.rounds where game_id = 'STE' and round_number = 1 and status = 'finished' and ended_at = (pg_temp.g('STE')).finished_at), 1::bigint);
select pg_temp.assert_eq('12 a pending round is left alone', (select status from public.rounds where game_id = 'STE' and round_number = 2), 'pending');
select pg_temp.assert_eq('12 finished_now on the repeat', pg_temp.alone('STE')->>'finished_now', 'false');
select pg_temp.assert_eq('12 reason', (pg_temp.g('STE')).result_reason, 'host_ended');
select pg_temp.assert_eq('12 seat kept', (select count(*) from public.players where id = pg_temp.hostid('STE')), 1::bigint);
select pg_temp.assert_eq('12 host reference kept', (pg_temp.g('STE')).host_player_id, pg_temp.hostid('STE'));
select pg_temp.assert_eq('12 tracked: marker', (pg_temp.g('STE')).finish_bookkeeping->>'attempts', '0');
select pg_temp.mk('STF', 'finished');
update public.games set result_reason = 'admin_ended' where id = 'STF';
select pg_temp.assert_eq('12 finished for another reason: continue', pg_temp.alone('STF')->>'status', 'continue');
select pg_temp.assert_eq('12 ... and says the game is finished (the seat must be kept)', pg_temp.alone('STF')->>'game_status', 'finished');
select pg_temp.assert_eq('12 live continue reports the live status', pg_temp.alone('ST1')->>'game_status', 'active');
do $$ begin
  perform public.end_game_if_host_alone(null, '00000000-0000-0000-0000-000000000001', null, 1, true);
  raise exception 'FAIL: NULL game id accepted';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;

-- 12a. Only the CURRENT host's leave ends the game: the only other eligible player asking (the host seat itself sits out as a
--      spectator, so the roster check alone would call them alone) is not the host and never finishes it.
select pg_temp.mk('STN', 'active');
insert into public.players (id, game_id, name, joined_at, spectator) values (pg_temp.hostid('STN'), 'STN', 'Host', now(), true);
update public.games set host_player_id = pg_temp.hostid('STN') where id = 'STN';
delete from public.players where id = pg_temp.early('STN');
select pg_temp.assert_eq('12a a non-host asking: continue, the game stays live', public.end_game_if_host_alone('STN', pg_temp.late('STN'), null, 1, false)->>'status' || ':' || (pg_temp.g('STN')).status, 'continue:active');

-- 12b. An untracked end writes no marker.
select pg_temp.mk('STL', 'active');
insert into public.players (id, game_id, name, joined_at) values (pg_temp.hostid('STL'), 'STL', 'Host', now());
update public.games set host_player_id = pg_temp.hostid('STL') where id = 'STL';
delete from public.players where id in (pg_temp.early('STL'), pg_temp.late('STL'));
select pg_temp.assert_eq('12b untracked end: finished', pg_temp.alone('STL', 1, false)->>'finished_now', 'true');
select pg_temp.assert_eq('12b untracked end: no marker', (pg_temp.g('STL')).finish_bookkeeping is null, true);

-- 12c. A nominee that stopped being ELIGIBLE (spectator / bot) does not count: the election replaces it.
select pg_temp.mk('STK', 'active');
update public.players set spectator = true where id = pg_temp.late('STK');
update public.games set pending_host_player_id = pg_temp.late('STK') where id = 'STK';
select pg_temp.assert_eq('12c spectator nominee: re-elected', pg_temp.settle('STK')->>'status', 'nominated');
select pg_temp.assert_eq('12c the eligible player replaces it', (pg_temp.g('STK')).pending_host_player_id, pg_temp.early('STK'));
select pg_temp.mk('STM', 'active');
update public.games set pending_host_player_id = ('00000000-0000-0000-0000-0000000003' || lpad(ascii('M')::text, 2, '0'))::uuid where id = 'STM';
select pg_temp.assert_eq('12c bot nominee: re-elected', pg_temp.settle('STM')->>'status', 'nominated');
select pg_temp.assert_eq('12c bot replaced by the eligible player', (pg_temp.g('STM')).pending_host_player_id, pg_temp.early('STM'));

-- 12d. end_game_if_host_alone: a pending nominee blocks the end only while ELIGIBLE (same rule as the settlement).
select pg_temp.mk('STV', 'active');
delete from public.players where id in (pg_temp.early('STV'), pg_temp.late('STV'));
insert into public.players (id, game_id, name, joined_at, spectator) values (pg_temp.hostid('STV'), 'STV', 'Host', now(), false);
insert into public.players (id, game_id, name, joined_at, spectator) values (pg_temp.late('STV'), 'STV', 'Nominee', now(), true);
update public.games set host_player_id = pg_temp.hostid('STV'), pending_host_player_id = pg_temp.late('STV') where id = 'STV';
select pg_temp.assert_eq('12d spectator nominee: the host leaving alone still ends the game', public.end_game_if_host_alone('STV', pg_temp.hostid('STV'), null, 1, false)->>'status', 'finished');
select pg_temp.assert_eq('12d the game is finished with its reason', (pg_temp.g('STV')).result_reason, 'host_ended');
select pg_temp.assert_eq('12d the dead nomination is cleared', (pg_temp.g('STV')).pending_host_player_id, null::uuid);
select pg_temp.assert_eq('12d the host keeps the seat', (select count(*) from public.players where id = pg_temp.hostid('STV')), 1::bigint);
select pg_temp.mk('STW', 'active');
delete from public.players where id = pg_temp.late('STW');
update public.players set spectator = true where id = pg_temp.early('STW');
insert into public.players (id, game_id, name, joined_at) values (pg_temp.hostid('STW'), 'STW', 'Host', now());
update public.players set spectator = false where id = pg_temp.early('STW');
update public.games set host_player_id = pg_temp.hostid('STW'), pending_host_player_id = pg_temp.early('STW') where id = 'STW';
select pg_temp.assert_eq('12d eligible nominee: continue (the handoff path)', public.end_game_if_host_alone('STW', pg_temp.hostid('STW'), null, 1, false)->>'status', 'continue');

-- 12e. The settlement that finds nobody eligible (and finishes nothing) also clears a nomination that stopped being eligible (nobody can claim it).
select pg_temp.mk('STO', 'active');
delete from public.players where id = pg_temp.early('STO');
update public.players set spectator = true where id = pg_temp.late('STO');
update public.games set pending_host_player_id = pg_temp.late('STO'), pending_host_nominated_at = now() where id = 'STO';
select pg_temp.assert_eq('12e dead nominee: settled, the game stays live', pg_temp.settle('STO', false)->>'status' || ':' || (pg_temp.g('STO')).status, 'settled:active');
select pg_temp.assert_eq('12e ...and clears the dead nomination', (pg_temp.g('STO')).pending_host_player_id, null::uuid);

-- 13. FOR KEY SHARE with ORDER BY ... LIMIT 1 is accepted and still picks the oldest eligible player.
select pg_temp.mk('STG', 'active');
select pg_temp.assert_eq('13 oldest picked under the row lock', pg_temp.settle('STG')->>'nominee', pg_temp.early('STG')::text);

-- 14. remove_player_if_game_open: deletes the seat only while the game is open (the caller's status read can be stale).
select pg_temp.mk('STH', 'active');
select pg_temp.assert_eq('14 open: deleted', public.remove_player_if_game_open('STH', pg_temp.late('STH'))->>'status', 'deleted');
select pg_temp.assert_eq('14 open: gone', (select count(*) from public.players where id = pg_temp.late('STH')), 0::bigint);
update public.games set status = 'finished' where id = 'STH';
select pg_temp.assert_eq('14 finished: refused', public.remove_player_if_game_open('STH', pg_temp.early('STH'))->>'status', 'game_finished');
select pg_temp.assert_eq('14 finished: seat kept', (select count(*) from public.players where id = pg_temp.early('STH')), 1::bigint);
select pg_temp.assert_eq('14 missing game', public.remove_player_if_game_open('NOPE1', pg_temp.early('STH'))->>'status', 'game_missing');
select pg_temp.mk('STI', 'waiting');
select pg_temp.assert_eq('14 lobby: deleted', public.remove_player_if_game_open('STI', pg_temp.early('STI'))->>'status', 'deleted');
-- A player of ANOTHER game is never deleted through the wrong game id.
select pg_temp.mk('STJ', 'active');
select public.remove_player_if_game_open('STI', pg_temp.late('STJ'));
select pg_temp.assert_eq('14 wrong game id: the other game keeps its seat', (select count(*) from public.players where id = pg_temp.late('STJ')), 1::bigint);
do $$ begin
  perform public.remove_player_if_game_open(null, '00000000-0000-0000-0000-000000000001');
  raise exception 'FAIL: NULL game id accepted';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;

do $$ begin
  perform public.remove_player_if_game_open('STH', '00000000-0000-0000-0000-000000000001', p_host_leave => null);
  raise exception 'FAIL: NULL host-leave flag accepted';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;

-- 14e. The host leaving ALONE is finished under the same lock that would delete the seat: the seat is kept, nothing deleted.
select pg_temp.mk('ST(', 'active');
update public.games set host_player_id = pg_temp.late('ST('), pending_host_player_id = pg_temp.early('ST(') where id = 'ST(';
update public.players set spectator = true where id = pg_temp.early('ST(');
insert into public.rounds (game_id, round_number, status, started_at) values ('ST(', 1, 'active', now());
select pg_temp.assert_eq('14e host alone: finished instead of deleted', public.remove_player_if_game_open('ST(', pg_temp.late('ST('), p_host_leave => true, p_sessions_played => (pg_temp.g('ST(')).sessions_played)->>'status', 'host_ended');
select pg_temp.assert_eq('14e the game is finished with its reason', (pg_temp.g('ST(')).result_reason, 'host_ended');
select pg_temp.assert_eq('14e the host keeps the seat (and their results)', (select count(*) from public.players where id = pg_temp.late('ST(')), 1::bigint);
select pg_temp.assert_eq('14e the active round closes in the finish transaction, at the finish time', (select count(*) from public.rounds where game_id = 'ST(' and status = 'finished' and ended_at = (pg_temp.g('ST(')).finished_at), 1::bigint);
select pg_temp.assert_eq('14e the dead nomination is cleared', (pg_temp.g('ST(')).pending_host_player_id, null::uuid);
-- With an eligible successor the host seat is deleted as usual; a non-host never triggers it; a replayed session is left to settle.
select pg_temp.mk('ST)', 'active');
update public.games set host_player_id = pg_temp.late('ST)') where id = 'ST)';
select pg_temp.assert_eq('14e an eligible successor exists: the seat is deleted', public.remove_player_if_game_open('ST)', pg_temp.late('ST)'), p_host_leave => true, p_sessions_played => (pg_temp.g('ST)')).sessions_played)->>'status', 'deleted');
select pg_temp.mk('ST*', 'active');
update public.games set host_player_id = pg_temp.early('ST*') where id = 'ST*';
select pg_temp.assert_eq('14e a NON-host leaving is never turned into a finish', public.remove_player_if_game_open('ST*', pg_temp.late('ST*'), p_host_leave => true, p_sessions_played => (pg_temp.g('ST*')).sessions_played)->>'status', 'deleted');
select pg_temp.assert_eq('14e ...and the game stays live', (pg_temp.g('ST*')).status, 'active');
select pg_temp.mk('ST+', 'active');
delete from public.players where id in (pg_temp.early('ST+'));
update public.games set host_player_id = pg_temp.late('ST+'), sessions_played = 9 where id = 'ST+';
select pg_temp.assert_eq('14e a stale host leave (another generation) is rejected: nothing changes', public.remove_player_if_game_open('ST+', pg_temp.late('ST+'), p_host_leave => true, p_sessions_played => 1)->>'status', 'session_changed');
select pg_temp.assert_eq('14e ...the seat stays and the game is untouched', (select count(*) from public.players where id = pg_temp.late('ST+')) || ':' || (pg_temp.g('ST+')).status, '1:active');
select pg_temp.assert_eq('14e the tracked marker is written only when asked', (select finish_bookkeeping is not null from public.games where id = 'ST(') , false);


-- 14c. Joiners mode: the participant row goes with the seat in ONE transaction, and a finish keeps BOTH.
select pg_temp.mk('STR', 'active');
insert into public.participants (game_id, name) values ('STR', 'Late'), ('STR', 'Early');
-- The seat's OWN participant row goes (by participant_id), never a same-named participant of someone else.
create temp table pt_ids as select (select id from public.participants where game_id = 'STR' and name = 'Late') as linked, gen_random_uuid() as other;
insert into public.participants (id, game_id, name) select other, 'STR', 'Late' from pt_ids;
update public.players set participant_id = (select linked from pt_ids) where id = pg_temp.late('STR');
select pg_temp.assert_eq('14c deleted', public.remove_player_if_game_open('STR', pg_temp.late('STR'), p_participant_name => 'Late')->>'status', 'deleted');
select pg_temp.assert_eq('14c the seat own (linked) participant is gone', (select count(*) from public.participants where id = (select linked from pt_ids)), 0::bigint);
select pg_temp.assert_eq('14c the same-named OTHER participant survives', (select count(*) from public.participants where id = (select other from pt_ids)), 1::bigint);
-- A call for an ABSENT seat removes no participant at all.
select pg_temp.assert_eq('14c absent seat: deleted answer', public.remove_player_if_game_open('STR', pg_temp.late('STR'), p_participant_name => 'Late')->>'status', 'deleted');
select pg_temp.assert_eq('14c absent seat: no participant removed', (select count(*) from public.participants where id = (select other from pt_ids)), 1::bigint);
select pg_temp.assert_eq('14c other participant kept', (select count(*) from public.participants where game_id = 'STR' and name = 'Early'), 1::bigint);
select pg_temp.assert_eq('14c seat gone', (select count(*) from public.players where id = pg_temp.late('STR')), 0::bigint);
update public.games set status = 'finished' where id = 'STR';
select pg_temp.assert_eq('14c finished: refused', public.remove_player_if_game_open('STR', pg_temp.early('STR'), p_participant_name => 'Early')->>'status', 'game_finished');
-- An UNLINKED seat whose name matches TWO participants: refused, nothing deleted (the seat stays too).
select pg_temp.mk('ST;', 'active');
insert into public.participants (game_id, name) values ('ST;', 'Late'), ('ST;', 'Late'), ('ST;', 'Early');
select pg_temp.assert_eq('14c ambiguous name: refused', public.remove_player_if_game_open('ST;', pg_temp.late('ST;'), p_participant_name => 'Late')->>'status', 'participant_ambiguous');
select pg_temp.assert_eq('14c ambiguous name: both participants kept', (select count(*) from public.participants where game_id = 'ST;' and name = 'Late'), 2::bigint);
select pg_temp.assert_eq('14c ambiguous name: the seat is not deleted either', (select count(*) from public.players where id = pg_temp.late('ST;')), 1::bigint);
-- An unambiguous unlinked name still goes with the seat; an unlinked seat with NO matching participant just goes.
select pg_temp.assert_eq('14c unambiguous unlinked name: deleted', public.remove_player_if_game_open('ST;', pg_temp.early('ST;'), p_participant_name => 'Early')->>'status', 'deleted');
select pg_temp.assert_eq('14c ...with its one participant', (select count(*) from public.participants where game_id = 'ST;' and name = 'Early'), 0::bigint);
-- An UNLINKED seat renamed after the caller read its name (a rename takes no games lock): the name the caller holds no longer
-- identifies this seat, so nothing is deleted (not the seat, not the participant that happens to carry the old name).
select pg_temp.mk('ST<', 'active');
insert into public.participants (game_id, name) values ('ST<', 'Late');
update public.players set name = 'Renamed' where id = pg_temp.late('ST<');
select pg_temp.assert_eq('14c renamed seat: refused', public.remove_player_if_game_open('ST<', pg_temp.late('ST<'), p_participant_name => 'Late')->>'status', 'seat_renamed');
select pg_temp.assert_eq('14c renamed seat: the participant with the old name is kept', (select count(*) from public.participants where game_id = 'ST<' and name = 'Late'), 1::bigint);
select pg_temp.assert_eq('14c renamed seat: the seat is kept', (select count(*) from public.players where id = pg_temp.late('ST<')), 1::bigint);
select pg_temp.assert_eq('14c renamed seat: with the current name it goes, with no participant', public.remove_player_if_game_open('ST<', pg_temp.late('ST<'), p_participant_name => 'Renamed')->>'status', 'deleted');
select pg_temp.assert_eq('14c renamed seat: the retry with the current name deleted the seat', (select count(*) from public.players where id = pg_temp.late('ST<')), 0::bigint);
select pg_temp.assert_eq('14c ...and the old-name participant is still kept', (select count(*) from public.participants where game_id = 'ST<' and name = 'Late'), 1::bigint);
select pg_temp.assert_eq('14c finished: participant kept', (select count(*) from public.participants where game_id = 'STR' and name = 'Early'), 1::bigint);
select pg_temp.assert_eq('14c finished: seat kept', (select count(*) from public.players where id = pg_temp.early('STR')), 1::bigint);

do $$ begin
  perform public.remove_player_if_game_open(null, '00000000-0000-0000-0000-000000000001');
  raise exception 'FAIL: NULL game id accepted';
exception when raise_exception then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;

-- 15. Lock modes (the two-session behaviour is in settle-host-leave-locks.sh): the election locks the candidate FOR NO KEY
--     UPDATE, the nominee eligibility check locks the nominee the same way, and a removal locks the game row FOR NO KEY
--     UPDATE (FOR SHARE let two concurrent removals deadlock).
select pg_temp.assert_eq('15 election lock', pg_get_functiondef('public.settle_host_leave(text, uuid, uuid, timestamptz, integer, boolean)'::regprocedure) ~* 'for no key update;', true);
select pg_temp.assert_eq('15 nominee check lock', pg_get_functiondef('public.settle_host_leave(text, uuid, uuid, timestamptz, integer, boolean)'::regprocedure) ~* 'spectator = false and is_eliminated = false\s+(--[^\n]*\n\s*)*and not exists \(select 1 from public.word_rush_sessions s where s.game_id = v_id and players.id = any \(s.leavers\)\)\s+(--[^\n]*\n\s*)*for no key update\s+\)\)', true);
select pg_temp.assert_eq('15 removal lock', pg_get_functiondef('public.remove_player_if_game_open(text, uuid, text, boolean, integer, boolean)'::regprocedure) ~* 'upper\(p_game_id\) for no key update', true);
select pg_temp.assert_eq('15 removal does not take FOR SHARE', pg_get_functiondef('public.remove_player_if_game_open(text, uuid, text, boolean, integer, boolean)'::regprocedure) ~* 'for share', false);
-- ...and both host-left finish paths take the GAMES row first, with nothing locked before it (the order that is deadlock-free against a hard game
-- deletion, which holds the games row and cascades to the rounds; the two-session case is D).
select pg_temp.assert_eq('15 end_game_if_host_alone takes the games row first', pg_get_functiondef('public.end_game_if_host_alone(text, uuid, timestamptz, integer, boolean)'::regprocedure) ~* 'v_id := upper\(p_game_id\);\s+(--[^\n]*\n\s*)*select \* into v_game from public\.games where id = v_id for update', true);
select pg_temp.assert_eq('15 end_game_if_host_alone locks no round before the games row', position('perform 1 from public.rounds' in pg_get_functiondef('public.end_game_if_host_alone(text, uuid, timestamptz, integer, boolean)'::regprocedure)) = 0, true);
select pg_temp.assert_eq('15 remove_player_if_game_open locks no round before the games row', position('perform 1 from public.rounds' in pg_get_functiondef('public.remove_player_if_game_open(text, uuid, text, boolean, integer, boolean)'::regprocedure)) = 0, true);

-- 9e. A Start in the SAME replay generation (session_started_at set, sessions_played equal) is the same session: the departed
--     host's linkage is still this leave's to release; a REPLAY (sessions_played differs) keeps it.
select pg_temp.mk('ST.', 'active');
update public.games set host_user_id = '11111111-1111-1111-1111-111111111111', session_started_at = now() where id = 'ST.';
select pg_temp.assert_eq('9e start in the same generation: nominated', pg_temp.settle('ST.')->>'status', 'nominated');
select pg_temp.assert_eq('9e ...and the departed host linkage is released', (pg_temp.g('ST.')).host_user_id, null::uuid);

-- 17e. A seat is never inserted into a game its host ENDED (decided under the games row lock); other games are unaffected.
select pg_temp.mk('ST=', 'finished');
update public.games set result_reason = 'host_ended' where id = 'ST=';
do $$ begin
  begin
    insert into public.players (id, game_id, name) values ('00000000-0000-0000-0000-0000000005aa', 'ST=', 'LateJoiner');
    raise exception 'FAIL 17e: a seat was inserted into a finished game';
  exception when others then
    if sqlerrm like 'FAIL%' then raise; end if;
    if sqlerrm not like 'game_finished:%' then raise exception 'FAIL 17e: unexpected error %', sqlerrm; end if;
  end;
end $$;
-- ...and a duplicate NAME into that room answers the finish (the guard fires before the join rules), not "name taken".
do $$ begin
  begin
    insert into public.players (id, game_id, name) values ('00000000-0000-0000-0000-0000000005ad', 'ST=', 'Late');
    raise exception 'FAIL 17e: a duplicate-name seat was inserted into a finished game';
  exception when others then
    if sqlerrm like 'FAIL%' then raise; end if;
    if sqlerrm not like 'game_finished:%' then raise exception 'FAIL 17e: duplicate name answered % instead of game_finished', sqlerrm; end if;
  end;
end $$;
select pg_temp.assert_eq('17e ...nothing was seated', (select count(*) from public.players where id = '00000000-0000-0000-0000-0000000005aa'), 0::bigint);
-- A game that finished any OTHER way keeps taking late joiners exactly as before.
select pg_temp.mk('ST^', 'finished');
update public.games set result_reason = 'admin_ended' where id = 'ST^';
insert into public.players (id, game_id, name) values ('00000000-0000-0000-0000-0000000005ac', 'ST^', 'ResultsViewer');
select pg_temp.assert_eq('17e a game finished another way still seats a late joiner', (select count(*) from public.players where id = '00000000-0000-0000-0000-0000000005ac'), 1::bigint);
select pg_temp.mk('ST:', 'active');
insert into public.players (id, game_id, name) values ('00000000-0000-0000-0000-0000000005ab', 'ST:', 'Joiner');
select pg_temp.assert_eq('17e an active game still takes a seat', (select count(*) from public.players where id = '00000000-0000-0000-0000-0000000005ab'), 1::bigint);
select pg_temp.assert_eq('17e the guard locks the games row FOR NO KEY UPDATE (the level the lobby trigger already takes)',
  pg_get_functiondef('public.players_require_unfinished_game()'::regprocedure) ~* 'from public.games where id = new.game_id for no key update', true);
select pg_temp.assert_eq('17e not callable by clients', has_function_privilege('anon', 'public.players_require_unfinished_game()', 'execute') or has_function_privilege('authenticated', 'public.players_require_unfinished_game()', 'execute'), false);

-- 17d. The host-leave path takes the games row FOR UPDATE (a join's KEY SHARE conflicts with it), the other removals do not;
--      event times taken after a lock wait are clock_timestamp(), not the transaction start.
select pg_temp.assert_eq('17d host-leave removal locks FOR UPDATE',
  pg_get_functiondef('public.remove_player_if_game_open(text, uuid, text, boolean, integer, boolean)'::regprocedure) ~* 'if p_host_leave or p_participant_name is not null then\s+select \* into v_game from public.games where id = upper\(p_game_id\) for update;', true);
select pg_temp.assert_eq('17d no function of this change takes the transaction-start time for an event',
  (select count(*) from pg_proc where proname in ('settle_host_leave', 'end_game_if_host_alone', 'remove_player_if_game_open')
     and pronamespace = 'public'::regnamespace and pg_get_functiondef(oid) ~* 'v_now := now\(\)|started_at = now\(\)'), 0::bigint);

-- 16. A recorded leaver (seat awaiting its delete) is not a successor: neither as the pending nominee nor in the election.
select pg_temp.remk('STU', 'active');
insert into public.word_rush_sessions (id, game_id, mode, prompt_mode, num_teams, total_rounds, turn_seconds, phase, roster, leavers)
  values ('19191919-0000-4000-8000-000000001911', 'STU', 'individual', 'automatic', 1, 3, 60, 'playing', array[pg_temp.late('STU')], array[pg_temp.early('STU')]);
select pg_temp.assert_eq('16 the election skips the older player who has left', pg_temp.settle('STU', false)->>'nominee', pg_temp.late('STU')::text);
update public.games set pending_host_player_id = pg_temp.early('STU') where id = 'STU';
select pg_temp.assert_eq('16 a pending nominee who has left is replaced', pg_temp.settle('STU', false)->>'nominee', pg_temp.late('STU')::text);
select pg_temp.assert_eq('16 ...a nominee who has NOT left is retained', pg_temp.settle('STU', false)->>'status', 'settled');
update public.games set host_player_id = pg_temp.late('STU'), pending_host_player_id = null where id = 'STU';
select pg_temp.assert_eq('16 end_game_if_host_alone: the only other human has left, so the host is alone and the game ends',
  public.end_game_if_host_alone('STU', pg_temp.late('STU'), (pg_temp.g('STU')).session_started_at, (pg_temp.g('STU')).sessions_played, false)->>'status', 'finished');

-- 17. The same-name participants a removal counts are LOCKED by that statement and are the rows deleted.
select pg_temp.assert_eq('17 remove_player_if_game_open locks the counted participants',
  pg_get_functiondef('public.remove_player_if_game_open(text, uuid, text, boolean, integer, boolean)'::regprocedure) ~* 'pt\.name = p_participant_name[^;]*for update', true);
select pg_temp.assert_eq('17 it deletes exactly the locked rows that no seat references at the delete, never by name again',
  (select count(*) from pg_proc where proname = 'remove_player_if_game_open' and pronamespace = 'public'::regnamespace
     and pg_get_functiondef(oid) ~* 'delete from public.participants pt\s+where pt.id = any \(coalesce\(v_name_ids[^;]*and not exists \(select 1 from public.players pl where pl.participant_id = pt.id\)'
     and pg_get_functiondef(oid) !~* 'delete from public.participants where game_id = [^;]* and name = '), 1::bigint);

-- The finish transaction records the bookkeeping marker, bound to its own finished_at, for EVERY finish path, and a repeat never
-- rewrites it. A retry that reports finished_now = false only PRESERVES the durable marker: the route runs the bookkeeping on a
-- finished_now = true answer (the request that committed the finish), not on that retry, so nothing here resumes it in-request.
select pg_temp.remk('STU', 'active');
update public.games set host_player_id = pg_temp.late('STU') where id = 'STU';
delete from public.players where id = pg_temp.early('STU');
create temp table stu_first as select public.remove_player_if_game_open('STU', pg_temp.late('STU'), p_host_leave => true, p_sessions_played => (pg_temp.g('STU')).sessions_played, p_track_bookkeeping => true) as r;
select pg_temp.assert_eq('M the removal-path finish when asked: host_ended', (select r->>'status' from stu_first), 'host_ended');
select pg_temp.assert_eq('M ...and the first response carries the finish timestamp (the route runs the finish work from it)', (select (r->>'finished_at')::timestamptz from stu_first), (select finished_at from public.games where id = 'STU' and finished_at is not null));
select pg_temp.assert_eq('M ...records the marker bound to its finished_at', ((pg_temp.g('STU')).finish_bookkeeping->>'finished_at')::timestamptz, (pg_temp.g('STU')).finished_at);
select pg_temp.assert_eq('M ...with no attempt made yet', (pg_temp.g('STU')).finish_bookkeeping->>'attempts', '0');
update public.games set finish_bookkeeping = jsonb_set(finish_bookkeeping, '{attempts}', '2') where id = 'STU';
select pg_temp.assert_eq('M a repeat of the leave is a finished game: refused, marker untouched', public.remove_player_if_game_open('STU', pg_temp.late('STU'), p_host_leave => true, p_sessions_played => (pg_temp.g('STU')).sessions_played, p_track_bookkeeping => true)->>'status', 'game_finished');
select pg_temp.assert_eq('M ...and the refusal carries the finish identity (finished_at, reason, generation)',
  (select (r->>'finished_at')::timestamptz = (pg_temp.g('STU')).finished_at and r->>'result_reason' = 'host_ended' and r->>'generation_matches' = 'true'
     from (select public.remove_player_if_game_open('STU', pg_temp.late('STU'), p_host_leave => true, p_sessions_played => (pg_temp.g('STU')).sessions_played, p_track_bookkeeping => true) as r) x), true);
select pg_temp.assert_eq('M ...a leave of another generation sees generation_matches = false',
  public.remove_player_if_game_open('STU', pg_temp.late('STU'), p_host_leave => true, p_sessions_played => (pg_temp.g('STU')).sessions_played + 1, p_track_bookkeeping => true)->>'generation_matches', 'false');
select pg_temp.assert_eq('M ...the progress already recorded is kept', (pg_temp.g('STU')).finish_bookkeeping->>'attempts', '2');
select pg_temp.assert_eq('M the end check repeat reports finished_now = false and keeps the marker (preserved, not resumed by this retry)',
  public.end_game_if_host_alone('STU', pg_temp.late('STU'), (pg_temp.g('STU')).session_started_at, (pg_temp.g('STU')).sessions_played, true)->>'finished_now', 'false');
select pg_temp.assert_eq('M ...marker still names the same finish', ((pg_temp.g('STU')).finish_bookkeeping->>'finished_at')::timestamptz, (pg_temp.g('STU')).finished_at);
select pg_temp.assert_eq('M ...and its progress', (pg_temp.g('STU')).finish_bookkeeping->>'attempts', '2');
select pg_temp.assert_eq('M the settlement repeat reports finished_now = false with the reason and keeps the marker',
  pg_temp.settle('STU', false, (pg_temp.g('STU')).sessions_played, true)->>'finished_now' || ':' || (pg_temp.settle('STU', false, (pg_temp.g('STU')).sessions_played, true)->>'result_reason') || ':' || ((pg_temp.g('STU')).finish_bookkeeping->>'attempts'), 'false:host_ended:2');

-- 8. The name fallback never takes a participant that ANOTHER seat is linked to.
select pg_temp.remk('STY', 'active');
update public.games set participant_mode = 'joiners' where id = 'STY';
create temp table nf_ids as select gen_random_uuid() as linked, gen_random_uuid() as free;
insert into public.participants (id, game_id, name) select linked, 'STY', 'Dup' from nf_ids;
insert into public.participants (id, game_id, name) select free, 'STY', 'Dup' from nf_ids;
update public.players set participant_id = (select linked from nf_ids) where id = pg_temp.early('STY');
update public.players set name = 'Dup' where id = pg_temp.late('STY');
select pg_temp.assert_eq('8 the unlinked seat is not "ambiguous" with another seat linked participant', public.remove_player_if_game_open('STY', pg_temp.late('STY'), p_participant_name => 'Dup')->>'status', 'deleted');
select pg_temp.assert_eq('8 ...only the unreferenced participant went', (select count(*) from public.participants where id = (select free from nf_ids)), 0::bigint);
select pg_temp.assert_eq('8 ...the participant linked to the other seat stays', (select count(*) from public.participants where id = (select linked from nf_ids)), 1::bigint);
select pg_temp.assert_eq('8 ...and that seat keeps its link', (select participant_id from public.players where id = pg_temp.early('STY')), (select linked from nf_ids));

-- 12. A host leaving with an eligible successor hands over in the SAME transaction as the seat deletion (the successor is locked).
select pg_temp.remk('STY', 'active');
update public.games set host_player_id = pg_temp.late('STY') where id = 'STY';
-- Candidates that must NOT be chosen although they joined EARLIER than Early: a non-bot spectator, and a non-spectator who is a recorded leaver.
insert into public.players (id, game_id, name, joined_at, is_bot, spectator) values
  ('00000000-0000-0000-0000-000000000a01', 'STY', 'Spectator', now() - interval '30 minutes', false, true),
  ('00000000-0000-0000-0000-000000000a02', 'STY', 'Gone', now() - interval '40 minutes', false, false);
insert into public.word_rush_sessions (id, game_id, mode, prompt_mode, num_teams, total_rounds, turn_seconds, phase, roster, leavers)
  values ('19191919-0000-4000-8000-000000001999', 'STY', 'individual', 'automatic', 1, 3, 60, 'playing', array[pg_temp.late('STY'), pg_temp.early('STY')], array['00000000-0000-0000-0000-000000000a02'::uuid]);
select pg_temp.assert_eq('12 the successor is found and locked (a spectator and a recorded leaver are skipped)', public.lock_host_successor('STY', pg_temp.late('STY')), pg_temp.early('STY'));
-- (the departing host is made ineligible too for this check, so only the bot, the spectator and the recorded leaver remain)
update public.players set spectator = true where id = pg_temp.late('STY');
select pg_temp.assert_eq('12 with Early excluded only a bot, a spectator and a recorded leaver remain: none is a successor', (select count(*) from (select public.lock_host_successor('STY', pg_temp.early('STY')) as r) q where r is not null), 0::bigint);
update public.players set spectator = false where id = pg_temp.late('STY');
delete from public.word_rush_sessions where game_id = 'STY';
delete from public.players where id in ('00000000-0000-0000-0000-000000000a01', '00000000-0000-0000-0000-000000000a02');
create temp table y_host as select public.remove_player_if_game_open('STY', pg_temp.late('STY'), p_host_leave => true, p_sessions_played => (pg_temp.g('STY')).sessions_played) as r;
select pg_temp.assert_eq('12 the host leaves', (select r->>'status' from y_host), 'deleted');
select pg_temp.assert_eq('12 ...and the answer carries the handoff that committed with the seat deletion (the delete trigger had nominated, the settlement found the nominee in place)', (select (r->>'handoff_settled')::boolean::text || ':' || (r->'handoff'->>'status') from y_host), 'true:settled');
select pg_temp.assert_eq('12 ...and the successor is nominated by that very call', (pg_temp.g('STY')).pending_host_player_id, pg_temp.early('STY'));
select pg_temp.assert_eq('12 the helper takes FOR NO KEY UPDATE', pg_get_functiondef('public.lock_host_successor(text, uuid)'::regprocedure) ~* 'for no key update;', true);

-- 2. The end check names the finish AND whether it belongs to the generation the caller inspected.
select pg_temp.remk('STU', 'active');
update public.games set host_player_id = pg_temp.late('STU'), status = 'finished', result_reason = 'host_ended', finished_at = '2030-03-03T00:00:00Z', sessions_played = 8 where id = 'STU';
create temp table stu_same as select public.end_game_if_host_alone('STU', pg_temp.late('STU'), null, 8, true) as r;
select pg_temp.assert_eq('2 same generation', (select r->>'generation_matches' from stu_same), 'true');
-- (the answer names the finish it read: status, flag AND instant; compared as a timestamptz, never as text)
select pg_temp.assert_eq('2 same generation: finished, not by this call', (select (r->>'status') || ':' || (r->>'finished_now') from stu_same), 'finished:false');
select pg_temp.assert_eq('2 same generation: the stored finished_at instant', (select (r->>'finished_at')::timestamptz from stu_same), '2030-03-03T00:00:00Z'::timestamptz);
create temp table stu_other as select public.end_game_if_host_alone('STU', pg_temp.late('STU'), null, 7, true) as r;
select pg_temp.assert_eq('2 another generation', (select r->>'generation_matches' from stu_other), 'false');
select pg_temp.assert_eq('2 another generation: the same stored finished_at instant', (select (r->>'finished_at')::timestamptz from stu_other), '2030-03-03T00:00:00Z'::timestamptz);

-- 10. A pending NOMINEE who leaves hands the nomination to the next eligible player (it is not just nulled).
select pg_temp.remk('STY', 'active');
insert into public.players (id, game_id, name, joined_at) values ('00000000-0000-0000-0000-0000000004ee', 'STY', 'Third', now());
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STY') where id = 'STY';
delete from public.players where id = pg_temp.early('STY');
select pg_temp.assert_eq('10 the nomination went to the next eligible player', (pg_temp.g('STY')).pending_host_player_id, pg_temp.late('STY'));
delete from public.players where id in (pg_temp.late('STY'), '00000000-0000-0000-0000-0000000004ee');
select pg_temp.assert_eq('10 nobody eligible left: the nomination is simply empty', (pg_temp.g('STY')).pending_host_player_id, null::uuid);

-- 0. A plain (non-host-leave) removal of the locked CURRENT host seat is refused by the database, never deleted without a handoff.
select pg_temp.remk('STY', 'active');
update public.games set host_player_id = pg_temp.late('STY') where id = 'STY';
select pg_temp.assert_eq('0 generic plain removal of the current host seat: refused', public.remove_player_if_game_open('STY', pg_temp.late('STY'))->>'status', 'host_changed');
select pg_temp.assert_eq('0 ...the seat stays', (select count(*) from public.players where id = pg_temp.late('STY')), 1::bigint);

-- 13. A lobby host (a WAITING game) with a successor hands over in the SAME transaction as the seat deletion.
update public.games set status = 'waiting' where id = 'STY';
select pg_temp.assert_eq('13 lobby host leave: deleted', public.remove_player_if_game_open('STY', pg_temp.late('STY'), p_host_leave => true, p_sessions_played => (pg_temp.g('STY')).sessions_played)->>'status', 'deleted');
select pg_temp.assert_eq('13 ...and the successor is nominated by that call', (pg_temp.g('STY')).pending_host_player_id, pg_temp.early('STY'));

-- 12. The hand-over decides under the games row lock and never writes a nominee on a game that is no longer live.
select pg_temp.assert_eq('12 the delete trigger locks the games row (FOR NO KEY UPDATE) before it decides anything',
  pg_get_functiondef('public.players_hand_over_pending_host_before_delete()'::regprocedure) ~* 'from public\.games where id = old\.game_id for no key update;', true);
select pg_temp.assert_eq('12 ...and re-checks the live status on the LOCKED row',
  pg_get_functiondef('public.players_hand_over_pending_host_before_delete()'::regprocedure) ~* 'v_game\.status not in \(''waiting'', ''active''\)', true);
select pg_temp.remk('STG', 'finished');
update public.games set host_player_id = null, pending_host_player_id = pg_temp.late('STG') where id = 'STG';
delete from public.players where id = pg_temp.late('STG');
select pg_temp.assert_eq('12 a finished game gets no replacement nominee (only the foreign key clears the removed one)', (pg_temp.g('STG')).pending_host_player_id, null::uuid);

-- 26. A HOST seat removed with no nominee in place nominates the next eligible player in the same statement (whoever deletes it);
-- with a nominee in place the nomination stays; with nobody eligible nothing changes.
select pg_temp.remk('STG', 'active');
update public.games set host_player_id = pg_temp.late('STG') where id = 'STG';
delete from public.players where id = pg_temp.late('STG');
select pg_temp.assert_eq('26 a direct host-seat delete nominates the successor', (pg_temp.g('STG')).pending_host_player_id, pg_temp.early('STG'));
select pg_temp.remk('STG', 'active');
insert into public.players (id, game_id, name, joined_at) values ('00000000-0000-0000-0000-0000000005ee', 'STG', 'Third', now());
update public.games set host_player_id = pg_temp.late('STG'), pending_host_player_id = '00000000-0000-0000-0000-0000000005ee', pending_host_nominated_at = now() where id = 'STG';
delete from public.players where id = pg_temp.late('STG');
select pg_temp.assert_eq('26 ...an existing nominee stays', (pg_temp.g('STG')).pending_host_player_id, '00000000-0000-0000-0000-0000000005ee'::uuid);
select pg_temp.remk('STG', 'active');
update public.games set host_player_id = pg_temp.late('STG') where id = 'STG';
delete from public.players where id = pg_temp.early('STG');
delete from public.players where id = pg_temp.late('STG');
select pg_temp.assert_eq('26 ...nobody eligible: nothing is nominated', (pg_temp.g('STG')).pending_host_player_id, null::uuid);

-- 24. A nominee who leaves while a CURRENT host is still seated just cancels the transfer (the host is never nominated to themselves);
-- a hostless room still gets a replacement.
select pg_temp.remk('STG', 'active');
update public.games set host_player_id = pg_temp.early('STG'), pending_host_player_id = pg_temp.late('STG'), pending_host_nominated_at = now() where id = 'STG';
delete from public.players where id = pg_temp.late('STG');
select pg_temp.assert_eq('24 the cancelled transfer is cleared, the seated host is not re-nominated', coalesce((pg_temp.g('STG')).pending_host_player_id::text, '') || ':' || (pg_temp.g('STG')).host_player_id::text, ':' || pg_temp.early('STG')::text);
select pg_temp.remk('STG', 'active');
update public.games set host_player_id = null, pending_host_player_id = pg_temp.late('STG'), pending_host_nominated_at = now() where id = 'STG';
delete from public.players where id = pg_temp.late('STG');
select pg_temp.assert_eq('24 a hostless room: the next eligible player is nominated', (pg_temp.g('STG')).pending_host_player_id, pg_temp.early('STG'));

-- 25. end_game_if_host_alone names the finish it read when the game finished for another reason.
select pg_temp.remk('STH', 'active');
update public.games set host_player_id = pg_temp.late('STH'), status = 'finished', finished_at = '2030-03-03T00:00:00Z', result_reason = 'admin_ended' where id = 'STH';
-- (finished_at is compared as a timestamptz, never as text: the text form follows the session time zone)
select pg_temp.assert_eq('25 another-reason finish: continue, with its generation',
  (select (r->>'status') || ':' || (r->>'generation_matches') from (select public.end_game_if_host_alone('STH', pg_temp.late('STH'), null, (pg_temp.g('STH')).sessions_played, true) r) q),
  'continue:true');
select pg_temp.assert_eq('25 another-reason finish: its own finished_at instant',
  (select (r->>'finished_at')::timestamptz from (select public.end_game_if_host_alone('STH', pg_temp.late('STH'), null, (pg_temp.g('STH')).sessions_played, true) r) q),
  '2030-03-03T00:00:00Z'::timestamptz);

-- 28. A pending nominee who is no longer ELIGIBLE does not block the succession when the host seat is deleted by a path other
-- than the self-leave route (a kick, a per-game engine, a cascade): the oldest eligible player is nominated instead.
-- (Early hosts, Late is the nominee, the third player is the eligible one; the Bot is never one.)
create function pg_temp.mk_third(gid text) returns uuid language plpgsql as $$
declare v uuid := gen_random_uuid();
begin
  insert into public.players (id, game_id, name, joined_at, is_bot, spectator) values (v, gid, 'Third', now() - interval '5 minutes', false, false);
  return v;
end $$;
select pg_temp.remk('STJ', 'active');
select pg_temp.mk_third('STJ') as third \gset
update public.games set host_player_id = pg_temp.early('STJ'), pending_host_player_id = pg_temp.late('STJ'), pending_host_nominated_at = now() where id = 'STJ';
-- control: an ELIGIBLE nominee keeps the nomination when the host seat goes
delete from public.players where id = pg_temp.early('STJ');
select pg_temp.assert_eq('28 control: an eligible nominee stays', (pg_temp.g('STJ')).pending_host_player_id, pg_temp.late('STJ'));
-- the nominee spectates (the spectate route does not touch the nomination), the host seat is then deleted
select pg_temp.remk('STJ', 'active');
select pg_temp.mk_third('STJ') as third \gset
update public.games set host_player_id = pg_temp.early('STJ'), pending_host_player_id = pg_temp.late('STJ'), pending_host_nominated_at = now() where id = 'STJ';
update public.players set spectator = true where id = pg_temp.late('STJ');
delete from public.players where id = pg_temp.early('STJ');
select pg_temp.assert_eq('28 a spectating nominee is replaced by the eligible player', (pg_temp.g('STJ')).pending_host_player_id, :'third'::uuid);
-- ...nobody eligible left: the dead nomination is cleared (it must never keep pointing at a spectator)
select pg_temp.remk('STJ', 'active');
update public.games set host_player_id = pg_temp.early('STJ'), pending_host_player_id = pg_temp.late('STJ'), pending_host_nominated_at = now() where id = 'STJ';
update public.players set spectator = true where id = pg_temp.late('STJ');
delete from public.players where id = pg_temp.early('STJ');
select pg_temp.assert_eq('28 no eligible player: the nomination of the spectator is cleared', (pg_temp.g('STJ')).pending_host_player_id is null and (pg_temp.g('STJ')).pending_host_nominated_at is null, true);
-- a nominee recorded as a Word Rush leaver (seat still there) is no nominee either
select pg_temp.remk('STJ', 'active');
select pg_temp.mk_third('STJ') as third \gset
update public.games set host_player_id = pg_temp.early('STJ'), pending_host_player_id = pg_temp.late('STJ'), pending_host_nominated_at = now() where id = 'STJ';
insert into public.word_rush_sessions (id, game_id, mode, prompt_mode, num_teams, total_rounds, turn_seconds, phase, roster, leavers)
  values (gen_random_uuid(), 'STJ', 'individual', 'automatic', 1, 3, 60, 'playing', array[:'third'::uuid], array[pg_temp.late('STJ')]);
delete from public.players where id = pg_temp.early('STJ');
select pg_temp.assert_eq('28 a recorded leaver nominee is replaced', (pg_temp.g('STJ')).pending_host_player_id, :'third'::uuid);

-- 30. The pending nominee is a HINT, re-validated where it is USED. A demotion that lands after the host seat's deletion kept the
-- nominee (case Z of the lock test) leaves a spectator as nominee, transiently; nothing acts on it: the settlement that follows the
-- delete replaces it with the oldest eligible player, or, when nobody is eligible, clears it and leaves the room live for the reaper.
select pg_temp.remk('STG', 'active');
select pg_temp.mk_third('STG') as third30 \gset
update public.games set host_player_id = pg_temp.late('STG'), pending_host_player_id = pg_temp.early('STG'), pending_host_nominated_at = now() where id = 'STG';
delete from public.players where id = pg_temp.late('STG');
update public.players set spectator = true where id = pg_temp.early('STG');
select pg_temp.assert_eq('30 the stale nomination of a spectator may exist for a moment', (pg_temp.g('STG')).pending_host_player_id, pg_temp.early('STG'));
select pg_temp.assert_eq('30 ...use-time revalidation (settle_host_leave) replaces it', pg_temp.settle('STG')->>'status', 'nominated');
select pg_temp.assert_eq('30 ...with the eligible player', (pg_temp.g('STG')).pending_host_player_id, :'third30'::uuid);
-- the same with nobody else eligible: the settlement clears the dead nomination (and, as the seat is gone, finishes nothing)
select pg_temp.remk('STG', 'active');
update public.games set host_player_id = pg_temp.late('STG'), pending_host_player_id = pg_temp.early('STG'), pending_host_nominated_at = now() where id = 'STG';
delete from public.players where id = pg_temp.late('STG');
update public.players set spectator = true where id = pg_temp.early('STG');
select pg_temp.assert_eq('30 no eligible player: settled, the room stays live', pg_temp.settle('STG')->>'status' || ':' || (pg_temp.g('STG')).status, 'settled:active');
select pg_temp.assert_eq('30 ...and clears the nomination', (pg_temp.g('STG')).pending_host_player_id, null::uuid);
-- the stale nominee's own seat removal never re-nominates it and never lands on it as the successor
select pg_temp.remk('STG', 'active');
select pg_temp.mk_third('STG') as third30b \gset
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STG'), pending_host_nominated_at = now() where id = 'STG';
update public.players set spectator = true where id = pg_temp.early('STG');
select pg_temp.assert_eq('30 the election never picks the stale nominee', public.lock_host_successor('STG', pg_temp.late('STG')), :'third30b'::uuid);
-- ...and DELETING the stale nominee's seat (a hostless room) leaves the seat gone and the nomination on the next eligible player
delete from public.players where id = pg_temp.early('STG');
select pg_temp.assert_eq('30 the stale nominee''s seat is gone', (select count(*) from public.players where id = pg_temp.early('STG')), 0::bigint);
select pg_temp.assert_eq('30 ...and the nomination names the oldest eligible player (not the deleted spectator)', (pg_temp.g('STG')).pending_host_player_id, :'third30b'::uuid);

-- 31. The delete trigger only ever HANDS OVER, it never finishes a room, and neither does the settlement after it: with nobody else eligible
-- they do nothing (the accepted limit for a host who leaves after the route's host-alone check; the stale-lobby cron / idle reaper end such a room).
select pg_temp.remk('STN', 'active');
update public.games set host_player_id = pg_temp.late('STN') where id = 'STN';
update public.players set spectator = true where id = pg_temp.early('STN');
delete from public.players where id = pg_temp.late('STN');
select pg_temp.assert_eq('31 a bare delete of the host with nobody eligible leaves the room as it was', (select status from public.games where id = 'STN'), 'active');
select pg_temp.assert_eq('31 ...with no nomination', (pg_temp.g('STN')).pending_host_player_id, null::uuid);
select pg_temp.assert_eq('31 ...and the settlement that follows does not finish it either (the seat is gone: the reaper ends it)', pg_temp.settle('STN')->>'status' || ':' || (select status from public.games where id = 'STN'), 'settled:active');
-- the same for a nominee who leaves a hostless room with nobody else eligible
select pg_temp.remk('STN', 'active');
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STN'), pending_host_nominated_at = now() where id = 'STN';
update public.players set spectator = true where id = pg_temp.late('STN');
delete from public.players where id = pg_temp.early('STN');
select pg_temp.assert_eq('31 a hostless room whose only nominee leaves is not finished by the trigger', (select status from public.games where id = 'STN'), 'active');
-- the guarded removal of that last nominee deletes the seat and leaves the game ACTIVE (it finishes nothing)
select pg_temp.remk('STN', 'active');
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STN'), pending_host_nominated_at = now() where id = 'STN';
update public.players set spectator = true where id = pg_temp.late('STN');
select pg_temp.assert_eq('31 the guarded removal of the last nominee answers deleted', public.remove_player_if_game_open('STN', pg_temp.early('STN')) ->> 'status', 'deleted');
select pg_temp.assert_eq('31 ...the seat is gone', (select count(*) from public.players where id = pg_temp.early('STN')), 0::bigint);
select pg_temp.assert_eq('31 ...the game stays active', (select status from public.games where id = 'STN'), 'active');
select pg_temp.assert_eq('31 ...with no nomination', (pg_temp.g('STN')).pending_host_player_id, null::uuid);
-- with an eligible successor the delete nominates in the same transaction and the room plays on
select pg_temp.remk('STN', 'active');
update public.games set host_player_id = pg_temp.late('STN') where id = 'STN';
delete from public.players where id = pg_temp.late('STN');
select pg_temp.assert_eq('31 with an eligible successor the room plays on', (select status from public.games where id = 'STN'), 'active');
select pg_temp.assert_eq('31 ...with the successor nominated', (pg_temp.g('STN')).pending_host_player_id, pg_temp.early('STN'));
-- a finished room is never touched by the delete trigger (a retained result keeps what it ended with)
select pg_temp.remk('STN', 'active');
update public.games set host_player_id = pg_temp.late('STN'), status = 'finished', finished_at = now(), result_reason = 'normal' where id = 'STN';
update public.players set spectator = true where id = pg_temp.early('STN');
delete from public.players where id = pg_temp.late('STN');
select pg_temp.assert_eq('31 a finished room keeps its own reason', (pg_temp.g('STN')).result_reason, 'normal');

-- 32. claim_host_transfer: the claimant is re-validated on the locked row; the named and the open claim both go through it.
select pg_temp.remk('STM', 'active');
-- (clock_timestamp(): the claim RPC measures staleness against the wall clock, and now() is the start of this transaction, so a long
-- run would otherwise make the "fresh" nomination old enough to claim)
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STM'), pending_host_nominated_at = clock_timestamp() where id = 'STM';
select pg_temp.assert_eq('32 not the nominee and the nomination is fresh: no transfer', public.claim_host_transfer('STM', pg_temp.late('STM'), 'tok-new', 60)->>'status', 'no_transfer');
select pg_temp.assert_eq('32 a bot with no transfer to claim is told so (no seat is locked for it)', public.claim_host_transfer('STM', ('00000000-0000-0000-0000-0000000003' || lpad(ascii(substr('STM', 3))::text, 2, '0'))::uuid, 'tok-new', 60)->>'status', 'no_transfer');
select pg_temp.assert_eq('32 the named claim', public.claim_host_transfer('STM', pg_temp.early('STM'), 'tok-new', 60)->>'status', 'claimed');
select pg_temp.assert_eq('32 ...swaps the token', (pg_temp.g('STM')).host_token, 'tok-new');
select pg_temp.assert_eq('32 ...the claimant is the host', (pg_temp.g('STM')).host_player_id, pg_temp.early('STM'));
select pg_temp.assert_eq('32 ...and the nomination is cleared', (pg_temp.g('STM')).pending_host_player_id, null::uuid);
select pg_temp.assert_eq('32 a repeat claim finds nothing to claim', public.claim_host_transfer('STM', pg_temp.early('STM'), 'tok-again', 60)->>'status', 'no_transfer');
-- a named nominee who started spectating cannot claim, and the hostless room is re-nominated to the oldest eligible OTHER player
-- (the settlement that nominated it does not run again; without this the nomination would sit on a seat nobody can claim for)
select pg_temp.remk('STM', 'active');
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STM'), pending_host_nominated_at = clock_timestamp() where id = 'STM';
update public.players set spectator = true where id = pg_temp.early('STM');
select pg_temp.assert_eq('32 a nominee who started spectating cannot claim (re-validated on the locked row)', public.claim_host_transfer('STM', pg_temp.early('STM'), 'tok-new', 60)->>'status', 'not_eligible');
select pg_temp.assert_eq('32 ...and no host token was written', (pg_temp.g('STM')).host_token, 'tok-STM');
select pg_temp.assert_eq('32 ...and the nomination moved to the other eligible player', (pg_temp.g('STM')).pending_host_player_id, pg_temp.late('STM'));
select pg_temp.assert_eq('32 ...who claims immediately', public.claim_host_transfer('STM', pg_temp.late('STM'), 'tok-renom', 60)->>'status', 'claimed');
-- with a SEATED host the nomination is left alone (no election for a room that has a host)
select pg_temp.remk('STM', 'active');
update public.games set host_player_id = pg_temp.late('STM'), pending_host_player_id = pg_temp.early('STM'), pending_host_nominated_at = clock_timestamp() where id = 'STM';
update public.players set spectator = true where id = pg_temp.early('STM');
select pg_temp.assert_eq('32 a spectating nominee is refused while a host is seated', public.claim_host_transfer('STM', pg_temp.early('STM'), 'tok-new', 60)->>'status', 'not_eligible');
select pg_temp.assert_eq('32 ...and the nomination is not re-elected', (pg_temp.g('STM')).pending_host_player_id, pg_temp.early('STM'));
-- a nomination with NO timestamp (written before the column existed) is claimable by the nominee only, never open to others
select pg_temp.remk('STM', 'active');
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STM'), pending_host_nominated_at = null where id = 'STM';
select pg_temp.assert_eq('32 a nomination without a timestamp is not open to another player', public.claim_host_transfer('STM', pg_temp.late('STM'), 'tok-open', 60)->>'status', 'no_transfer');
select pg_temp.assert_eq('32 ...and no host token was written', (pg_temp.g('STM')).host_token, 'tok-STM');
select pg_temp.assert_eq('32 ...the named nominee still claims', public.claim_host_transfer('STM', pg_temp.early('STM'), 'tok-named', 60)->>'status', 'claimed');
-- the open claim: any eligible player, once the nomination is stale
select pg_temp.remk('STM', 'active');
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STM'), pending_host_nominated_at = now() - interval '2 minutes' where id = 'STM';
update public.players set spectator = true where id = pg_temp.late('STM');
select pg_temp.assert_eq('32 an open claim by a spectator is refused', public.claim_host_transfer('STM', pg_temp.late('STM'), 'tok-open', 60)->>'status', 'not_eligible');
update public.players set spectator = false where id = pg_temp.late('STM');
select pg_temp.assert_eq('32 an open claim of a stale nomination', public.claim_host_transfer('STM', pg_temp.late('STM'), 'tok-open', 60)->>'status', 'claimed');
select pg_temp.assert_eq('32 ...the claimant is the host', (pg_temp.g('STM')).host_player_id, pg_temp.late('STM'));
select pg_temp.assert_eq('32 missing game', public.claim_host_transfer('NOPE1', pg_temp.late('STM'), 'tok', 60)->>'status', 'game_missing');
select pg_temp.assert_eq('32 service_role only',
  (select has_function_privilege('service_role', 'public.claim_host_transfer(text, uuid, text, integer)', 'execute')
      and not has_function_privilege('authenticated', 'public.claim_host_transfer(text, uuid, text, integer)', 'execute')
      and not has_function_privilege('anon', 'public.claim_host_transfer(text, uuid, text, integer)', 'execute')), true);

-- 33. An ELIMINATED seat (Landmine elimination mode: is_eliminated = true, spectator stays false) is read-only and never a successor:
-- the election, the pending-nominee check, the host-alone decision, the delete trigger's nomination and the claim all agree.
select pg_temp.remk('STG', 'active');
update public.players set is_eliminated = true where id = pg_temp.early('STG');
select pg_temp.assert_eq('33 the election skips the older eliminated seat', public.lock_host_successor('STG', pg_temp.hostid('STG')), pg_temp.late('STG'));
update public.games set host_user_id = '11111111-1111-1111-1111-111111111111' where id = 'STG';
select pg_temp.assert_eq('33 settle nominates the active seat', pg_temp.settle('STG')->>'status', 'nominated');
select pg_temp.assert_eq('33 ...not the eliminated one', (pg_temp.g('STG')).pending_host_player_id, pg_temp.late('STG'));
-- a nominee who is eliminated afterwards no longer counts as a settled nomination: it is replaced
update public.games set pending_host_player_id = pg_temp.early('STG'), pending_host_nominated_at = now() where id = 'STG';
select pg_temp.assert_eq('33 an eliminated nominee is replaced by the election', pg_temp.settle('STG')->>'status', 'nominated');
select pg_temp.assert_eq('33 ...by the active seat', (pg_temp.g('STG')).pending_host_player_id, pg_temp.late('STG'));
-- the host alone with only an eliminated seat left: the game ends (it would otherwise hand the room to a read-only seat)
select pg_temp.remk('STG', 'active');
update public.players set is_eliminated = true where id = pg_temp.early('STG');
delete from public.players where id = pg_temp.late('STG');
insert into public.players (id, game_id, name, joined_at) values (pg_temp.hostid('STG'), 'STG', 'Host', now());
update public.games set host_player_id = pg_temp.hostid('STG') where id = 'STG';
select pg_temp.assert_eq('33 end_game_if_host_alone: only an eliminated seat remains, the host is alone', public.end_game_if_host_alone('STG', pg_temp.hostid('STG'), null, 1, false)->>'status', 'finished');
-- the delete trigger
select pg_temp.remk('STG', 'active');
update public.players set is_eliminated = true where id = pg_temp.early('STG');
update public.games set host_player_id = pg_temp.late('STG') where id = 'STG';
update public.players set is_eliminated = false where id = pg_temp.late('STG');
insert into public.players (id, game_id, name, joined_at) values ('00000000-0000-0000-0000-0000000005ef', 'STG', 'Fourth', now());
delete from public.players where id = pg_temp.late('STG');
select pg_temp.assert_eq('33 a host-seat delete nominates the active seat, not the older eliminated one', (pg_temp.g('STG')).pending_host_player_id, '00000000-0000-0000-0000-0000000005ef'::uuid);
-- an eliminated pending nominee does not keep the nomination when the host seat goes (the trigger re-validates it)
select pg_temp.remk('STG', 'active');
update public.players set is_eliminated = true where id = pg_temp.early('STG');
insert into public.players (id, game_id, name, joined_at) values ('00000000-0000-0000-0000-0000000005f0', 'STG', 'Fifth', now());
update public.games set host_player_id = pg_temp.late('STG'), pending_host_player_id = pg_temp.early('STG'), pending_host_nominated_at = now() where id = 'STG';
delete from public.players where id = pg_temp.late('STG');
select pg_temp.assert_eq('33 an eliminated nominee is replaced when the host seat is deleted', (pg_temp.g('STG')).pending_host_player_id, '00000000-0000-0000-0000-0000000005f0'::uuid);
-- the claim
select pg_temp.remk('STG', 'active');
update public.games set host_player_id = null, pending_host_player_id = pg_temp.early('STG'), pending_host_nominated_at = clock_timestamp() where id = 'STG';
update public.players set is_eliminated = true where id = pg_temp.early('STG');
select pg_temp.assert_eq('33 an eliminated nominee cannot claim', public.claim_host_transfer('STG', pg_temp.early('STG'), 'tok-new', 60)->>'status', 'not_eligible');
select pg_temp.assert_eq('33 ...and no host token was written', (pg_temp.g('STG')).host_token, 'tok-STG');
select pg_temp.assert_eq('33 ...and the hostless room is re-nominated to an eligible player', (select (pending_host_player_id is not null and pending_host_player_id <> pg_temp.early('STG') and exists (select 1 from public.players p where p.id = pending_host_player_id and p.is_eliminated = false and p.spectator = false and p.is_bot = false)) from public.games where id = 'STG'), true);
select pg_temp.assert_eq('33 ...and the new nominee claims immediately', public.claim_host_transfer('STG', (pg_temp.g('STG')).pending_host_player_id, 'tok-renom', 60)->>'status', 'claimed');

rollback;
