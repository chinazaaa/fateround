#!/usr/bin/env bash
# Two-session regression test for the row locking in public.finish_scrabble_session() and public.apply_scrabble_move()
# (supabase/migrations/20261204200000_finish_scrabble_session.sql).
#
#   DB=postgresql://postgres:postgres@127.0.0.1:54322/postgres supabase/tests/finish-scrabble-session-locks.sh
#
# Case A (double finish): session F1 runs finish_scrabble_session() and keeps its transaction open (the locks held). Session F2 runs
# the SAME finish (the same expected version, DIFFERENT scores) and is observed WAITING on F1; once F1 commits F2 answers
# `lost` (a stale gameplay payload on a session F1 finished; never a second `finished`), so the scores are written once and the game is
# flipped once.
# Case B (a move racing a finish): the move waits on the finish, then answers `lost`; the published score stays.
# Case C (two moves claiming one version): the second waits on the first, then answers `lost`; the first move's write stands.
# Case D (a finish racing a move that claimed the version first): the finish waits on the move, then answers `lost`: the round is
# still running, nothing is published, and the move's rack (paired with its conserving bag change) / score / next turn are all visible together.
# Case E (Admin End racing a move): the games row lock is taken first by every function, so the move waits behind the games write
# and then answers `lost` (the game is no longer active): its write is not applied over the published result.
#
# Case F / G (a writer that takes only the SESSION row lock, as the app's leave does until it is a function of its own, racing a finish /
# a move at the version both read): the finish / move waits on the session row lock (not only the games lock), then answers `lost`.
#
# Sessions are coordinated through pg_stat_activity and an advisory-lock gate, not timing. The second worker is observed
# BLOCKED BY THE FIRST WORKER'S BACKEND (pg_blocking_pids), not merely waiting on some lock, before the gate opens. Fixtures are committed
# (two sessions cannot share a transaction) and removed on exit.

DB="${DB:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}"
# The wrappers below bound every call with PGCONNECT_TIMEOUT / PGOPTIONS (statement and lock timeouts). A connection string that carries its
# own `options` or `connect_timeout` would silently override them (a held fixture lock could then hang the startup cleanup), so such a
# string is refused before any fixture is created.
case "$DB" in
  *options=* | *connect_timeout=*)
    echo "FAIL: DB must not set 'options' or 'connect_timeout' (the test installs its own deadlines)" >&2
    exit 1
    ;;
esac
# Every run gets its OWN application names, advisory-lock gate, fixture game ids and player ids, and its cleanup only
# touches those: a second run against the same database never terminates the first run's sessions or deletes its rows.
# The run id is RESERVED in the database before anything is cleaned up or created: a reservation row (a games row whose primary key is
# derived from the candidate) is inserted atomically, and a candidate that is already reserved by another run is skipped without touching
# that run's workers or fixtures. The advisory-lock gate is derived from the reserved id, so two runs can never share one.
CLEANUP_BUDGET="${CLEANUP_BUDGET:-90}" # seconds for ONE whole cleanup (all of its database calls and retries)
CLEANUP_FAILED=0  # the startup cleanup already used its budget and failed: the exit handler does not run a second one
TMPD=""
RUN=""
S=""
GATE=""
# Every database call is bounded: finite connect, statement and lock timeouts, so a conflicting lock held by some other
# transaction (on startup, on exit, or in a poll) fails the call instead of hanging CI. (The gate worker and the case
# workers are separate psql processes by design: their waits are exactly what the cases observe.)
# EVERY psql call also has an EXTERNAL deadline (timeout): a connection string that carries its own options (keyword / value form,
# percent-encoded names) could disable the server-side timeouts, but it can never make a client wait forever.
psqlq() { PGCONNECT_TIMEOUT=10 PGOPTIONS="-c statement_timeout=30000 -c lock_timeout=30000" timeout -k 5 "${PSQLQ_TIMEOUT:-60}" psql "$DB" -v ON_ERROR_STOP=1 -X -q -t -A "$@"; }
# The background clients (the gate and the case workers) are separate psql processes by design, but they are bounded too:
# a finite connect deadline, a statement / lock deadline long enough for the intended gate wait (the gate itself sleeps at
# most 120s), and their LOCAL pids are tracked so the exit handler can stop and reap them even when no backend of theirs
# ever shows up in pg_stat_activity. `exec` makes the background pid the psql process itself.
WORKERS=()
# The worker name is set IN the session (before the case SQL): an `application_name` carried by the connection URI in $DB would
# otherwise win over PGAPPNAME and the polls could never find the worker.
psqlw() { PGCONNECT_TIMEOUT=10 PGOPTIONS="-c statement_timeout=150000 -c lock_timeout=150000" exec timeout -k 5 200 psql "$DB" -X -q -c "set application_name = '${PGAPPNAME:-psqlw}'" "$@"; }
track() { WORKERS+=("$1"); }

CLEANUP_DEADLINE=0 # set when the cleanup starts; the reservation release in exit_cleanup spends from the SAME budget
# one cleanup database call: min(60, what is left of the budget) as its external deadline
cq() {
  local rem=$((CLEANUP_DEADLINE - SECONDS))
  [ "$rem" -gt 0 ] || { echo "cleanup: the time budget (${CLEANUP_BUDGET}s) is spent" >&2; return 124; }
  PSQLQ_TIMEOUT=$((rem < 60 ? rem : 60)) psqlq "$@"
}

cleanup() {
  # The WHOLE cleanup has ONE elapsed-time budget (CLEANUP_BUDGET seconds, plus at most the 5s kill grace of the last call), started
  # HERE: stopping the workers and removing their output spend it too, and the database calls below get min(60, what is left) as
  # their external deadline, so a database that stopped answering costs one timeout, never one per retry. A FAILED call (timeout,
  # connection loss) ends the retries with its own error preserved; only a query that ran and showed the run's backends still
  # present is retried.
  CLEANUP_DEADLINE=$((SECONDS + CLEANUP_BUDGET))
  # stop and reap every background client this run started (they may never have reached the server). A client that ignores TERM is
  # killed once its share of the budget (10s at most) is spent, so the shutdown never outlives the cleanup budget.
  local w grace=$((SECONDS + (CLEANUP_BUDGET < 10 ? CLEANUP_BUDGET : 10)))
  for w in ${WORKERS[@]+"${WORKERS[@]}"}; do kill "$w" 2>/dev/null || true; done
  for w in ${WORKERS[@]+"${WORKERS[@]}"}; do
    while kill -0 "$w" 2>/dev/null && [ "$SECONDS" -lt "$grace" ]; do sleep 0.1; done
    kill -0 "$w" 2>/dev/null && kill -9 "$w" 2>/dev/null
    wait "$w" 2>/dev/null || true
  done
  # a failed removal of the worker output is reported and kept in the exit status; the database cleanup below still runs
  local rc=0 rem=$((CLEANUP_DEADLINE - SECONDS))
  if [ -n "$TMPD" ] && ! timeout -k 1 "$((rem > 1 ? rem : 1))" rm -rf "$TMPD"; then echo "cleanup: could not remove the worker output ($TMPD)" >&2; rc=1; fi
  local gone=0 left err
  # The run's backends must be GONE (not merely signalled) before the reservation can be released: a termination that failed, or a
  # backend that is still listed after it, is RETURNED just like a failed fixture delete (the reservation then stays and the run
  # exits nonzero), whatever the fixture delete did. The termination is retried inside the budget.
  for _ in $(seq 1 50); do
    err="$(cq -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name like 'slk-$RUN-%' and pid <> pg_backend_pid()" 2>&1 >/dev/null)" || { echo "cleanup: could not terminate the run's sessions: ${err:-no answer (timed out or killed)}" >&2; break; }
    left="$(cq -c "select count(*) from pg_stat_activity where datname = current_database() and application_name like 'slk-$RUN-%' and pid <> pg_backend_pid()" 2>&1)" || { echo "cleanup: could not list the run's sessions: ${left:-no answer (timed out or killed)}" >&2; break; }
    if [ "$left" = "0" ]; then gone=1; break; fi
    sleep 0.1
  done
  [ "$gone" -eq 1 ] || { echo "cleanup: the run's sessions did not exit (slk-$RUN-*)" >&2; rc=1; }
  # a failed fixture delete is RETURNED too (the committed fixtures would stay on the database)
  err="$(cq -c "delete from public.games where id in ('SLKA$S', 'SLKB$S', 'SLKC$S', 'SLKD$S', 'SLKE$S', 'SLKF$S', 'SLKG$S')" 2>&1 >/dev/null)" || { echo "cleanup: could not delete the run's fixtures (SLK*$S): ${err:-no answer (timed out or killed)}" >&2; rc=1; }
  return "$rc"
}
# The reservation is held for the WHOLE run (startup cleanup must not delete it: another run drawing the same suffix could then reserve
# it, terminate this run's workers and delete its fixtures). It is released only on exit, after the workers are stopped and the
# fixtures are removed AND the run's backends are confirmed gone. When either could not be done the reservation STAYS (it marks the run as still owning them) and the run
# exits nonzero; a failure that already happened keeps its own status. `ok` is printed only once the cleanup succeeded.
PASSED=0
exit_cleanup() {
  local rc=$?
  if [ "$CLEANUP_FAILED" -eq 1 ]; then
    # the reservation stays: it marks the run as still owning whatever the failed cleanup could not remove
    [ "$rc" -ne 0 ] || rc=1
  elif cleanup; then
    # inside the cleanup's budget too: a stalled release costs what is left of it, never a fresh timeout; when the budget is spent the
    # reservation stays and the run exits nonzero
    cq -c "delete from public.games where id = 'SLKR$S'" >/dev/null 2>&1 || { echo "cleanup: could not release the run reservation (SLKR$S) within the cleanup budget" >&2; [ "$rc" -ne 0 ] || rc=1; }
  else
    [ "$rc" -ne 0 ] || rc=1
  fi
  [ "$rc" -ne 0 ] || [ "$PASSED" -ne 1 ] || echo "finish-scrabble-session-locks: ok"
  exit "$rc"
}
# The acquisition has its own cleanup, installed BEFORE the first INSERT: a TERM that lands after an INSERT committed but before the
# answer is read (or before the run's own exit handler exists) would otherwise leave a reservation nobody owns, which later runs skip
# for ever. It releases only a row carrying THIS attempt's owner token (never one that merely has the same id: that is another run's).
ACQ_CAND=""
ACQ_TOKEN=""
acquisition_cleanup() {
  local rc=$?
  if [ -n "$ACQ_TOKEN" ]; then
    PSQLQ_TIMEOUT=20 psqlq -c "delete from public.games where id = 'SLKR${ACQ_CAND^^}' and host_token = '$ACQ_TOKEN'" >/dev/null 2>&1 \
      || echo "WARN: could not release a possibly committed reservation SLKR${ACQ_CAND^^} (owner token $ACQ_TOKEN)" >&2
  fi
  exit "$rc"
}
trap acquisition_cleanup EXIT
for _try in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  cand="$(printf '%04x' $((RANDOM % 65536)))"
  # every attempt carries its OWN owner token (the reservation's host_token), so an attempt whose answer was lost can tell its own row
  # from another run's reservation of the same candidate
  token="tok-slkr-$cand-$$-$RANDOM$RANDOM"
  ACQ_CAND="$cand"
  ACQ_TOKEN="$token"
  # ON CONFLICT DO NOTHING returns no row when the candidate is already reserved by another run
  got="$(psqlq -c "insert into public.games (id, title, host_token, game_type, status) values ('SLKR${cand^^}', 'finish lock test reservation', '$token', 'scrabble', 'waiting') on conflict (id) do nothing returning id")" || {
    # ambiguous: the INSERT may have committed before the answer was lost; the acquisition cleanup (the exit trap) releases a row that
    # carries THIS attempt's token, so the next run does not read it as another run's reservation and skip it.
    echo "FAIL: could not reserve a run id" >&2
    exit 1
  }
  if [ -n "$got" ]; then RUN="$cand"; break; fi
  ACQ_TOKEN="" # a candidate another run holds is not ours: nothing of this attempt to release
done
[ -n "$RUN" ] || { echo "FAIL: could not reserve a free run id" >&2; exit 1; }
S="${RUN^^}" # game ids are upper-cased by the functions: the per-run suffix must already be upper case
GATE=$((100000 + 0x$RUN))
trap exit_cleanup EXIT
ACQ_TOKEN="" # the run owns the reservation now: its own exit handler (just installed) releases it
fail() { echo "FAIL: $*" >&2; exit 1; }
cleanup || { CLEANUP_FAILED=1; fail "could not clear earlier fixtures of this run id"; }
# worker outputs live in ONE temp directory that the exit handler removes (also after a failed assertion)
# a failed mktemp must stop the run HERE (an empty TMPD would send the worker outputs to /first_A ...): the exit trap releases the reservation
TMPD="$(mktemp -d)" || fail "could not create the worker output directory"
[ -n "$TMPD" ] && [ -d "$TMPD" ] || fail "could not create the worker output directory"

# Wait for a worker's psql child (bounded), then check its exit status: the backend can vanish from pg_stat_activity
# before the client has written its result, so the output file is only read after the child is reaped.
untrack() { # pid: stop tracking a reaped child
  local keep=() w
  for w in ${WORKERS[@]+"${WORKERS[@]}"}; do [ "$w" = "$1" ] || keep+=("$w"); done
  WORKERS=(${keep[@]+"${keep[@]}"})
}
reap() { # pid, description
  for _ in $(seq 1 100); do kill -0 "$1" 2>/dev/null || break; sleep 0.1; done
  kill -0 "$1" 2>/dev/null && fail "worker did not exit: $2"
  local rc=0
  wait "$1" || rc=$?
  # a reaped child's pid may be reused by an unrelated process: it must never be signalled by the exit handler
  untrack "$1"
  [ "$rc" -eq 0 ] || fail "worker failed: $2"
}
WAIT_BUDGET="${WAIT_BUDGET:-60}" # seconds for ONE wait_for (every poll and the pauses between them)
wait_for() { # description, sql returning t when satisfied
  local out deadline=$((SECONDS + WAIT_BUDGET)) rem
  while :; do
    rem=$((deadline - SECONDS))
    [ "$rem" -gt 0 ] || fail "timed out waiting for: $1"
    # a FAILED query (the database went away, a timeout) stops the wait with its own message: only a query that ran and
    # answered "not yet" is retried. Each poll is capped by what is left of the wait, so a slow database cannot stretch it.
    out="$(PSQLQ_TIMEOUT=$((rem < 60 ? rem : 60)) psqlq -c "$2")" || fail "the database query failed while waiting for: $1"
    [ "$out" = "t" ] && return 0
    sleep 0.1
  done
}
start_gate() {
  PGAPPNAME=slk-$RUN-gate psqlw -c "select pg_advisory_lock($GATE); select pg_sleep(120)" >/dev/null 2>&1 &
  GATE_PID=$!
  track "$GATE_PID"
  # THIS run's gate backend must hold the exact single-bigint key ($GATE < 2^32: classid 0, objid $GATE, objsubid 1) in
  # this database: a two-integer advisory lock of another backend with the same objid cannot satisfy the check
  wait_for "gate held" "select exists (select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and l.classid = 0 and l.objid = $GATE and l.objsubid = 1 and l.database = (select oid from pg_database where datname = current_database()) and a.datname = current_database() and a.application_name = 'slk-$RUN-gate')"
}
open_gate() {
  psqlq -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-gate'" >/dev/null
  # the next case's gate is only judged once this one has really gone (its lock is released with its backend)
  wait_for "the gate closed" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-gate')"
  # reap the local gate client (its backend was terminated, so a nonzero exit is expected) and stop tracking its PID, so the exit
  # trap can never signal an unrelated process that reused it
  for _ in $(seq 1 100); do kill -0 "$GATE_PID" 2>/dev/null || break; sleep 0.1; done
  # a client that is STILL alive at the deadline is a failure (it stays tracked, so the exit handler stops it); one that has exited
  # is reaped, and its nonzero exit (its backend was terminated) is expected
  kill -0 "$GATE_PID" 2>/dev/null && fail "the gate client did not exit after its backend was terminated"
  wait "$GATE_PID" 2>/dev/null || true
  untrack "$GATE_PID"
}

P1=00000000-0000-0000-$RUN-00000000e001
P2=00000000-0000-0000-$RUN-00000000e002
P3=00000000-0000-0000-$RUN-00000000e003
P4=00000000-0000-0000-$RUN-00000000e004
P5=00000000-0000-0000-$RUN-00000000e005
P6=00000000-0000-0000-$RUN-00000000e006
P7=00000000-0000-0000-$RUN-00000000e007
P8=00000000-0000-0000-$RUN-00000000e008
P9=00000000-0000-0000-$RUN-00000000e009
P10=00000000-0000-0000-$RUN-00000000e010
P11=00000000-0000-0000-$RUN-00000000e011
P12=00000000-0000-0000-$RUN-00000000e012
P13=00000000-0000-0000-$RUN-00000000e013
P14=00000000-0000-0000-$RUN-00000000e014

# ---- Case A: a double finish ----------------------------------------------------------------------------------
CASE=A
psqlq -1 -f - <<SQL || fail "case $CASE: fixture setup failed"
insert into public.games (id, title, host_token, game_type, status) values ('SLKA$S', 'lock test A', 'tok-slka$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P1', 'SLKA$S', 'A'), ('$P2', 'SLKA$S', 'B');
update public.games set status = 'active' where id = 'SLKA$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('SLKA$S', array['$P1'::uuid, '$P2'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('SLKA$S', '$P1', '["A"]', 10, 0), ('SLKA$S', '$P2', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'SLKA$S'") || fail "case $CASE: could not read the session version"
[ -n "$VER" ] || fail "case $CASE: fixture setup left no session"
start_gate
# each statement is its own -c, so the status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=slk-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "select public.finish_scrabble_session('SLKA$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P1\",\"score\":7}]'::jsonb)->>'status'" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the first session holds its locks" "select exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT="$TMPD/out_$CASE"
PGAPPNAME=slk-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.finish_scrabble_session('SLKA$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P1\",\"score\":999}]'::jsonb)->>'status'" >"$OUT" 2>&1 &
W2=$!
track $W2
wait_for "the second session waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'slk-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'slk-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the second session answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-second')"
reap "$W2" "case A second"
reap "$W1" "case A first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case $CASE: the FIRST session must answer 'finished', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT")" = "lost" ] || fail "case $CASE: expected the second session to answer 'lost', got '$(cat "$OUT")'"
[ "$(psqlq -c "select score from public.scrabble_player_state where game_id = 'SLKA$S' and player_id = '$P1'")" = "7" ] || fail "case A: the second call rewrote the score (or the first never wrote it)"
[ "$(psqlq -c "select status from public.games where id = 'SLKA$S'")" = "finished" ] || fail "case A: game not finished"
[ "$(psqlq -c "select (finish_bookkeeping is not null) from public.games where id = 'SLKA$S'")" = "t" ] || fail "case A: the finish owes its bookkeeping marker"
# ---- Case B: a move racing a finish ----------------------------------------------------------------------------------
CASE=B
psqlq -1 -f - <<SQL || fail "case $CASE: fixture setup failed"
insert into public.games (id, title, host_token, game_type, status) values ('SLKB$S', 'lock test B', 'tok-slkb$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P3', 'SLKB$S', 'A'), ('$P4', 'SLKB$S', 'B');
update public.games set status = 'active' where id = 'SLKB$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('SLKB$S', array['$P3'::uuid, '$P4'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('SLKB$S', '$P3', '["A"]', 10, 0), ('SLKB$S', '$P4', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'SLKB$S'") || fail "case $CASE: could not read the session version"
[ -n "$VER" ] || fail "case $CASE: fixture setup left no session"
start_gate
# each statement is its own -c, so the status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=slk-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "select public.finish_scrabble_session('SLKB$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P3\",\"score\":7}]'::jsonb)->>'status'" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the first session holds its locks" "select exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT="$TMPD/out_$CASE"
PGAPPNAME=slk-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_scrabble_move('SLKB$S', '$VER', '{}'::jsonb, '[{\"player_id\":\"$P3\",\"score\":999}]'::jsonb)->>'status'" >"$OUT" 2>&1 &
W2=$!
track $W2
wait_for "the second session waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'slk-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'slk-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the second session answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-second')"
reap "$W2" "case B second"
reap "$W1" "case B first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case $CASE: the FIRST session must answer 'finished', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT")" = "lost" ] || fail "case $CASE: expected the second session to answer 'lost', got '$(cat "$OUT")'"
[ "$(psqlq -c "select score from public.scrabble_player_state where game_id = 'SLKB$S' and player_id = '$P3'")" = "7" ] || fail "case B: the published score was changed after the finish"
[ "$(psqlq -c "select (select status from public.games where id = 'SLKB$S') || '/' || (select phase from public.scrabble_sessions where game_id = 'SLKB$S')")" = "finished/finished" ] || fail "case B: the finish did not publish the round (game and session finished)"
# ---- Case C: two moves claiming one version ----------------------------------------------------------------------------------
CASE=C
psqlq -1 -f - <<SQL || fail "case $CASE: fixture setup failed"
insert into public.games (id, title, host_token, game_type, status) values ('SLKC$S', 'lock test C', 'tok-slkc$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P5', 'SLKC$S', 'A'), ('$P6', 'SLKC$S', 'B');
update public.games set status = 'active' where id = 'SLKC$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('SLKC$S', array['$P5'::uuid, '$P6'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('SLKC$S', '$P5', '["A"]', 10, 0), ('SLKC$S', '$P6', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'SLKC$S'") || fail "case $CASE: could not read the session version"
[ -n "$VER" ] || fail "case $CASE: fixture setup left no session"
start_gate
# each statement is its own -c, so the status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=slk-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "select public.apply_scrabble_move('SLKC$S', '$VER', '{\"status_message\":\"first\"}'::jsonb, '[{\"player_id\":\"$P5\",\"score\":31}]'::jsonb)->>'status'" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the first session holds its locks" "select exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT="$TMPD/out_$CASE"
PGAPPNAME=slk-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_scrabble_move('SLKC$S', '$VER', '{\"status_message\":\"second\"}'::jsonb, '[{\"player_id\":\"$P5\",\"score\":999}]'::jsonb)->>'status'" >"$OUT" 2>&1 &
W2=$!
track $W2
wait_for "the second session waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'slk-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'slk-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the second session answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-second')"
reap "$W2" "case C second"
reap "$W1" "case C first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "applied" ] || fail "case $CASE: the FIRST session must answer 'applied', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT")" = "lost" ] || fail "case $CASE: expected the second session to answer 'lost', got '$(cat "$OUT")'"
[ "$(psqlq -c "select score || '/' || (select status_message from public.scrabble_sessions where game_id = 'SLKC$S') from public.scrabble_player_state where game_id = 'SLKC$S' and player_id = '$P5'")" = "31/first" ] || fail "case C: the losing move's write landed (or the winning one did not)"
# ---- Case D: a finish racing a move that claimed the version first ----------------------------------------------------------------------------------
CASE=D
psqlq -1 -f - <<SQL || fail "case $CASE: fixture setup failed"
insert into public.games (id, title, host_token, game_type, status) values ('SLKD$S', 'lock test D', 'tok-slkd$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P7', 'SLKD$S', 'A'), ('$P8', 'SLKD$S', 'B');
update public.games set status = 'active' where id = 'SLKD$S';
insert into public.scrabble_sessions (game_id, turn_order, phase, bag) values ('SLKD$S', array['$P7'::uuid, '$P8'::uuid], 'playing', '["Z"]');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('SLKD$S', '$P7', '["A"]', 10, 0), ('SLKD$S', '$P8', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'SLKD$S'") || fail "case $CASE: could not read the session version"
[ -n "$VER" ] || fail "case $CASE: fixture setup left no session"
start_gate
# each statement is its own -c, so the status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=slk-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "select public.apply_scrabble_move('SLKD$S', '$VER', '{\"current_turn_index\":1,\"bag\":[\"A\"]}'::jsonb, '[{\"player_id\":\"$P7\",\"score\":31,\"rack\":[\"Z\"]}]'::jsonb)->>'status'" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the first session holds its locks" "select exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT="$TMPD/out_$CASE"
PGAPPNAME=slk-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.finish_scrabble_session('SLKD$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P8\",\"score\":999}]'::jsonb)->>'status'" >"$OUT" 2>&1 &
W2=$!
track $W2
wait_for "the second session waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'slk-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'slk-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the second session answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-second')"
reap "$W2" "case D second"
reap "$W1" "case D first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "applied" ] || fail "case $CASE: the FIRST session must answer 'applied', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT")" = "lost" ] || fail "case $CASE: expected the second session to answer 'lost', got '$(cat "$OUT")'"
[ "$(psqlq -c "select (select score from public.scrabble_player_state where game_id = 'SLKD$S' and player_id = '$P7') || '/' || (select current_turn_index from public.scrabble_sessions where game_id = 'SLKD$S') || '/' || (select phase from public.scrabble_sessions where game_id = 'SLKD$S') || '/' || (select status from public.games where id = 'SLKD$S') || '/' || (select rack::text from public.scrabble_player_state where game_id = 'SLKD$S' and player_id = '$P7') || '/' || (select bag::text from public.scrabble_sessions where game_id = 'SLKD$S')")" = '31/1/playing/active/["Z"]/["A"]' ] || fail "case D: the move (score, turn, its rack write and its bag) is not visible together, or the lost finish published something"
# ---- Case F: a finish racing a session-only writer ----------------------------------------------------------------------------------
CASE=F
psqlq -1 -f - <<SQL || fail "case $CASE: fixture setup failed"
insert into public.games (id, title, host_token, game_type, status) values ('SLKF$S', 'lock test F', 'tok-slkf$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P11', 'SLKF$S', 'A'), ('$P12', 'SLKF$S', 'B');
update public.games set status = 'active' where id = 'SLKF$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('SLKF$S', array['$P11'::uuid, '$P12'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('SLKF$S', '$P11', '["A"]', 10, 0), ('SLKF$S', '$P12', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'SLKF$S'") || fail "case $CASE: could not read the session version"
[ -n "$VER" ] || fail "case $CASE: fixture setup left no session"
start_gate
# each statement is its own -c, so the status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=slk-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "update public.scrabble_sessions set status_message = 'leaving' where game_id = 'SLKF$S' returning 'updated'" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the first session holds its locks" "select exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT="$TMPD/out_$CASE"
PGAPPNAME=slk-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.finish_scrabble_session('SLKF$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P11\",\"score\":999}]'::jsonb)->>'status'" >"$OUT" 2>&1 &
W2=$!
track $W2
wait_for "the second session waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'slk-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'slk-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the second session answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-second')"
reap "$W2" "case F second"
reap "$W1" "case F first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "updated" ] || fail "case $CASE: the FIRST session must answer 'updated', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT")" = "lost" ] || fail "case $CASE: expected the second session to answer 'lost', got '$(cat "$OUT")'"
[ "$(psqlq -c "select (select phase from public.scrabble_sessions where game_id = 'SLKF$S') || '/' || (select status from public.games where id = 'SLKF$S') || '/' || (select score from public.scrabble_player_state where game_id = 'SLKF$S' and player_id = '$P11')")" = "playing/active/10" ] || fail "case F: the finish published over the writer that claimed the version first"

# ---- Case G: a move racing a session-only writer ----------------------------------------------------------------------------------
CASE=G
psqlq -1 -f - <<SQL || fail "case $CASE: fixture setup failed"
insert into public.games (id, title, host_token, game_type, status) values ('SLKG$S', 'lock test G', 'tok-slkg$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P13', 'SLKG$S', 'A'), ('$P14', 'SLKG$S', 'B');
update public.games set status = 'active' where id = 'SLKG$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('SLKG$S', array['$P13'::uuid, '$P14'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('SLKG$S', '$P13', '["A"]', 10, 0), ('SLKG$S', '$P14', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'SLKG$S'") || fail "case $CASE: could not read the session version"
[ -n "$VER" ] || fail "case $CASE: fixture setup left no session"
start_gate
# each statement is its own -c, so the status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=slk-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "update public.scrabble_sessions set status_message = 'leaving' where game_id = 'SLKG$S' returning 'updated'" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the first session holds its locks" "select exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT="$TMPD/out_$CASE"
PGAPPNAME=slk-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_scrabble_move('SLKG$S', '$VER', '{\"status_message\":\"moved\"}'::jsonb, '[{\"player_id\":\"$P13\",\"score\":999}]'::jsonb)->>'status'" >"$OUT" 2>&1 &
W2=$!
track $W2
wait_for "the second session waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'slk-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'slk-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the second session answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-second')"
reap "$W2" "case G second"
reap "$W1" "case G first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "updated" ] || fail "case $CASE: the FIRST session must answer 'updated', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT")" = "lost" ] || fail "case $CASE: expected the second session to answer 'lost', got '$(cat "$OUT")'"
[ "$(psqlq -c "select (select status_message from public.scrabble_sessions where game_id = 'SLKG$S') || '/' || (select score from public.scrabble_player_state where game_id = 'SLKG$S' and player_id = '$P13')")" = "leaving/10" ] || fail "case G: the move was applied over the writer that claimed the version first"

# ---- Case E: Admin End racing a move -----------------------------------------------------------------------
CASE=E
psqlq -1 -f - <<SQL || fail "case $CASE: fixture setup failed"
insert into public.games (id, title, host_token, game_type, status) values ('SLKE$S', 'lock test E', 'tok-slke$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P9', 'SLKE$S', 'A'), ('$P10', 'SLKE$S', 'B');
update public.games set status = 'active' where id = 'SLKE$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('SLKE$S', array['$P9'::uuid, '$P10'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('SLKE$S', '$P9', '["A"]', 10, 0), ('SLKE$S', '$P10', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'SLKE$S'") || fail "case $CASE: could not read the session version"
[ -n "$VER" ] || fail "case $CASE: fixture setup left no session"
start_gate
# the first session ends the game (the games row lock held until the gate opens); the move claims the version read before
PGAPPNAME=slk-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; update public.games set status = 'finished', finished_at = now() where id = 'SLKE$S'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the first session holds its locks" "select exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT="$TMPD/out_$CASE"
PGAPPNAME=slk-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_scrabble_move('SLKE$S', '$VER', '{}'::jsonb, '[{\"player_id\":\"$P9\",\"score\":999}]'::jsonb)->>'status'" >"$OUT" 2>&1 &
W2=$!
track $W2
wait_for "the second session waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'slk-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'slk-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the move answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'slk-$RUN-$CASE-second')"
reap "$W2" "case E move"
reap "$W1" "case E first backend"
[ "$(cat "$OUT")" = "lost" ] || fail "case E: expected the move to be 'lost' on an ended game, got '$(cat "$OUT")'"
[ "$(psqlq -c "select score from public.scrabble_player_state where game_id = 'SLKE$S' and player_id = '$P9'")" = "10" ] || fail "case E: a move was applied over the published result"

PASSED=1
