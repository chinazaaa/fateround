-- claim_game_start / release_game_start (migration 20261203650000): the start claim that serialises
-- POST /api/games/[code]/start. Single-session semantics and the privilege boundary; the two-session
-- lock behaviour is games-start-claim-lock.sh. Runs in one transaction that is rolled back.
-- Run: psql -v ON_ERROR_STOP=1 -f <this> against a fully migrated database.
begin;

insert into public.games (id, title, host_token, status) values
  ('GSC01', 't', 'h', 'waiting'), ('GSC02', 't', 'h', 'active'), ('GSC03', 't', 'h', 'finished');

do $$
declare
  t1 uuid := gen_random_uuid(); t2 uuid := gen_random_uuid(); t3 uuid := gen_random_uuid();
  r  text;
  fn text;
begin
  set local role service_role;

  -- a waiting game is claimed once; a second claim loses while the first is live
  if not public.claim_game_start('GSC01', t1) then raise exception 'FAIL first claim refused'; end if;
  if public.claim_game_start('GSC01', t2) then raise exception 'FAIL second claim granted while first is live'; end if;
  -- the loser releasing (its own token) must not free the owner's claim
  perform public.release_game_start('GSC01', t2);
  if public.claim_game_start('GSC01', t3) then raise exception 'FAIL a non-owner release freed the claim'; end if;
  -- the owner releasing frees it
  perform public.release_game_start('GSC01', t1);
  if not public.claim_game_start('GSC01', t2) then raise exception 'FAIL claim refused after release'; end if;

  -- the locked games row decides: not waiting (or no such game) is never claimable
  if public.claim_game_start('GSC02', t1) then raise exception 'FAIL claimed an active game'; end if;
  if public.claim_game_start('GSC03', t1) then raise exception 'FAIL claimed a finished game'; end if;
  if public.claim_game_start('NOPE0', t1) then raise exception 'FAIL claimed a missing game'; end if;
  reset role;
  if exists (select 1 from public.game_start_claims where game_id in ('GSC02', 'GSC03', 'NOPE0')) then
    raise exception 'FAIL a refused claim left a row';
  end if;

  -- an abandoned claim (older than the TTL) is taken over; a fresh one is not
  update public.game_start_claims set claimed_at = clock_timestamp() - interval '119 seconds' where game_id = 'GSC01';
  set local role service_role;
  if public.claim_game_start('GSC01', t3) then raise exception 'FAIL took over a 119 s old claim'; end if;
  reset role;
  update public.game_start_claims set claimed_at = clock_timestamp() - interval '121 seconds' where game_id = 'GSC01';
  set local role service_role;
  if not public.claim_game_start('GSC01', t3) then raise exception 'FAIL did not take over an abandoned claim'; end if;
  -- the previous owner's late release no longer clears the new owner's claim
  perform public.release_game_start('GSC01', t2);
  reset role;
  if (select claim_token from public.game_start_claims where game_id = 'GSC01') is distinct from t3 then
    raise exception 'FAIL the replacement claim is missing or not the new owner''s (a stale release cleared it or takeover kept the old token)';
  end if;

  -- privileges: anon/authenticated can neither run the functions nor touch the table
  foreach r in array array['anon', 'authenticated'] loop
    foreach fn in array array['public.claim_game_start(text, uuid)', 'public.release_game_start(text, uuid)'] loop
      if has_function_privilege(r, fn, 'EXECUTE') then raise exception 'FAIL % can execute %', r, fn; end if;
    end loop;
    if has_table_privilege(r, 'public.game_start_claims', 'SELECT')
       or has_table_privilege(r, 'public.game_start_claims', 'INSERT')
       or has_table_privilege(r, 'public.game_start_claims', 'UPDATE')
       or has_table_privilege(r, 'public.game_start_claims', 'DELETE') then
      raise exception 'FAIL % holds a privilege on game_start_claims', r;
    end if;
  end loop;
  if not has_function_privilege('service_role', 'public.claim_game_start(text, uuid)', 'EXECUTE') then
    raise exception 'FAIL service_role cannot execute claim_game_start';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.game_start_claims'::regclass) then
    raise exception 'FAIL RLS is off on game_start_claims';
  end if;
  -- SECURITY DEFINER with a pinned search_path
  if exists (
    select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
       and p.proname in ('claim_game_start', 'release_game_start')
       and (not p.prosecdef or p.proconfig is null or not p.proconfig::text like '%search_path=public, pg_temp%')
  ) then raise exception 'FAIL a claim function is not SECURITY DEFINER with a pinned search_path'; end if;

  -- the claim lives in its own table: games gains no column (and no games privilege is touched)
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'games'
              and column_name like 'start_claim%') then
    raise exception 'FAIL games gained a start-claim column';
  end if;
  raise notice 'games-start-claim: ok';
end $$;

rollback;
