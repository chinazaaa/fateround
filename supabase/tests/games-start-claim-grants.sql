-- games.start_claimed_at / games.start_claimed_by are SERVER-ONLY (migration 20261203650000).
-- They are the fence that serialises POST /api/games/[code]/start, so a client that could clear or
-- forge them would defeat it. Asserts, for anon and authenticated, that the columns can be neither
-- read nor written (privilege check AND a real statement under the role), that every other games
-- column keeps its write privilege, and that service_role can still claim / heartbeat / release.
-- Runs in one transaction that is rolled back. Needs a fully migrated database and, as in the other
-- suites, service_role holding hosted-parity table grants. Run: psql -v ON_ERROR_STOP=1 -f <this>.
begin;

do $$
declare
  r        text;
  c        text;
  op       text;
  checks   int := 0;
  fails    int := 0;
  failed   boolean;
begin
  foreach r in array array['anon', 'authenticated'] loop
    foreach c in array array['start_claimed_at', 'start_claimed_by'] loop
      foreach op in array array['SELECT', 'INSERT', 'UPDATE'] loop
        checks := checks + 1;
        if has_column_privilege(r, 'public.games', c, op) then
          raise warning 'FAIL % holds % on games.%', r, op, c; fails := fails + 1;
        end if;
      end loop;
    end loop;
    -- the revoke must not have taken ordinary columns with it
    checks := checks + 2;
    if not has_column_privilege(r, 'public.games', 'status', 'UPDATE')
       or not has_column_privilege(r, 'public.games', 'status', 'INSERT') then
      raise warning 'FAIL % lost write privilege on games.status', r; fails := fails + 1;
    end if;
    checks := checks + 1;
    if has_table_privilege(r, 'public.games', 'UPDATE') or has_table_privilege(r, 'public.games', 'INSERT') then
      raise warning 'FAIL % still has table-wide INSERT/UPDATE on games', r; fails := fails + 1;
    end if;
  end loop;

  -- a real statement under each role is refused at the privilege layer (42501), not just by RLS
  insert into public.games (id, title, host_token) values ('claim-grants-probe', 'probe', 'probe-token');
  foreach r in array array['anon', 'authenticated'] loop
    foreach op in array array[
      'update public.games set start_claimed_by = gen_random_uuid() where id = ''claim-grants-probe''',
      'update public.games set start_claimed_at = null where id = ''claim-grants-probe''',
      'select start_claimed_by from public.games',
      'select start_claimed_at from public.games'
    ] loop
      checks := checks + 1;
      failed := false;
      execute format('set local role %I', r);
      begin
        execute op;
      exception when insufficient_privilege then
        failed := true;
      end;
      reset role;
      if not failed then
        raise warning 'FAIL % was not refused: %', r, op; fails := fails + 1;
      end if;
    end loop;
  end loop;

  -- service_role can claim, heartbeat and release
  checks := checks + 1;
  set local role service_role;
  update public.games set start_claimed_at = now(), start_claimed_by = gen_random_uuid() where id = 'claim-grants-probe';
  update public.games set start_claimed_at = now() where id = 'claim-grants-probe';
  update public.games set start_claimed_at = null, start_claimed_by = null where id = 'claim-grants-probe';
  perform start_claimed_at, start_claimed_by from public.games where id = 'claim-grants-probe';
  reset role;

  raise notice 'games start-claim grants: % checks, % failures', checks, fails;
  if fails > 0 then
    raise exception 'games start-claim grants FAILED with % failure(s)', fails;
  end if;
end $$;

rollback;
