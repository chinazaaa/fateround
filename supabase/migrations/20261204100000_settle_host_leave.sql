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
--   seat_retained  the leaver's players row still exists (a finisher's seat is kept): NO handoff (the answer carries the finish it saw). The caller decides
--                  what a retained seat means (it clears the linkage only after a successful retained leave).
--   finished       the game is ALREADY finished (this call never finishes a game: `finished_now` is always false here, the finish with
--                  a retained seat is end_game_if_host_alone's), `finished_at` is the value on the row. The caller runs the session-bound cleanup and, for
--                  `finished_now`, the post-finish bookkeeping.
--   nominated      the oldest eligible player (non-bot, non-spectator, not eliminated, same game; joined_at, id) was nominated
--   settled        a valid nominee or another existing host is already in place (or the status is not live), or nobody is eligible
--                  (`no_successor`: the dead nomination is cleared and the room stays live and hostless for the reaper)
-- `session_changed` is true when the game's session identity (session_started_at / sessions_played) differs from the
-- one the leave inspected: the decision is still made against the current row, never against the stale inspection.
-- `replayed` is true only for ANOTHER Play Again generation (sessions_played differs); a Start in the same generation is
-- the same session as far as the leave's linkage and finish go. Known limit: the Secret Message Board reopen does not advance
-- `sessions_played` (it is not in this slice's Play Again route), so a host leave read before that reopen is not stale here
-- and, with the host alone, can finish the reopened board; a new generation for it comes with the fence PR (F1).
-- The leaver's host_user_id linkage is released by EVERY branch under ONE predicate (`v_ours`): it still equals the
-- captured value, the generation is the inspected one, and the game still references the outgoing host, meaning
-- host_player_id is null (the seat delete nulls it, ON DELETE SET NULL), is the outgoing player, or names a seat that
-- no longer exists (unreachable while that foreign key holds; handled so a dangling reference could never pin the
-- linkage). A linkage that belongs to someone else (another user, another generation) is never touched.
--
-- Bookkeeping: a finish this migration commits (end_game_if_host_alone, remove_player_if_game_open; settle_host_leave no longer finishes,
-- its `p_track_bookkeeping` is kept for the call signature) writes the durable `finish_bookkeeping` marker in the same UPDATE only
-- when `p_track_bookkeeping` is true (Word Rush, whose Play Again already refuses to reset while the marker is owed);
-- every other game's side effects run inline in the caller, exactly as for any other finish. Writing the marker for
-- games whose Play Again does not honour it would let the cron sweep run a finish's bookkeeping against a replayed game.
--
-- LOCK ORDER (one rule for the functions in this migration): the GAMES row first, then PLAYERS rows. Every function below that locks a
-- seat (settle_host_leave, end_game_if_host_alone, lock_host_successor, remove_player_if_game_open) takes the games row before it
-- touches any seat, and each statement locks at most ONE seat besides the one being deleted: the nominee being checked, or the elected
-- successor, chosen by the total order (joined_at, id). The BEFORE DELETE trigger on players follows the same order only for a GUARDED
-- delete (remove_player_if_game_open holds the games row before it deletes): a BARE `DELETE` of a seat already holds that seat's row lock
-- when the trigger then asks for the games row (see the exception below), and the trigger's own later seat reads (the nominee, the
-- successor) come after the games row either way.
-- The locked row decides: the nominee / successor is read WITH the lock, and a locking read re-evaluates its filter on the row it
-- waited for, so a seat that stopped being eligible while the lock was awaited is simply not returned.
--   * A spectator / bot UPDATE of a seat takes NO games lock (and must not: PostgreSQL locks the row before a BEFORE ROW trigger
--     runs, so such a trigger would hold the seat and then wait for the games row, the inversion of everything here). It only
--     takes the seat lock, so it either waits for the transaction that holds the seat (and is then seen by whoever locks next) or
--     commits first and is seen by the locking read. It can never be part of a wait cycle: it holds one lock and waits on none.
--   * A BARE `DELETE` of a seat locks the seat first and then needs the games row (the trigger, ON DELETE SET NULL): against a
--     transaction that holds the games row and wants that seat it is the one inversion left, and PostgreSQL aborts one of the two
--     (a transient, retryable error, never a wrong outcome). Only remove_player_if_game_open (the generic and Codewords removals, and the
--     rollback of a seat whose late join failed to assign a role / team) deletes with the games row first; every other bare delete
--     (the per-game engines' seat deletes, their forfeits, Rummy, Whot, UNO, Ludo, Yahtzee, ...) is exposed to it. The engines' open-game seat delete stays bare in this change (see the PR description).
--   * A spectator PROMOTION (spectator := false) is an UPDATE of the seat like any other: it takes no games lock and is not guarded here
--     (promotion into a room a host-leave finished is deferred, see the PR description). The same race exists in the other direction: a
--     promotion that commits between the successor check and the finish leaves an eligible seat in a room that finishes `host_ended`.
--     Closing either direction needs the promotion path to take the games row first (the F1 fence), which this change does not touch.

-- THE NOMINEE IS A HINT. games.pending_host_player_id says who the room would like as its next host; it is not a promise that the
-- named seat is still eligible. A seat can sit out (spectate / become a bot: an UPDATE that takes no games lock) after the nomination
-- is written, or between the host delete and the nominee's own update, so a spectator can be the nominee for a moment. That is
-- harmless because the nomination is RE-VALIDATED (seated here, not a bot, not a spectator, not a recorded Word Rush leaver) at every
-- point where it is USED, under the games row lock, and an ineligible nominee is replaced by the oldest eligible player (or cleared
-- when nobody is eligible) instead of being acted on:
--   * settle_host_leave        a nominee only counts as "settled" while eligible (and is locked); otherwise the election replaces it;
--   * the BEFORE DELETE trigger  keeps a nomination only for a locked, eligible nominee, else elects (host seat removal), and a
--                              nominee's own removal elects a replacement for a hostless room;
--   * end_game_if_host_alone / lock_host_successor / remove_player_if_game_open  never read the nominee: eligibility comes from the
--                              roster itself, so a stale nominee can neither keep a room alive nor be chosen as the successor;
--   * the claim-host route     refuses a spectator or bot claimant (unchanged), so a stale nomination can never be claimed.
-- No UPDATE trigger maintains the nomination (that would take the games row after the seat row, the inverse of the lock order above).

-- What this migration changes, for deployers:
--   * new functions: settle_host_leave, end_game_if_host_alone, lock_host_successor, remove_player_if_game_open,
--     claim_host_transfer, and the trigger functions players_hand_over_pending_host_before_delete /
--     players_require_unfinished_game;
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
    -- finished_at (read under this lock) identifies WHICH finish the caller observed: a reopened board that finishes again keeps its
    -- generation and host seat, so only the finish timestamp tells a delayed leave of the earlier finish from the current one.
    return jsonb_build_object('status', 'seat_retained', 'game_status', v_game.status, 'session_changed', v_changed,
      'finished_at', v_game.finished_at);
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
          where id = v_game.pending_host_player_id and game_id = v_id and is_bot = false and spectator = false and is_eliminated = false
          -- (a Word Rush player who has already LEFT, seat awaiting its delete, is no successor)
          and not exists (select 1 from public.word_rush_sessions s where s.game_id = v_id and players.id = any (s.leavers))
          -- Locked, like the election below: a concurrent spectator / bot update of the nominee waits until this
          -- transaction commits, so a nominee judged eligible here is still eligible when the settlement lands.
          -- Lock order: games row, then the nominee. remove_player_if_game_open (a GUARDED delete: the games row is held before the seat is
          -- deleted) follows it. A BARE DELETE of a seat (the per-game engines' seat deletes among them) locks the player first and then
          -- needs this games row (the BEFORE DELETE trigger, ON DELETE SET NULL): such a delete of the nominee, racing this
          -- settlement, is the one inversion left, and PostgreSQL aborts one of the two (the settle call is retried by the app;
          -- a leave reports an error and is repeatable). The deletes outside this change that still delete bare (forfeits, Rummy, Whot, UNO, ...)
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
    where game_id = v_id and is_bot = false and spectator = false and is_eliminated = false and id <> p_outgoing_player_id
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

  -- Nobody left to hand it to. The seat is ALREADY GONE here (a retained seat returned above), and a finish recorded now would leave a
  -- finished room whose host seat (and, for Word Rush, the host's answers) no longer exists: the only other eligible player can
  -- sit out after the host-alone check said "continue" and before this call. A finish that keeps the seat is end_game_if_host_alone's
  -- (made BEFORE the delete); this settlement never finishes. It drops the dead nomination and releases the linkage, and the room
  -- stays live and hostless until the stale-lobby cron / idle reaper end it (the documented fallback for a bare removal with no
  -- successor; the merge-base route did the same). A replay is another session whose leave settles nothing either way.
  update public.games
    set pending_host_player_id = null,
        host_user_id = case when v_ours then null else host_user_id end
    where id = v_id
      and (pending_host_player_id is not null or (v_ours and host_user_id is not null));
  return jsonb_build_object('status', 'settled', 'no_successor', true, 'session_changed', v_changed);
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

  -- Lock order: the games row FIRST (the rule of this whole migration), then the rounds it closes. ACCEPTED LIMIT (S2/F1): a round-first
  -- submit (Matching Pairs' flip, the Two Truths guess trigger, Pick a Number's submit lock their round row and THEN insert a row whose
  -- foreign key needs KEY SHARE on the games row) that is in flight when a host-alone leave finishes the game crosses with this finish
  -- (it holds the games row FOR UPDATE and closes the rounds): each waits for the other, PostgreSQL aborts one (the submit answers a
  -- 500 or the leave a retryable error) and nothing is half-written. Locking the rounds first would cure that but cross with a hard game
  -- deletion (games row, then the cascade to the rounds) and a lock upgrade after it would cross with any transaction that holds KEY SHARE
  -- on the games row and then updates it; closing that race needs the submits to take the games row first (the F1 fence).
  -- (Re-reviewed and kept: the only cure left is for the flip / submit functions to take the games row before their round row, which
  -- is a change to those functions (already-shipped migrations of other features), not to this settlement; it belongs to the F1 fence.
  -- The aborted flip is a transient 500 on a move made in the same instant the host left alone, and no state is half-written.)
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
       where game_id = v_id and is_bot = false and spectator = false and is_eliminated = false and id <> p_outgoing_player_id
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
  -- The rounds close in the SAME transaction as the finish (as the bulk update of adminEndGame does on dev, there before the finish): a
  -- finish committed with its round still active could not be repaired afterwards (nothing re-runs the closure for a finished game), and
  -- the application cannot make the two atomic. Same clock value as finished_at (the round end time the application cleanup also uses).
  update public.rounds set status = 'finished', ended_at = v_now where game_id = v_id and status = 'active';
  return jsonb_build_object('status', 'finished', 'finished_now', true, 'finished_at', v_now);
end;
$$;

revoke execute on function public.end_game_if_host_alone(text, uuid, timestamptz, integer, boolean) from public, anon, authenticated;
grant execute on function public.end_game_if_host_alone(text, uuid, timestamptz, integer, boolean) to service_role;

-- Players who have LEFT a Word Rush game are recorded on its session (written by a later migration); until then the column is
-- empty. settle_host_leave / end_game_if_host_alone / lock_host_successor already exclude a recorded leaver from every election.
alter table public.word_rush_sessions add column if not exists leavers uuid[] not null default '{}';


-- The oldest ELIGIBLE successor of a leaving host (same game, not a bot, not a spectator, not eliminated, not already recorded as having left),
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
    where game_id = upper(p_game_id) and is_bot = false and spectator = false and is_eliminated = false and id <> p_excluded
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
-- level every removal uses; lock order: games row, then players for a guarded delete; a bare DELETE of the seat already holds that
-- seat when this trigger asks for the games row, see the LOCK ORDER note at the top). Two removals that race each other (the host's seat and the
-- nominee's) therefore serialise on that lock and the second one decides against what the first COMMITTED:
--   * the NOMINEE leaves while the host is still seated: the nomination is simply cleared (nominating the host would open a
--     transfer to the player who already is host). If the host is gone (or their own removal is the one that just committed),
--     the nomination moves to the next eligible player; with nobody eligible it is simply gone (the foreign key clears it);
--   * the HOST leaves with no nominee in place, or with one that is no longer ELIGIBLE (a spectator, a bot, a recorded leaver): the
--     oldest eligible player is nominated. With an eligible nominee in place the nomination simply stays.
-- The trigger only ever HANDS OVER; it never finishes a room. With nobody eligible it only clears a dead nomination (the behaviour
-- before this migration otherwise): a caller that wants the finished room to KEEP the host's seat finishes it first (end_game_if_host_alone,
-- remove_player_if_game_open), and the race where the last eligible player leaves after that check is an accepted limit (see the PR
-- description): the room can briefly be without a successor until the stale-lobby cron / idle reaper end it.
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
    if v_successor is null then
      -- Nobody else is eligible: the nomination is simply cleared (the foreign key would clear it too, but only once this seat is gone;
      -- clearing it here keeps a nominee deleted in the same statement as its own predecessor from leaving a dangling reference).
      update public.games set pending_host_player_id = null, pending_host_nominated_at = null
        where id = v_game.id and pending_host_player_id = old.id;
      return old;
    end if;
    update public.games
      set pending_host_player_id = v_successor, pending_host_nominated_at = clock_timestamp()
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
        where n.id = v_game.pending_host_player_id and n.game_id = v_game.id and n.is_bot = false and n.spectator = false and n.is_eliminated = false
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
      -- Nobody eligible: a dead nomination (an ineligible nominee) must not keep pointing at someone nobody can claim.
      update public.games set pending_host_player_id = null, pending_host_nominated_at = null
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

-- Named to sort BEFORE `players_enforce_join_rules`: PostgreSQL fires same-event row triggers in name order, and a join into a room its
-- host ended must answer "game finished" (409) even when another viewer took the same name first, not the duplicate-name 400.
drop trigger if exists players_require_unfinished_game on public.players;
drop trigger if exists players_00_require_unfinished_game on public.players;
create trigger players_00_require_unfinished_game
  before insert on public.players
  for each row execute function public.players_require_unfinished_game();

-- Remove a player's seat only while the game is still open (the generic removal; the per-game engines keep their own, bare, seat deletes).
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
  v_seat_name text;
  v_name_ids uuid[];
  v_deleted integer;
  v_now timestamptz;
  v_settled jsonb;
begin
  if p_game_id is null or p_player_id is null or p_host_leave is null then
    raise exception 'remove_player_if_game_open: game id, player id and host-leave flag are required';
  end if;
  -- (A host leave that finishes the game closes the rounds under the games row lock: the accepted flip-vs-finish limit described in
  -- end_game_if_host_alone, S2/F1.)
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
    -- The finish's identity, read under the lock, travels with the refusal: the caller tells a finish of its own generation from one of
    -- another (a stale host leave) by it. Nothing here re-runs bookkeeping or cleanup (the request that committed the finish owns both).
    return jsonb_build_object('status', 'game_finished', 'finished_at', v_game.finished_at, 'result_reason', v_game.result_reason,
      'generation_matches', v_game.sessions_played is not distinct from p_sessions_played);
  end if;
  -- A host leave captured in ANOTHER generation (a Play Again installed a new one since) is stale: it changes nothing of the new
  -- generation (no seat deleted, no finish, no handoff to settle), and the caller retries against the current one.
  if p_host_leave and v_game.sessions_played is distinct from p_sessions_played then
    return jsonb_build_object('status', 'session_changed');
  end if;
  -- The locked row decides who the host IS: a plain (non-host-leave) removal of the CURRENT host seat (a handoff committed after
  -- the caller read the game) would delete it with no successor written, so it is refused and the caller retries as a host leave.
  if not p_host_leave and v_game.host_player_id = p_player_id and v_game.status in ('waiting', 'active') then
    -- Its own status: no generation changed (a claim or a transfer made the leaver the host), so "the game was reset" would be untrue.
    return jsonb_build_object('status', 'host_changed');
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
    -- The rounds close in the same transaction as the finish (see end_game_if_host_alone).
    update public.rounds set status = 'finished', ended_at = v_now where game_id = v_game.id and status = 'active';
    return jsonb_build_object('status', 'host_ended', 'finished_at', v_now);
  end if;
  -- The seat first; the participant row goes only when THIS call removed the seat (a call for an absent seat removes
  -- nothing, so it can never take a participant row of someone else who now holds the same name). The seat's own
  -- participant_id is read before the delete; the name is only the fallback for a seat that has none. One transaction.
  if p_participant_name is not null then
    select participant_id, name into v_participant_id, v_seat_name from public.players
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
      -- The name the caller passed is only the seat's name as the caller READ it; a rename (it takes no games lock) may have landed
      -- since, and the seat lock above is what now fixes the name. A name that no longer matches could pick another participant's
      -- row, so nothing is deleted (neither the seat nor a participant) and the caller retries with the current name.
      if v_seat_name is distinct from p_participant_name then
        return jsonb_build_object('status', 'seat_renamed');
      end if;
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


-- A nominated player CLAIMS host (the claim-host route), decided under the games row lock with the CLAIMANT's seat locked too (lock
-- order: games row, then the one seat). The route's own eligibility read is only a fast rejection: a nominee who starts spectating (an
-- update that takes no games lock and does not touch the nomination) after that read and before the swap commits is caught here,
-- because the claimant is re-validated on the locked row (seated in this game, not a bot, not a spectator, not a recorded Word Rush
-- leaver) and a spectate / bot update of it waits for this transaction. Two claims serialise on the games row, so the second one sees
-- the first one's swap. Both the named claim (the claimant IS the pending nominee) and the open claim (any eligible player, once the
-- nomination has been stale for p_open_after_seconds) go through here, so neither can hand the host token to an ineligible seat.
--   claimed      the swap committed (host_token, host_player_id, host_user_id from the claimant's seat; the nomination cleared)
--   no_transfer  there is no nomination this player may claim (decided first, from the locked game row, without touching any seat)
--   not_eligible a transfer exists for this claimant, but its seat is no longer an eligible seat of this game
--   game_missing the game row is gone
create or replace function public.claim_host_transfer(
  p_game_id text,
  p_player_id uuid,
  p_new_host_token text,
  p_open_after_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_game public.games%rowtype;
  v_user uuid;
  v_named boolean;
  v_successor uuid;
begin
  if p_game_id is null or p_player_id is null or p_new_host_token is null or p_open_after_seconds is null then
    raise exception 'claim_host_transfer: game id, player id, new host token and open-claim delay are required';
  end if;
  v_id := upper(p_game_id);
  select * into v_game from public.games where id = v_id for no key update;
  if not found then
    return jsonb_build_object('status', 'game_missing');
  end if;
  -- Whether a transfer exists for THIS claimant is decided from the locked game row alone, BEFORE the claimant's seat is locked: a
  -- claimant with nothing to claim (neither the nominee nor past the open-claim delay) must not queue on a seat that a concurrent
  -- delete holds, because that delete's own trigger waits for the games lock this transaction holds (a lock cycle that aborts one of
  -- them with a 500). The seat is then locked and its eligibility re-validated only for a transfer that can proceed.
  v_named := v_game.pending_host_player_id is not distinct from p_player_id;
  if not v_named and not (
       v_game.pending_host_player_id is not null
       -- (a nomination with no timestamp, written before the column existed, is claimable by the nominee only)
       and v_game.pending_host_nominated_at is not null
       and v_game.pending_host_nominated_at < clock_timestamp() - make_interval(secs => p_open_after_seconds)) then
    return jsonb_build_object('status', 'no_transfer');
  end if;
  select user_id into v_user
    from public.players pl
    where pl.id = p_player_id and pl.game_id = v_id and pl.is_bot = false and pl.spectator = false and pl.is_eliminated = false
      and not exists (select 1 from public.word_rush_sessions s where s.game_id = v_id and pl.id = any (s.leavers))
    for no key update;
  if not found then
    -- The NAMED nominee is no longer an eligible seat (eliminated by a round's scoring, spectating, a bot, a Word Rush leaver, gone) and
    -- nobody is seated as host: the nomination points at someone nobody can claim for (the settlement that nominated it already
    -- returned "settled" and does not run again), and the installed mobile banner offers the claim to the named player only. Replace it
    -- here, under the games lock, with the oldest eligible OTHER player (the same choice settle_host_leave makes; the chosen seat is locked
    -- like there, so it cannot stop being eligible before the write). The ineligible claimant is still refused. With nobody else
    -- eligible the nomination stays as it is: the open claim and the next settlement still see the same state as before this branch.
    if v_named
       and not (v_game.host_player_id is not null and exists (select 1 from public.players where id = v_game.host_player_id)) then
      select id into v_successor
        from public.players pl
        where pl.game_id = v_id and pl.is_bot = false and pl.spectator = false and pl.is_eliminated = false and pl.id <> p_player_id
          and not exists (select 1 from public.word_rush_sessions s where s.game_id = v_id and pl.id = any (s.leavers))
        order by pl.joined_at, pl.id
        limit 1
        for no key update;
      if v_successor is not null then
        update public.games
          set pending_host_player_id = v_successor,
              pending_host_nominated_at = clock_timestamp()
          where id = v_id;
      end if;
    end if;
    return jsonb_build_object('status', 'not_eligible');
  end if;
  update public.games
    set host_token = p_new_host_token,
        pending_host_player_id = null,
        pending_host_nominated_at = null,
        host_player_id = p_player_id,
        host_user_id = v_user
    where id = v_id;
  return jsonb_build_object('status', 'claimed', 'named', v_named);
end;
$$;

revoke execute on function public.claim_host_transfer(text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.claim_host_transfer(text, uuid, text, integer) to service_role;
