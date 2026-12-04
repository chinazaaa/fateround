-- Host leave handoff, decided in ONE transaction under a lock on the game row.
--
-- After a host's seat is deleted the app used to run several separate statements (read the seat, read the game,
-- pick a successor, nominate, or end the game, clear the host linkage), each of which could be overtaken by a start,
-- a replay, a claim, a manual nomination or another leave between two of them. Every one of the resulting races
-- (a nominee who left in between and violates the pending_host_player_id foreign key, a nominee that appeared
-- after the "no nominee" read, a stale session finished or cleaned, a linkage cleared over a new host) was a
-- consequence of that split, not of any single statement.
--
-- settle_host_leave() takes `FOR UPDATE` on the games row and decides everything against the CURRENT row and the
-- CURRENT roster, so none of those interleavings can exist. It is idempotent: a repeat call settles to the same
-- answer (a nominee already set is "settled"; a game already finished is "finished").
--
-- A second function, end_game_if_host_alone(), makes the "nobody else is eligible" decision for a host who is still
-- seated, under the same lock, so the roster read and the finish can never be split by a join (see its comment).
--
-- Outcomes of settle_host_leave (jsonb `status`):
--   game_missing   the game row is gone (nothing to do)
--   seat_retained  the leaver's players row still exists (a finisher's seat is kept): NO handoff. The caller decides
--                  what a retained seat means (it clears the linkage only after a successful retained leave).
--   finished       the game is finished: `finished_now` says whether THIS call finished it (no eligible successor),
--                  `finished_at` is the value on the row. The caller runs the session-bound cleanup and, for
--                  `finished_now`, the post-finish bookkeeping.
--   nominated      the oldest eligible player (non-bot, non-spectator, same game; joined_at, id) was nominated
--   settled        a valid nominee or another existing host is already in place (or the status is not live)
-- `session_changed` is true when the game's session identity (session_started_at / sessions_played) differs from the
-- one the leave inspected: the decision is still made against the current row, never against the stale inspection.
-- `replayed` is true only for ANOTHER Play Again generation (sessions_played differs); a Start in the same generation is
-- the same session as far as the leave's linkage and finish go.
-- The leaver's host_user_id linkage is released by EVERY branch under ONE predicate (`v_ours`): it still equals the
-- captured value, the generation is the inspected one, and the game still references the outgoing host, meaning
-- host_player_id is null (the seat delete nulls it, ON DELETE SET NULL), is the outgoing player, or names a seat that
-- no longer exists (unreachable while that foreign key holds; handled so a dangling reference could never pin the
-- linkage). A linkage that belongs to someone else (another user, another generation) is never touched.
--
-- Bookkeeping: a finish this function commits writes the durable `finish_bookkeeping` marker in the same UPDATE only
-- when `p_track_bookkeeping` is true (Word Rush, whose Play Again already refuses to reset while the marker is owed);
-- every other game's side effects run inline in the caller, exactly as for any other finish. Writing the marker for
-- games whose Play Again does not honour it would let the cron sweep run a finish's bookkeeping against a replayed game.
--
-- LOCK ORDER (one rule for everything in this migration): the GAMES row first, then PLAYERS rows. Every function below that locks a
-- seat (settle_host_leave, end_game_if_host_alone, lock_host_successor, remove_player_if_game_open, delete_seat_if_game_open) and
-- the BEFORE DELETE trigger on players takes the games row before it touches any seat, and each statement locks at most ONE seat
-- besides the one being deleted: the nominee being checked, or the elected successor, chosen by the total order (joined_at, id).
-- The locked row decides: the nominee / successor is read WITH the lock, and a locking read re-evaluates its filter on the row it
-- waited for, so a seat that stopped being eligible while the lock was awaited is simply not returned.
--   * A spectator / bot UPDATE of a seat takes NO games lock (and must not: PostgreSQL locks the row before a BEFORE ROW trigger
--     runs, so such a trigger would hold the seat and then wait for the games row, the inversion of everything here). It only
--     takes the seat lock, so it either waits for the transaction that holds the seat (and is then seen by whoever locks next) or
--     commits first and is seen by the locking read. It can never be part of a wait cycle: it holds one lock and waits on none.
--   * A BARE `DELETE` of a seat locks the seat first and then needs the games row (the trigger, ON DELETE SET NULL): against a
--     transaction that holds the games row and wants that seat it is the one inversion left, and PostgreSQL aborts one of the two
--     (a transient, retryable error, never a wrong outcome). The per-game engines in this change delete through
--     delete_seat_if_game_open (games row first) so they are not exposed; engines outside it (Rummy, Whot, UNO, ...) still are.
--   * A PROMOTION (spectator := false) is the same shape: the row lock is taken before the BEFORE UPDATE guard below can take the games
--     row, so a promotion of a seat that a removal holds the games row to delete waits both ways and is aborted by PostgreSQL. Taking the
--     games row first would need every promotion call site (ready, promote, start, viewers, session-clear, per-game engines) to go
--     through one function, which is outside this change; the exposure is a spectator seat being deleted at the very moment it is
--     promoted, and the outcome is a retryable error.

-- What this migration changes, for deployers:
--   * new functions: settle_host_leave, end_game_if_host_alone, lock_host_successor, remove_player_if_game_open, delete_seat_if_game_open,
--     and the trigger functions players_hand_over_pending_host_before_delete / players_require_unfinished_game;
--   * a new column word_rush_sessions.leavers (empty until the Word Rush leave lands; the election functions already exclude it);
--   * new TRIGGERS on players: players_hand_over_pending_host_before_delete (BEFORE DELETE) and
--     players_require_unfinished_game (BEFORE INSERT). They run for every deleter / inserter of seats.


create or replace function public.settle_host_leave(
  p_game_id text,
  p_outgoing_player_id uuid,
  p_outgoing_host_user_id uuid,
  p_session_started_at timestamptz,
  p_sessions_played integer,
  p_track_bookkeeping boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_game public.games%rowtype;
  v_changed boolean;
  v_ours boolean;
  v_replayed boolean;
  v_successor uuid;
  v_now timestamptz;
begin
  -- The user id and the session identity may legitimately be NULL (anonymous host, unstarted game); the rest may not.
  if p_game_id is null or p_outgoing_player_id is null or p_track_bookkeeping is null then
    raise exception 'settle_host_leave: game id, outgoing player id and track flag are required';
  end if;
  v_id := upper(p_game_id);

  select * into v_game from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'game_missing');
  end if;

  v_changed := v_game.sessions_played is distinct from p_sessions_played
    or v_game.session_started_at is distinct from p_session_started_at;

  -- The leave only counts once the seat is really gone.
  if exists (select 1 from public.players where id = p_outgoing_player_id) then
    return jsonb_build_object('status', 'seat_retained', 'game_status', v_game.status, 'session_changed', v_changed);
  end if;

  -- Whether the game's host linkage is still the outgoing host's (see the header). Decided once, under the lock.
  -- Only a REPLAY (another Play Again generation) is another session as far as the linkage goes: a Start in the same
  -- generation is the same session, so the departed host's linkage is still this leave's to release.
  v_replayed := v_game.sessions_played is distinct from p_sessions_played;
  v_ours := p_outgoing_host_user_id is not null
    and not v_replayed
    and v_game.host_user_id = p_outgoing_host_user_id
    and (v_game.host_player_id is null
         or v_game.host_player_id = p_outgoing_player_id
         or not exists (select 1 from public.players where id = v_game.host_player_id));

  if v_game.status = 'finished' then
    if v_ours then
      update public.games set host_user_id = null where id = v_id;
    end if;
    return jsonb_build_object(
      'status', 'finished', 'finished_now', false,
      'finished_at', v_game.finished_at, 'result_reason', v_game.result_reason, 'session_changed', v_changed,
      -- A finish of another Play Again generation is not this leave's to clean up; a Start in the SAME generation (only
      -- session_started_at differs) is the same session, so its finish is.
      'replayed', v_replayed
    );
  end if;

  if v_game.status not in ('waiting', 'active') then
    return jsonb_build_object('status', 'settled', 'session_changed', v_changed);
  end if;

  -- A valid nominee, or another existing player already hosting: nothing to hand over. Still stop routing the
  -- outgoing host back (the clear is conditional, so a claimant's linkage is never touched).
  -- (A nominee counts only while it is still ELIGIBLE: same game, not a bot, not a spectator. One who stopped being
  -- eligible falls through to the election below, which replaces the nomination.)
  if (v_game.pending_host_player_id is not null
        and exists (
          select 1 from public.players
          where id = v_game.pending_host_player_id and game_id = v_id and is_bot = false and spectator = false
          -- (a Word Rush player who has already LEFT, seat awaiting its delete, is no successor)
          and not exists (select 1 from public.word_rush_sessions s where s.game_id = v_id and players.id = any (s.leavers))
          -- Locked, like the election below: a concurrent spectator / bot update of the nominee waits until this
          -- transaction commits, so a nominee judged eligible here is still eligible when the settlement lands.
          -- Lock order: games row, then the nominee. remove_player_if_game_open and delete_seat_if_game_open (the seat delete of the
          -- nine per-game engines listed on it) follow it. A bare DELETE of a seat locks the player first and then
          -- needs this games row (the BEFORE DELETE trigger, ON DELETE SET NULL): such a delete of the nominee, racing this
          -- settlement, is the one inversion left, and PostgreSQL aborts one of the two (the settle call is retried by the app;
          -- a leave reports an error and is repeatable). The engines outside this change that still delete bare (Rummy, Whot, UNO, ...)
          -- are the remaining exposure, and a deadlock there is a transient, retryable error, never a wrong outcome.
          for no key update
        ))
     or (v_game.host_player_id is not null
         and v_game.host_player_id <> p_outgoing_player_id
         and exists (select 1 from public.players where id = v_game.host_player_id)) then
    if v_ours then
      update public.games set host_user_id = null where id = v_id;
    end if;
    return jsonb_build_object('status', 'settled', 'session_changed', v_changed);
  end if;

  -- Hostless (or a nominee that no longer exists): hand over to the oldest eligible player, chosen in this
  -- transaction. FOR NO KEY UPDATE on the chosen row makes a concurrent DELETE of that player AND a concurrent
  -- ordinary UPDATE of it (a spectator or bot flag, a rename) wait until this transaction commits, so the nominee
  -- cannot leave or stop being eligible between the choice and the write; the eligibility columns are therefore
  -- still true when the nomination is written and need no re-check. (FOR KEY SHARE would only have blocked the
  -- delete.) A join takes KEY SHARE on this games row through its foreign key, which conflicts with the FOR UPDATE
  -- above: a join either committed before this read, and is a candidate, or waits until this transaction ends.
  select id into v_successor
    from public.players
    where game_id = v_id and is_bot = false and spectator = false and id <> p_outgoing_player_id
      and not exists (select 1 from public.word_rush_sessions s where s.game_id = v_id and players.id = any (s.leavers))
    order by joined_at, id
    limit 1
    for no key update;

  if v_successor is not null then
    update public.games
      set pending_host_player_id = v_successor,
          pending_host_nominated_at = clock_timestamp(),
          host_user_id = case when v_ours then null else host_user_id end
      where id = v_id;
    return jsonb_build_object('status', 'nominated', 'nominee', v_successor, 'session_changed', v_changed);
  end if;

  -- A replay (Play Again) is another session: an older leave never finishes it (the stale-lobby cron / idle reaper end a
  -- hostless one). A game that merely STARTED (same sessions_played) is still the session the leave inspected.
  if v_game.sessions_played is distinct from p_sessions_played then
    return jsonb_build_object('status', 'settled', 'session_changed', true);
  end if;

  -- Nobody left to hand it to: end the game, with its reason in the same statement.
  v_now := clock_timestamp();
  update public.games
    set status = 'finished',
        finished_at = v_now,
        result_reason = 'host_ended',
        host_user_id = case when v_ours then null else host_user_id end,
        pending_host_player_id = null,
        finish_bookkeeping = case
          when p_track_bookkeeping then jsonb_build_object('finished_at', v_now, 'attempts', 0)
          else finish_bookkeeping
        end
    where id = v_id;
  return jsonb_build_object(
    'status', 'finished', 'finished_now', true,
    'finished_at', v_now, 'result_reason', 'host_ended', 'session_changed', v_changed
  );
end;
$$;

-- SECURITY DEFINER functions in `public` are callable by PUBLIC by default (inherited by anon and
-- authenticated). This nominates hosts and ends games, so only the service role may call it.
revoke execute on function public.settle_host_leave(text, uuid, uuid, timestamptz, integer, boolean) from public, anon, authenticated;
grant execute on function public.settle_host_leave(text, uuid, uuid, timestamptz, integer, boolean) to service_role;

-- A host who leaves while NOBODY else is eligible ends the game BEFORE their seat is removed (the finished game keeps
-- the seat, so results stay intact). The roster read and the finish are one statement sequence under FOR UPDATE on the
-- games row: a join inserting a player takes KEY SHARE on that row through its foreign key, so it either committed
-- before this read (then there IS an eligible player and the game is not ended) or waits until this transaction
-- ends. 'finished' is also returned for a game this leave already ended (a repeat after a lost response);
-- `finished_now` tells them apart. Anything else is 'continue': the caller removes the seat and settles the handoff
-- with settle_host_leave against the then-current row.
create or replace function public.end_game_if_host_alone(
  p_game_id text,
  p_outgoing_player_id uuid,
  p_session_started_at timestamptz,
  p_sessions_played integer,
  p_track_bookkeeping boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_game public.games%rowtype;
  v_now timestamptz;
begin
  if p_game_id is null or p_outgoing_player_id is null or p_track_bookkeeping is null then
    raise exception 'end_game_if_host_alone: game id, outgoing player id and track flag are required';
  end if;
  v_id := upper(p_game_id);

  select * into v_game from public.games where id = v_id for update;
  if not found then
    return jsonb_build_object('status', 'game_missing');
  end if;

  if v_game.status = 'finished' then
    if v_game.result_reason = 'host_ended' then
      -- `generation_matches`: the finish is one of the generation the caller inspected (a later generation's finish is not the
      -- caller's to clean up or to resume; one of the same generation is, even after a Start moved session_started_at).
      return jsonb_build_object('status', 'finished', 'finished_now', false, 'finished_at', v_game.finished_at,
        'generation_matches', v_game.sessions_played is not distinct from p_sessions_played);
    end if;
    -- Finished for another reason: the caller must not remove the host's seat from a finished result.
    -- (the finish it read is returned too, so the caller can bind its finished-game handling to exactly that finish)
    return jsonb_build_object('status', 'continue', 'game_status', v_game.status, 'finished_at', v_game.finished_at,
      'generation_matches', v_game.sessions_played is not distinct from p_sessions_played);
  end if;

  if v_game.status not in ('waiting', 'active')
     or v_game.sessions_played is distinct from p_sessions_played
     or v_game.session_started_at is distinct from p_session_started_at
     or v_game.host_player_id is distinct from p_outgoing_player_id
     -- (No clause for a pending nominee: a nominee only keeps the game alive while it is ELIGIBLE, and an eligible
     -- nominee is itself an eligible player, covered by the roster check below. A nominee who became a spectator / bot
     -- therefore no longer blocks the end, so the host leaving alone still ends the game BEFORE their seat and results
     -- are deleted, instead of the settlement finishing it afterwards without them.)
     or exists (
       select 1 from public.players
       where game_id = v_id and is_bot = false and spectator = false and id <> p_outgoing_player_id
         and not exists (select 1 from public.word_rush_sessions s where s.game_id = v_id and players.id = any (s.leavers))
     ) then
    return jsonb_build_object('status', 'continue', 'game_status', v_game.status);
  end if;

  v_now := clock_timestamp();
  update public.games
    set status = 'finished',
        finished_at = v_now,
        result_reason = 'host_ended',
        pending_host_player_id = null,
        finish_bookkeeping = case
          when p_track_bookkeeping then jsonb_build_object('finished_at', v_now, 'attempts', 0)
          else finish_bookkeeping
        end
    where id = v_id;
  return jsonb_build_object('status', 'finished', 'finished_now', true, 'finished_at', v_now);
end;
$$;

revoke execute on function public.end_game_if_host_alone(text, uuid, timestamptz, integer, boolean) from public, anon, authenticated;
grant execute on function public.end_game_if_host_alone(text, uuid, timestamptz, integer, boolean) to service_role;

-- Players who have LEFT a Word Rush game are recorded on its session (written by a later migration); until then the column is
-- empty. settle_host_leave / end_game_if_host_alone / lock_host_successor already exclude a recorded leaver from every election.
alter table public.word_rush_sessions add column if not exists leavers uuid[] not null default '{}';


-- The oldest ELIGIBLE successor of a leaving host (same game, not a bot, not a spectator, not already recorded as having left),
-- LOCKED (FOR NO KEY UPDATE) until the calling transaction ends, or NULL when there is none. A host-alone decision is only
-- sound if it cannot be undone before it is acted on: a successor who sits out (`/api/players/spectate` updates the player row
-- without the games lock) waits for this transaction, or has already committed and is not returned. Callers decide "alone"
-- with it (`is null`) and, when a successor is locked, hand over in the SAME transaction as the host's seat deletion.
create or replace function public.lock_host_successor(p_game_id text, p_excluded uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  select id into v_id
    from public.players
    where game_id = upper(p_game_id) and is_bot = false and spectator = false and id <> p_excluded
      and not exists (select 1 from public.word_rush_sessions s where s.game_id = upper(p_game_id) and players.id = any (s.leavers))
    order by joined_at, id
    limit 1
    for no key update;
  return v_id;
end;
$$;

revoke execute on function public.lock_host_successor(text, uuid) from public, anon, authenticated;
grant execute on function public.lock_host_successor(text, uuid) to service_role;

-- The seat of the game's HOST or of its pending host NOMINEE is removed: whoever deletes it (leave, kick, per-engine helpers,
-- cascades), the decision is made here, in the same statement as the removal, UNDER THE GAMES ROW LOCK (FOR NO KEY UPDATE, the
-- level every removal uses; lock order: games row, then players). Two removals that race each other (the host's seat and the
-- nominee's) therefore serialise on that lock and the second one decides against what the first COMMITTED:
--   * the NOMINEE leaves while the host is still seated: the nomination is simply cleared (nominating the host would open a
--     transfer to the player who already is host). If the host is gone (or their own removal is the one that just committed),
--     the nomination moves to the next eligible player;
--   * the HOST leaves with no nominee in place, or with one that is no longer ELIGIBLE (a spectator, a bot, a recorded leaver): the
--     oldest eligible player is nominated (nobody eligible: nothing changes, and the settlement or the idle reaper ends the room;
--     a dead nomination is cleared). With an eligible nominee in place the nomination simply stays.
-- Without the lock, a nominee removal could judge the host seated, the host's removal commit, and the nomination be cancelled
-- anyway: a live game with no host and no nominee. The cheap unlocked screen only decides whether this seat matters at all; every
-- decision below is taken after the lock, against the current row.
create or replace function public.players_hand_over_pending_host_before_delete()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_game public.games%rowtype;
  v_successor uuid;
  v_nominee_ok boolean;
begin
  if not exists (
       select 1 from public.games
       where id = old.game_id and status in ('waiting', 'active')
         and (pending_host_player_id = old.id or host_player_id = old.id)) then
    return old;
  end if;

  select * into v_game from public.games where id = old.game_id for no key update;
  if not found or v_game.status not in ('waiting', 'active') then
    return old;
  end if;

  if v_game.pending_host_player_id = old.id then
    -- A CURRENT host who is still seated needs no successor: the cancelled nomination is simply cleared. A replacement is chosen only
    -- when the room is hostless (the host seat is gone, or is being removed by a transaction that has committed by now).
    if v_game.host_player_id is distinct from old.id
       and exists (select 1 from public.players h where h.id = v_game.host_player_id and h.game_id = v_game.id) then
      update public.games
        set pending_host_player_id = null, pending_host_nominated_at = null
        where id = v_game.id and pending_host_player_id = old.id;
      return old;
    end if;
    v_successor := public.lock_host_successor(v_game.id, old.id);
    update public.games
      set pending_host_player_id = v_successor,
          pending_host_nominated_at = case when v_successor is null then pending_host_nominated_at else clock_timestamp() end
      where id = v_game.id and pending_host_player_id = old.id;
  elsif v_game.host_player_id = old.id then
    -- A nominee counts only while it is still ELIGIBLE (seated here, not a bot, not a spectator, not a recorded Word Rush leaver): a
    -- nominee who has since spectated (that route does not touch the nomination) must not block the succession, or the room would keep
    -- a nomination nobody can claim and have no host. The nominee is LOCKED by the check itself (games row first, then this one row),
    -- like settle_host_leave does: a spectate / bot update of it that is in flight WAITS for this transaction, or has committed and
    -- is seen (the locking read re-evaluates the row it waited for), so "eligible" is still true when the deletion commits.
    v_nominee_ok := false;
    if v_game.pending_host_player_id is not null then
      perform 1 from public.players n
        where n.id = v_game.pending_host_player_id and n.game_id = v_game.id and n.is_bot = false and n.spectator = false
          and not exists (select 1 from public.word_rush_sessions s where s.game_id = v_game.id and n.id = any (s.leavers))
        for no key update;
      v_nominee_ok := found;
    end if;
    if v_nominee_ok then
      return old; -- an eligible, locked nominee: the nomination stays
    end if;
    v_successor := public.lock_host_successor(v_game.id, old.id);
    if v_successor is not null then
      update public.games
        set pending_host_player_id = v_successor, pending_host_nominated_at = clock_timestamp()
        where id = v_game.id and pending_host_player_id is not distinct from v_game.pending_host_player_id;
    elsif v_game.pending_host_player_id is not null then
      -- Nobody eligible is left: the dead nomination goes (the settlement or the idle reaper ends the room).
      update public.games
        set pending_host_player_id = null, pending_host_nominated_at = null
        where id = v_game.id and pending_host_player_id = v_game.pending_host_player_id;
    end if;
  end if;
  return old;
end;
$$;

revoke execute on function public.players_hand_over_pending_host_before_delete() from public, anon, authenticated;

drop trigger if exists players_hand_over_pending_host_before_delete on public.players;
create trigger players_hand_over_pending_host_before_delete
  before delete on public.players
  for each row execute function public.players_hand_over_pending_host_before_delete();

-- A joiners-mode participant and its seat go TOGETHER, in one transaction under the games row lock (a failed seat delete rolls the

-- A seat is never inserted into a game that a HOST LEAVE has finished (result_reason 'host_ended'), decided under the games
-- row lock: the join handler reads the status and inserts in separate calls, so a host-alone finish (settle_host_leave /
-- end_game_if_host_alone / remove_player_if_game_open, all FOR UPDATE or FOR NO KEY UPDATE) could commit between them and
-- leave an eligible player seated in a game that was just ended for lack of one (its post-finish cleanup has already run
-- for the roster it saw). Games that finished any other way keep accepting late joiners exactly as before (they land on
-- the results screen), so this narrows nothing that worked. The lock is FOR NO KEY UPDATE: the level the lobby's own AFTER
-- INSERT trigger (touch_game_activity) already takes on this row, so it adds no new contention, conflicts with every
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

drop trigger if exists players_require_unfinished_game on public.players;
create trigger players_require_unfinished_game
  before insert on public.players
  for each row execute function public.players_require_unfinished_game();

-- A spectator is never promoted to a PLAYER in a game its host just ended. The finish (end_game_if_host_alone / settle_host_leave)
-- reads the roster under the games row lock and ends the game because nobody eligible is left; a promotion (spectator := false)
-- that committed after that read and before the finish would seat an eligible player in a `host_ended` game. The BEFORE UPDATE
-- guard takes the same lock as the insert guard above (FOR NO KEY UPDATE, conflicting with every finish) and re-checks the
-- status under it: a promotion that commits first is seen by the finish (the roster read follows the lock), one that waits is refused.
-- (Row lock first, then this games lock: the one inversion a promotion can be part of is described under LOCK ORDER at the top.)
create or replace function public.players_require_unfinished_game_on_promote()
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

revoke execute on function public.players_require_unfinished_game_on_promote() from public, anon, authenticated;

drop trigger if exists players_require_unfinished_game_on_promote on public.players;
create trigger players_require_unfinished_game_on_promote
  before update of spectator on public.players
  for each row
  when (new.spectator = false and old.spectator is distinct from false)
  execute function public.players_require_unfinished_game_on_promote();

-- Play Again in a room its host ENDED (status finished, result_reason host_ended) must seat the host again, which is a promotion
-- the guard above refuses while the room is still finished. Doing the reopen and the seat reset as separate statements would
-- leave a failure between them as "finished, everybody a spectator". So both happen in ONE transaction here: the games row is
-- locked FOR UPDATE first and the LOCKED row decides (the caller's earlier read only supplies the generation it saw), the room is
-- reopened (status waiting, markers cleared, a new generation), and only then the seats are reset (players locked by id, after
-- the games row), so the promotion the guard sees is one in a room that is no longer finished. Outcomes (jsonb `status`):
--   game_missing     no such game
--   session_changed  another Play Again generation is installed (sessions_played differs): nothing changed
--   not_host_ended   the locked row is not a host-ended finished room: nothing changed (the caller's ordinary path applies)
--   reopened         the room is a waiting lobby of the next generation; every human seat spectates except p_keep_player_ids
-- A seat outside the room, or an eliminated one, is never promoted.
create or replace function public.reopen_host_ended_game_for_play_again(
  p_game_id text,
  p_expected_sessions_played integer,
  p_keep_player_ids uuid[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_game public.games%rowtype;
begin
  if p_game_id is null then
    raise exception 'reopen_host_ended_game_for_play_again: game id is required';
  end if;
  select * into v_game from public.games where id = upper(p_game_id) for update;
  if not found then
    return jsonb_build_object('status', 'game_missing');
  end if;
  if v_game.sessions_played is distinct from p_expected_sessions_played then
    return jsonb_build_object('status', 'session_changed', 'sessions_played', v_game.sessions_played);
  end if;
  if not (v_game.status = 'finished' and v_game.result_reason = 'host_ended') then
    return jsonb_build_object('status', 'not_host_ended', 'game_status', v_game.status);
  end if;

  update public.games
     set status = 'waiting',
         result_reason = null,
         finished_at = null,
         session_started_at = null,
         current_round_number = 0,
         sessions_played = coalesce(v_game.sessions_played, 1) + 1
   where id = v_game.id;

  -- Games row first (above), then the seats by id.
  perform 1 from public.players where game_id = v_game.id order by id for update;
  update public.players set spectator = true where game_id = v_game.id and is_bot = false and spectator is distinct from true;
  if coalesce(array_length(p_keep_player_ids, 1), 0) > 0 then
    update public.players set spectator = false
     where game_id = v_game.id and is_eliminated = false and id = any (p_keep_player_ids) and spectator is distinct from false;
  end if;
  return jsonb_build_object('status', 'reopened', 'sessions_played', coalesce(v_game.sessions_played, 1) + 1);
end;
$$;

revoke execute on function public.reopen_host_ended_game_for_play_again(text, integer, uuid[]) from public, anon, authenticated;
grant execute on function public.reopen_host_ended_game_for_play_again(text, integer, uuid[]) to service_role;

-- Remove a player's seat only while the game is still open (the generic removal; the per-game engines that keep their own seat deletes are unchanged).
-- The caller's own status read can be stale by the time it deletes (another request finishes the game in between), and
-- deleting a seat of a FINISHED game erases that player's row from the result (the score tables cascade off it). The game
-- row is locked FOR NO KEY UPDATE, which conflicts with the UPDATE that finishes a game AND serializes concurrent removals:
-- the delete's own foreign-key actions update this row (host_player_id / pending_host_player_id SET NULL), so two removals
-- that both held a shared lock first (the host and the pending nominee) would each wait for the other and deadlock. The
-- second removal waits here instead, and still sees a finish that committed first. A host leave that may FINISH the game
-- takes FOR UPDATE instead (see below).
create or replace function public.remove_player_if_game_open(
  p_game_id text,
  p_player_id uuid,
  -- Joiners mode: the participant row that goes with the seat. Deleted in the same transaction, under the same lock,
  -- so a finish either keeps BOTH rows or loses to the delete of both (never one without the other).
  p_participant_name text default null,
  -- The leaver is the game's host. If nobody else is eligible, the game is FINISHED here (host_ended, bound to the session
  -- the caller inspected) and the seat is KEPT: the decision to finish and the decision to delete the host seat are one
  -- locked check, so a successor leaving in between can never leave a finished game without its host's results.
  p_host_leave boolean default false,
  p_sessions_played integer default null,
  p_track_bookkeeping boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_game public.games%rowtype;
  v_participant_id uuid;
  v_name_ids uuid[];
  v_deleted integer;
  v_now timestamptz;
  v_settled jsonb;
begin
  if p_game_id is null or p_player_id is null or p_host_leave is null then
    raise exception 'remove_player_if_game_open: game id, player id and host-leave flag are required';
  end if;
  -- A host leave that may FINISH the game needs the strongest row lock: a join only takes KEY SHARE on the games row (its
  -- foreign key), which FOR NO KEY UPDATE does not conflict with, so a join could commit between the successor check
  -- below and the finish and leave an eligible player seated in a finished game. FOR UPDATE conflicts with it (and is
  -- taken first and alone, so removals still serialise exactly as before). A removal that also deletes a PARTICIPANT by
  -- name needs it for the same reason: a same-name participant insert could otherwise commit between the ambiguity count
  -- and the delete. Every other removal keeps FOR NO KEY UPDATE.
  if p_host_leave or p_participant_name is not null then
    select * into v_game from public.games where id = upper(p_game_id) for update;
  else
    select * into v_game from public.games where id = upper(p_game_id) for no key update;
  end if;
  if not found then
    return jsonb_build_object('status', 'game_missing');
  end if;
  if v_game.status = 'finished' then
    return jsonb_build_object('status', 'game_finished');
  end if;
  -- A host leave captured in ANOTHER generation (a Play Again installed a new one since) is stale: it changes nothing of the new
  -- generation (no seat deleted, no finish, no handoff to settle), and the caller retries against the current one.
  if p_host_leave and v_game.sessions_played is distinct from p_sessions_played then
    return jsonb_build_object('status', 'session_changed');
  end if;
  -- The locked row decides who the host IS: a plain (non-host-leave) removal of the CURRENT host seat (a handoff committed after
  -- the caller read the game) would delete it with no successor written, so it is refused and the caller retries as a host leave.
  if not p_host_leave and v_game.host_player_id = p_player_id and v_game.status in ('waiting', 'active') then
    return jsonb_build_object('status', 'session_changed');
  end if;
  if p_host_leave and v_game.status in ('waiting', 'active') and v_game.host_player_id = p_player_id
     and v_game.sessions_played is not distinct from p_sessions_played
     and public.lock_host_successor(v_game.id, p_player_id) is null then
    -- clock_timestamp(): the finish happens NOW, not when this transaction started (it may have waited for the lock).
    v_now := clock_timestamp();
    update public.games
      set status = 'finished',
          finished_at = v_now,
          result_reason = 'host_ended',
          pending_host_player_id = null,
          finish_bookkeeping = case
            when p_track_bookkeeping then jsonb_build_object('finished_at', v_now, 'attempts', 0)
            else finish_bookkeeping
          end
      where id = v_game.id;
    return jsonb_build_object('status', 'host_ended', 'finished_at', v_now);
  end if;
  -- The seat first; the participant row goes only when THIS call removed the seat (a call for an absent seat removes
  -- nothing, so it can never take a participant row of someone else who now holds the same name). The seat's own
  -- participant_id is read before the delete; the name is only the fallback for a seat that has none. One transaction.
  if p_participant_name is not null then
    select participant_id into v_participant_id from public.players
      where id = p_player_id and game_id = upper(p_game_id)
      -- locked: a concurrent claim that relinks the seat to another participant (it does not take the games lock) waits, so the
      -- participant read here is the one the seat still has when it is deleted below (lock order: games, then this seat)
      for update;
    -- A seat with no linked participant is matched by NAME only when that is unambiguous: two participants with the same
    -- name must never both go with one seat (and neither can be proven to be this seat's). Refuse BEFORE anything is
    -- deleted, so the seat delete is not committed either.
    -- The same-name rows are LOCKED by the statement that counts them and are the ones deleted below: a rename of another
    -- participant to this name (a participants update does not touch the games row) waits, so it can neither slip between the
    -- count and the delete nor be deleted with this seat.
    if v_participant_id is null and exists (select 1 from public.players where id = p_player_id and game_id = upper(p_game_id)) then
      select array_agg(id) into v_name_ids from (
        select id from public.participants pt where pt.game_id = upper(p_game_id) and pt.name = p_participant_name
          -- only rows NO seat references: another seat's linked participant is never this seat's by name
          and not exists (select 1 from public.players pl where pl.participant_id = pt.id)
        for update
      ) locked;
      if cardinality(coalesce(v_name_ids, '{}'::uuid[])) > 1 then
        return jsonb_build_object('status', 'participant_ambiguous');
      end if;
    end if;
  end if;
  delete from public.players where id = p_player_id and game_id = upper(p_game_id);
  get diagnostics v_deleted = row_count;
  if p_participant_name is not null and v_deleted > 0 then
    if v_participant_id is not null then
      delete from public.participants where id = v_participant_id and game_id = upper(p_game_id);
    else
      -- Re-checked at the delete: a claim linking one of these rows to another seat takes no games lock, so it can commit after the
      -- selection above (this statement's fresh snapshot sees it; one racing the delete fails its foreign-key check).
      delete from public.participants pt
        where pt.id = any (coalesce(v_name_ids, '{}'::uuid[]))
          and not exists (select 1 from public.players pl where pl.participant_id = pt.id);
    end if;
  end if;
  -- A leaving HOST whose successor was locked above hands over in THIS transaction (the locked successor cannot sit out before
  -- it commits), so the seat deletion and the nomination cannot be split by a successor who spectates in between. The caller's
  -- own settlement afterwards finds a nominee in place and only releases what is left.
  if p_host_leave and v_deleted > 0 and v_game.host_player_id = p_player_id
     and v_game.sessions_played is not distinct from p_sessions_played then
    v_settled := public.settle_host_leave(v_game.id, p_player_id, v_game.host_user_id, v_game.session_started_at,
                                          v_game.sessions_played, coalesce(p_track_bookkeeping, true));
    -- The handoff COMMITTED with the seat deletion: the answer says so, and the caller uses it instead of settling again.
    -- (Any other settlement answer is left to the caller's own settlement.)
    if v_settled ->> 'status' in ('nominated', 'settled') then
      return jsonb_build_object('status', 'deleted', 'handoff_settled', true, 'handoff', v_settled);
    end if;
  end if;
  return jsonb_build_object('status', 'deleted');
end;
$$;

revoke execute on function public.remove_player_if_game_open(text, uuid, text, boolean, integer, boolean) from public, anon, authenticated;
grant execute on function public.remove_player_if_game_open(text, uuid, text, boolean, integer, boolean) to service_role;


-- The seat delete of every per-game engine (Chess, Checkers, Draughts, Ayo, Yahtzee, Snake & Ladder, Ludo, Mahjong, Tic-Tac-Toe):
-- ONE statement sequence under the games row lock (FOR NO KEY UPDATE, lock order: games row, then the seat), so the engine's own
-- earlier read of the session or status cannot decide the delete. With p_require_open the seat of a FINISHED game is KEPT
-- ('game_finished'): a finish that committed between the engine's read and this delete (a normal finish, not the leaver's own
-- forfeit) owns the result, and deleting the seat would erase the leaver's row and the score rows that cascade off it. A forfeit
-- passes p_require_open = false: it has just finished the game itself and its leaver's seat goes with it (the delete trigger then
-- hands the host seat or the nomination over exactly as for a bare delete, under the same lock). Because the lock is taken
-- before the seat is touched, a delete of the host or of the nominee here cannot invert the lock order of settle_host_leave /
-- remove_player_if_game_open (games row first) the way a bare DELETE does.
create or replace function public.delete_seat_if_game_open(
  p_game_id text,
  p_player_id uuid,
  p_require_open boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_deleted integer;
begin
  if p_game_id is null or p_player_id is null or p_require_open is null then
    raise exception 'delete_seat_if_game_open: game id, player id and the require-open flag are required';
  end if;
  select status into v_status from public.games where id = upper(p_game_id) for no key update;
  if not found then
    return jsonb_build_object('status', 'game_missing');
  end if;
  if p_require_open and v_status = 'finished' then
    return jsonb_build_object('status', 'game_finished');
  end if;
  delete from public.players where id = p_player_id and game_id = upper(p_game_id);
  get diagnostics v_deleted = row_count;
  return jsonb_build_object('status', 'deleted', 'deleted', v_deleted);
end;
$$;

revoke execute on function public.delete_seat_if_game_open(text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.delete_seat_if_game_open(text, uuid, boolean) to service_role;
