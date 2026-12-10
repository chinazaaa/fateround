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
# Sessions are coordinated through pg_stat_activity and an advisory-lock gate, not timing: the first session is held
# open by the gate, the second is started only once the first is seen holding the games row, and the gate is opened
# only once the second is seen waiting on that row, so no delay on a slow runner can change the outcome.
# Fixtures are committed and removed on exit.
set -euo pipefail

DB="${DB:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}"
psqlq() { psql "$DB" -v ON_ERROR_STOP=1 -X -q -t -A "$@"; }
cleanup() { psqlq -c "delete from public.games where id in ('GSCL1','GSCL2','GSCL3')" >/dev/null 2>&1 || true; }
TMP=$(mktemp -d)
GATE_KEY=7770002
GATE_PID=""
GATE_OPEN=1
gate_release() {
  if [ "$GATE_OPEN" = "0" ]; then
    GATE_OPEN=1
    echo "select pg_advisory_unlock($GATE_KEY);" >&3 2>/dev/null || true
  fi
}
gate_close() { # take the gate: the advisory lock is held until gate_release
  echo "select pg_advisory_lock($GATE_KEY);" >&3
  GATE_OPEN=0
  wait_for "select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
            where a.application_name = 'gscl_gate' and l.locktype = 'advisory' and l.granted limit 1" \
    || fail "the gate session never took its advisory lock"
}
trap 'gate_release; exec 3>&- 2>/dev/null || true; [ -z "$GATE_PID" ] || kill "$GATE_PID" 2>/dev/null || true; cleanup; rm -rf "$TMP"' EXIT
fail() { gate_release; echo "games-start-claim-lock: FAILED - $*" >&2; exit 1; }

wait_for() { # sql: poll until it returns a row, ~10 s
  local i
  for i in $(seq 1 100); do
    [ -n "$(psqlq -c "$1")" ] && return 0
    sleep 0.1
  done
  return 1
}
# The gate: a long-lived session (fed through a FIFO) that holds the advisory lock until told to let go.
start_gate() {
  mkfifo "$TMP/gate"
  PGAPPNAME=gscl_gate psql "$DB" -v ON_ERROR_STOP=1 -X -q -t -A <"$TMP/gate" >/dev/null &
  GATE_PID=$!
  exec 3>"$TMP/gate"
}
claim() { echo "select public.claim_game_start('$1', gen_random_uuid());"; }
holds_row_at_gate() { # application_name: blocked on the advisory gate, i.e. its earlier statement has run
  echo "select 1 from pg_stat_activity where application_name = '$1' and wait_event_type = 'Lock' and wait_event = 'advisory' limit 1"
}
waiting_on_lock() { # application_name
  echo "select 1 from pg_stat_activity where application_name = '$1' and wait_event_type = 'Lock' and wait_event <> 'advisory' limit 1"
}
start_gate

psqlq -c "insert into public.games (id, title, host_token, status) values
  ('GSCL1','t','h','waiting'), ('GSCL2','t','h','waiting'), ('GSCL3','t','h','waiting')
  on conflict (id) do update set status = 'waiting'" >/dev/null
psqlq -c "delete from public.game_start_claims where game_id in ('GSCL1','GSCL2','GSCL3')" >/dev/null

# --- Case 1: a finish holds the games row; the claim waits, then is refused.
gate_close
PGAPPNAME=gscl_a psql "$DB" -X -q -v ON_ERROR_STOP=1 \
  -c "begin; update public.games set status = 'finished' where id = 'GSCL1'; select pg_advisory_xact_lock($GATE_KEY); commit;" >/dev/null &
A=$!
wait_for "$(holds_row_at_gate gscl_a)" || fail "case 1: the finishing session never took the games row"
PGAPPNAME=gscl_b psql "$DB" -X -q -t -A -c "$(claim GSCL1)" >"$TMP/c1" &
B=$!
wait_for "$(waiting_on_lock gscl_b)" || fail "case 1: the claim did not wait on the games row held by the finish"
gate_release # the claim is waiting on the row: let the finish commit
wait "$A" || fail "case 1: the finishing session failed"
wait "$B" || fail "case 1: the claim session failed"
[ "$(tr -d '[:space:]' <"$TMP/c1")" = "f" ] || fail "case 1: the claim was granted for a game a concurrent finish closed (got '$(cat "$TMP/c1")')"
[ -z "$(psqlq -c "select 1 from public.game_start_claims where game_id = 'GSCL1'")" ] || fail "case 1: a refused claim left a row"

# --- Case 2: A claims (transaction open); B's claim waits and then loses.
gate_close
PGAPPNAME=gscl_c psql "$DB" -X -q -v ON_ERROR_STOP=1 \
  -c "begin; select public.claim_game_start('GSCL2', gen_random_uuid()); select pg_advisory_xact_lock($GATE_KEY); commit;" >/dev/null &
A=$!
wait_for "$(holds_row_at_gate gscl_c)" || fail "case 2: session A never made its claim"
PGAPPNAME=gscl_d psql "$DB" -X -q -t -A -c "$(claim GSCL2)" >"$TMP/c2" &
B=$!
wait_for "$(waiting_on_lock gscl_d)" || fail "case 2: the second claim did not wait on the first"
gate_release # B is waiting on A's claim: let A commit
wait "$A" || fail "case 2: session A failed"
wait "$B" || fail "case 2: the second claim session failed"
[ "$(tr -d '[:space:]' <"$TMP/c2")" = "f" ] || fail "case 2: the second claim won (got '$(cat "$TMP/c2")')"

# --- Case 3: stampede. Every process must exit 0 and answer a boolean; exactly one answers t.
pids=()
for i in $(seq 1 12); do
  psql "$DB" -X -q -t -A -v ON_ERROR_STOP=1 -c "$(claim GSCL3)" >"$TMP/s$i" 2>"$TMP/s$i.err" &
  pids+=("$!")
done
for i in $(seq 1 12); do
  wait "${pids[$((i - 1))]}" || fail "case 3: concurrent claim $i exited non-zero ($(cat "$TMP/s$i.err"))"
  r=$(tr -d '[:space:]' <"$TMP/s$i")
  case "$r" in t | f) ;; *) fail "case 3: concurrent claim $i did not answer t or f (got '$r')" ;; esac
done
wins=$(cat "$TMP"/s? "$TMP"/s?? | tr -d '[:space:]' | tr -d 'f' | wc -c)
[ "$wins" = "1" ] || fail "case 3: $wins of 12 concurrent claims won (expected exactly 1)"

echo "games-start-claim-lock: ok"
