-- uno_sessions / scrabble_sessions *_bump_version triggers (migrations 20261203600000, 20261204190000):
-- every update strictly increases updated_at, even when the writer supplies an old or equal stamp, and
-- even when the stored version is ahead of the wall clock. One transaction, rolled back.
-- Run: psql -v ON_ERROR_STOP=1 -f <this> against a fully migrated database.
begin;

insert into public.games (id, title, host_token, game_type, status) values
  ('SVT01', 't', 'h', 'uno', 'active'), ('SVT02', 't', 'h', 'scrabble', 'active');
insert into public.uno_sessions (game_id) values ('SVT01');
insert into public.scrabble_sessions (game_id) values ('SVT02');

do $$
declare
  t text;
  g text;
  v0 timestamptz;
  v1 timestamptz;
  v2 timestamptz;
begin
  foreach t in array array['uno_sessions', 'scrabble_sessions'] loop
    g := case t when 'uno_sessions' then 'SVT01' else 'SVT02' end;
    execute format('select updated_at from public.%I where game_id = $1', t) into v0 using g;
    -- a writer supplying the same (old) stamp still advances the token
    execute format('update public.%I set updated_at = $2 where game_id = $1 returning updated_at', t) into v1 using g, v0;
    execute format('update public.%I set updated_at = $2 where game_id = $1 returning updated_at', t) into v2 using g, v0;
    if not (v1 > v0 and v2 > v1) then raise exception 'FAIL % not strictly increasing: % % %', t, v0, v1, v2; end if;
    -- a stored version ahead of the wall clock: the next update lands exactly one microsecond past it
    execute format('alter table public.%I disable trigger %I', t, t || '_bump_version');
    execute format('update public.%I set updated_at = clock_timestamp() + interval ''1 hour'' where game_id = $1 returning updated_at', t) into v1 using g;
    execute format('alter table public.%I enable trigger %I', t, t || '_bump_version');
    execute format('update public.%I set updated_at = $2 where game_id = $1 returning updated_at', t) into v2 using g, v0;
    if v2 - v1 <> interval '1 microsecond' then raise exception 'FAIL % future version: % -> %', t, v1, v2; end if;
  end loop;
end $$;

rollback;
