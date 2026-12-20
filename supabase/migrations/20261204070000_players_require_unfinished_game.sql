-- A seat is never inserted into a game its HOST ENDED (result_reason 'host_ended'), decided under the games row lock: the join
-- handler reads the status and inserts in separate calls, so a host force-end could commit between them and leave a viewer
-- seated in a room that was just closed. Games that finished any other way keep accepting late joiners exactly as before (they
-- land on the results screen), so this narrows nothing that worked. The lock is FOR NO KEY UPDATE: the level the lobby's own
-- AFTER INSERT trigger (touch_game_activity) already takes on this row, so it adds no new contention, conflicts with every
-- finish, and cannot deadlock with a lock upgrade.
create or replace function public.players_require_unfinished_game()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_reason text;
begin
  select status, result_reason into v_status, v_reason from public.games where id = new.game_id for no key update;
  if found and v_status = 'finished' and v_reason = 'host_ended' then
    raise exception 'game_finished: cannot seat a player in a game its host ended' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke execute on function public.players_require_unfinished_game() from public, anon, authenticated;

-- Named to sort BEFORE `players_enforce_join_rules`: PostgreSQL fires same-event row triggers in name order, and a join into a room its
-- host ended must answer "game finished" (409) even when another viewer took the same name first, not the duplicate-name 400.
drop trigger if exists players_00_require_unfinished_game on public.players;
create trigger players_00_require_unfinished_game
  before insert on public.players
  for each row execute function public.players_require_unfinished_game();
