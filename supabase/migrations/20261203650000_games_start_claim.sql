-- Serialise POST /api/games/[code]/start (see src/lib/game-start-claim.ts).
--
-- The route checked status = 'waiting' and then, many awaits later, seeded the session and flipped
-- the game to 'active'. Two overlapping starts (host double-tap, client retry) both passed the check,
-- so games that seed their rounds with a plain insert ended up with them twice (Trivia: 10 rounds
-- became 30 with three rounds "active" at once), and the rest answered the loser with a 500.
--
-- A start now claims the lobby first with one conditional UPDATE on these columns. start_claimed_by
-- is the owner token: the running start refreshes start_claimed_at as a heartbeat, re-checks that it
-- still owns the claim before it seeds, and flips the game to 'active' only WHERE start_claimed_by is
-- still its token, so a start whose claim was taken over (it stalled past the staleness window) can
-- neither seed nor activate. The claim is released when the attempt ends and one whose heartbeat
-- stopped for a minute is treated as abandoned.
--
-- Server-only (service_role). Both columns are protected against anon/authenticated, which would
-- otherwise clear or forge a claim and defeat the fence:
--   * SELECT: games has column-level SELECT grants (table-wide SELECT was revoked), so a new column
--     is unreadable by default; the explicit revoke below pins that if a later re-grant migration
--     runs.
--   * INSERT/UPDATE: games still carries table-wide INSERT/UPDATE for anon/authenticated (RLS is
--     the only thing stopping writes), and a column-level revoke cannot narrow a table-wide grant.
--     So the table-wide privilege is replaced by column grants for every column EXCEPT these two.
--     Nothing else changes: the other columns keep exactly the write privileges they had.
--
-- This migration contains a REVOKE, so CI's revoke guard requires its version (20261203650000) in
-- MOBILE_ROLLOUT_ACK before it is applied. No installed client reads or writes these columns (they
-- are absent from every curated select list), so there is no client to break.
alter table public.games add column if not exists start_claimed_at timestamptz;
alter table public.games add column if not exists start_claimed_by uuid;

do $$
declare
  insertable text;
  role_name  text;
begin
  -- Every column except the two server-only ones. Computed so a column added by a later migration
  -- is not silently dropped from the grant at the moment this runs.
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position)
    into insertable
    from information_schema.columns
   where table_schema = 'public' and table_name = 'games'
     and column_name not in ('start_claimed_at', 'start_claimed_by');

  foreach role_name in array array['anon', 'authenticated'] loop
    execute format('revoke select (start_claimed_at, start_claimed_by) on public.games from %I', role_name);
    execute format('revoke insert, update on public.games from %I', role_name);
    execute format('grant insert (%s), update (%s) on public.games to %I', insertable, insertable, role_name);
  end loop;
end $$;
