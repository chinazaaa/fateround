-- Serialise POST /api/games/[code]/start (see src/lib/game-start-claim.ts).
--
-- The route checked status = 'waiting' and then, many awaits later, seeded the session and flipped the
-- game to 'active'. Two overlapping starts (host double-tap, client retry) both passed the check, so
-- games that seed their rounds with a plain insert ended up with them twice (Trivia: 10 rounds became 30
-- with three rounds "active" at once), and the rest answered the loser with a 500.
--
-- claim_game_start() makes the locked games row decide. It locks the row (games row first, the repo's lock
-- order; it takes no session or players lock), requires status = 'waiting', and records the claim in
-- game_start_claims. Only one start holds a claim at a time; a claim older than 120 s is treated as
-- abandoned so a crashed start cannot wedge a lobby. release_game_start() drops the claim the caller took
-- (matched on its token, so a start whose claim was taken over never clears the new owner's).
--
-- Server-only. The claim lives in a NEW table rather than on games, so no privilege on games changes:
-- game_start_claims has RLS on with no policy and no grant to anon/authenticated, and both functions are
-- SECURITY DEFINER with a pinned search_path, executable by service_role only.
--
-- This migration contains REVOKEs, so CI's revoke guard requires its version (20261203650000) in
-- MOBILE_ROLLOUT_ACK before it is applied. No installed client touches the table or the functions.

create table if not exists public.game_start_claims (
  game_id     text primary key references public.games (id) on delete cascade,
  claim_token uuid not null,
  claimed_at  timestamptz not null default clock_timestamp()
);

alter table public.game_start_claims enable row level security;
revoke all on public.game_start_claims from public, anon, authenticated;

create or replace function public.claim_game_start(p_game_id text, p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_taken  integer;
begin
  select status into v_status from public.games where id = p_game_id for no key update;
  if not found or v_status <> 'waiting' then
    return false;
  end if;

  insert into public.game_start_claims as c (game_id, claim_token, claimed_at)
  values (p_game_id, p_token, clock_timestamp())
  on conflict (game_id) do update
     set claim_token = excluded.claim_token, claimed_at = excluded.claimed_at
   where c.claimed_at < clock_timestamp() - interval '120 seconds';
  get diagnostics v_taken = row_count;
  return v_taken = 1;
end;
$$;

create or replace function public.release_game_start(p_game_id text, p_token uuid)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  delete from public.game_start_claims where game_id = p_game_id and claim_token = p_token;
$$;

revoke all on function public.claim_game_start(text, uuid) from public, anon, authenticated;
revoke all on function public.release_game_start(text, uuid) from public, anon, authenticated;
grant execute on function public.claim_game_start(text, uuid) to service_role;
grant execute on function public.release_game_start(text, uuid) to service_role;
