-- A seat is never inserted into a game its host ended: repeatable test for the players_00_require_unfinished_game
-- BEFORE INSERT trigger (supabase/migrations/20261204070000_players_require_unfinished_game.sql).
--
--   psql "$DB" -v ON_ERROR_STOP=1 -f supabase/tests/players-require-unfinished-game.sql
-- One transaction, rolled back at the end. Any failed assertion raises and exits non-zero.

begin;

insert into public.games (id, title, host_token, game_type, status, result_reason, max_players) values
  ('RUGEN', 'ru host ended',  'h', 'uno', 'active',   null,          4),
  ('RUOTH', 'ru other finish', 'h', 'uno', 'finished', 'admin_ended', 4),
  ('RUACT', 'ru active',       'h', 'uno', 'active',   null,          4);
insert into public.players (game_id, name) values ('RUGEN', 'Late');
update public.games set status = 'finished', result_reason = 'host_ended' where id = 'RUGEN';

-- Run an insert, return 'ok' or its error message (each call is its own savepoint).
create function pg_temp.try_join(p_game text, p_name text) returns text language plpgsql as $$
begin
  insert into public.players (game_id, name) values (p_game, p_name);
  return 'ok';
exception when others then
  return sqlerrm;
end $$;

do $$
begin
  if pg_temp.try_join('RUGEN', 'Joiner') not like 'game_finished:%' then
    raise exception 'FAIL: a seat was inserted into a host-ended game';
  end if;
  -- the guard fires before the join rules: a duplicate name into that room answers the finish, not "name taken"
  if pg_temp.try_join('RUGEN', 'Late') not like 'game_finished:%' then
    raise exception 'FAIL: a duplicate name into a host-ended game did not answer game_finished';
  end if;
  if pg_temp.try_join('RUOTH', 'Viewer') <> 'ok' then
    raise exception 'FAIL: a game finished another way must still take a late joiner';
  end if;
  if pg_temp.try_join('RUACT', 'Joiner') <> 'ok' then
    raise exception 'FAIL: an active game must still take a seat';
  end if;
  if has_function_privilege('anon', 'public.players_require_unfinished_game()', 'execute')
    or has_function_privilege('authenticated', 'public.players_require_unfinished_game()', 'execute') then
    raise exception 'FAIL: the trigger function must not be callable by clients';
  end if;
end $$;

rollback;
