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
-- stopped for a minute is treated as abandoned. Server-only: no anon column grant is added, so
-- clients can neither read nor write these columns.
alter table public.games add column if not exists start_claimed_at timestamptz;
alter table public.games add column if not exists start_claimed_by uuid;
