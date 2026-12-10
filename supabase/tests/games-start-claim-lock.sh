#!/usr/bin/env bash
# Multi-session test for public.claim_game_start() (migration 20261203650000): the locked games row decides.
#
#   DB=postgresql://postgres:postgres@127.0.0.1:54322/postgres supabase/tests/games-start-claim-lock.sh
#
# Case 1: a finish that holds the games row (uncommitted) and a concurrent Start claim. The claim must WAIT on
#         the row, and once the finish commits it must be refused (the game is no longer waiting) and leave no
#         claim row. Without the lock + status check the claim reads 'waiting' and wins.
# Case 2: session A claims and keeps its transaction open; session B's claim waits, then loses once A commits.
# Case 3: a stampede of concurrent claims on one waiting game: exactly one wins.
# Sessions are coordinated through pg_stat_activity, not timing. Fixtures are committed and removed on exit.
set -euo pipefail

DB="${DB:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}"
psqlq() { psql "$DB" -v ON_ERROR_STOP=1 -X -q -t -A "$@"; }
cleanup() { psqlq -c "delete from public.games where id in ('GSCL1','GSCL2','GSCL3')" >/dev/null 2>&1 || true; }
TMP=$(mktemp -d)
trap 'cleanup; rm -rf "$TMP"' EXIT
fail() { echo "games-start-claim-lock: FAILED - $*" >&2; exit 1; }

wait_for() { # sql: poll until it returns a row, ~10 s
  local i
  for i in $(seq 1 100); do
    [ -n "$(psqlq -c "$1")" ] && return 0
    sleep 0.1
  done
  return 1
}
claim() { echo "select public.claim_game_start('$1', gen_random_uuid());"; }
waiting_on_lock() { # application_name
  echo "select 1 from pg_stat_activity where application_name = '$1' and wait_event_type = 'Lock' limit 1"
}

psqlq -c "insert into public.games (id, title, host_token, status) values
  ('GSCL1','t','h','waiting'), ('GSCL2','t','h','waiting'), ('GSCL3','t','h','waiting')
  on conflict (id) do update set status = 'waiting'" >/dev/null
psqlq -c "delete from public.game_start_claims where game_id in ('GSCL1','GSCL2','GSCL3')" >/dev/null

# --- Case 1: a finish holds the games row; the claim waits, then is refused.
PGAPPNAME=gscl_a psql "$DB" -X -q -v ON_ERROR_STOP=1 \
  -c "begin; update public.games set status = 'finished' where id = 'GSCL1'; select pg_sleep(3); commit;" >/dev/null &
A=$!
wait_for "select 1 from pg_stat_activity where application_name = 'gscl_a' and state = 'active' and query like '%pg_sleep%' limit 1" \
  || fail "case 1: the finishing session never started"
PGAPPNAME=gscl_b psql "$DB" -X -q -t -A -c "$(claim GSCL1)" >"$TMP/c1" &
B=$!
wait_for "$(waiting_on_lock gscl_b)" || fail "case 1: the claim did not wait on the games row held by the finish"
wait "$A"; wait "$B"
[ "$(tr -d '[:space:]' <"$TMP/c1")" = "f" ] || fail "case 1: the claim was granted for a game a concurrent finish closed (got '$(cat "$TMP/c1")')"
[ -z "$(psqlq -c "select 1 from public.game_start_claims where game_id = 'GSCL1'")" ] || fail "case 1: a refused claim left a row"

# --- Case 2: A claims (transaction open); B's claim waits and then loses.
PGAPPNAME=gscl_c psql "$DB" -X -q -v ON_ERROR_STOP=1 \
  -c "begin; select public.claim_game_start('GSCL2', gen_random_uuid()); select pg_sleep(3); commit;" >/dev/null &
A=$!
wait_for "select 1 from pg_stat_activity where application_name = 'gscl_c' and state = 'active' and query like '%pg_sleep%' limit 1" \
  || fail "case 2: session A never started"
PGAPPNAME=gscl_d psql "$DB" -X -q -t -A -c "$(claim GSCL2)" >"$TMP/c2" &
B=$!
wait_for "$(waiting_on_lock gscl_d)" || fail "case 2: the second claim did not wait on the first"
wait "$A"; wait "$B"
[ "$(tr -d '[:space:]' <"$TMP/c2")" = "f" ] || fail "case 2: the second claim won (got '$(cat "$TMP/c2")')"

# --- Case 3: stampede.
for i in $(seq 1 12); do
  psql "$DB" -X -q -t -A -c "$(claim GSCL3)" >"$TMP/s$i" &
done
wait
wins=$(cat "$TMP"/s* | tr -d '[:space:]' | tr -d 'f' | wc -c)
[ "$wins" = "1" ] || fail "case 3: $wins of 12 concurrent claims won (expected exactly 1)"

echo "games-start-claim-lock: ok"
