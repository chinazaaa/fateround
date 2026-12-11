#!/usr/bin/env bash
# Two-session regression test for the row locking in public.finish_uno_session() and public.apply_uno_move()
# (supabase/migrations/20261204000000_finish_uno_session.sql).
#
#   DB=postgresql://postgres:postgres@127.0.0.1:54322/postgres supabase/tests/finish-session-locks.sh
#
# Needs GNU `timeout` on PATH, or `gtimeout` (macOS: `brew install coreutils` provides gtimeout); the script uses whichever it
# finds and stops with an installation message, before it creates or cleans up anything, when neither exists.
#
# Case A (Uno double finish): session F1 runs finish_uno_session() and keeps its transaction open (the lock held).
# Session F2 runs the SAME finish (an identical payload, with series points) at the SAME expected version. The test
# asserts F2 is observed WAITING on F1, and that once F1 commits F2 answers `already_finished` (not a second
# `finished`), so the round's series points are added exactly once and the hand is written once.
# Case B (an expiry finish racing a rematch): a transaction that moves the game on to the next round (sessions_played + 1)
# holds the games row; an expiry finish decided about the PREVIOUS round waits on it and, once it commits, answers `lost`
# (reason `round`) from the LOCKED row: the next round's session is untouched and the game is not finished.
# Case C (a finish racing a finish with a different version): the second finisher claims an OLDER session version than the
# first one published: it waits, then answers `already_finished` (nothing re-ranked, nothing rewritten, no second award).
# Case D (a move racing a finish): apply_uno_move() takes the same games / session locks as the finish: the move waits for it and,
# once the round is published, answers `lost` and rewrites nothing.
# Case E (a finish racing a move that holds the locks): the finish decided from the version the move replaced waits for the move and
# then answers `lost` (the finish never ranks or publishes from a version a move has already replaced).
# Case F (two moves with the same version): the second waits for the first and answers `lost`; its hand write never lands.
# Case G (a move racing a game ended otherwise): a transaction ending the game (Admin End) holds the games row; a move waits on the
# GAMES lock (not only the session's) and, once it commits, answers `lost` from the locked status: nothing is written.
# Case H (a move racing a plain session write): a transaction that updates the session row (any writer that does not go through the
# functions) holds the SESSION lock; a move built from the previous version waits on it and then answers `lost`: the version is read
# from the LOCKED row, never from an earlier snapshot.
# Case I (a finish whose hand write races a delete of that hand): the finish waits on the hand row lock and, once the row is gone,
# answers `invalid` without publishing the result. Every raw writer above (B, G, H, I) runs behind the same namespace fence as the fixtures.
#
# Case L (a scoring-on finish whose series recipient's hand is being deleted): the finish takes the recipient's hand row lock, waits for a
# leave's uncommitted delete and, once it commits, answers `lost` (reason `award_recipient`): the award is never applied to a vanished seat.
#
# Case M (a finish naming the winner whose player row a leave is deleting): the finish holds the games row, the leave's DELETE holds the
# winner's player row and waits for the games row (activity trigger). The finish must not wait for the player row (a lock cycle: the lock
# manager would abort one of the two, and an aborted leave keeps its earlier hand delete): it answers `lost` (reason `player_leaving`)
# and the leave completes.
#
# Case N (a finish whose spectator target's player row a leave is deleting): the same cycle through a target that is no session reference
# and has no hand write; the finish skip-locks it and answers `lost` (reason `player_leaving`) instead of waiting, and the leave completes.
#
# Sessions are coordinated through pg_stat_activity and an advisory-lock gate, not timing. The second worker is observed
# BLOCKED BY THE FIRST WORKER'S BACKEND (pg_blocking_pids), not merely waiting on some lock, before the gate opens. Fixtures are committed
# (two sessions cannot share a transaction) and removed on exit.
set -euo pipefail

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
# Every call below is bounded by an external deadline: GNU timeout, or gtimeout (macOS coreutils without the gnubin PATH).
# Resolved before anything is created or cleaned up.
TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || true)"
if [ -z "$TIMEOUT_BIN" ]; then
  echo "FAIL: neither 'timeout' nor 'gtimeout' is on PATH (install GNU coreutils: apt-get install coreutils / brew install coreutils)" >&2
  exit 1
fi
# Every run gets its OWN application names, advisory-lock gate, fixture game ids and player ids, and its cleanup only
# touches those: a second run against the same database never terminates the first run's sessions or deletes its rows.
# The per-run namespace (RUN) is RESERVED in the database before anything is cleaned up: a background session takes the advisory
# lock (1179796556, RUN as an integer) and holds it for the whole run. A RUN that another live run already owns is never used (a
# new one is drawn; the holder's application name 'finns-RUN' is outside the 'fin-RUN-%' cleanup pattern), so the startup cleanup can never terminate that run's workers or delete its fixtures.
# The reservation lasts only as long as the holder's session (a terminated backend or a dropped connection releases the lock), so it is
# RE-VERIFIED (ns_held) at the start of every case: a run whose reservation is gone fails instead of running on fixtures another run may now own.
# The destructive cleanup (terminating the run's sessions, deleting its fixtures) is ONE transaction that first takes the advisory
# claim mutex (1179796557, RUN) and then checks the reservation, so no other run can claim the RUN between that check and the
# delete: a claim takes the mutex and the reservation lock in one statement and treats a held mutex as `taken` (see claim_expr, and the
# mutex self-check after the reservation).
# The ONE claim expression every reservation uses (and the mutex self-check below): the claim mutex first, the reservation lock only when
# the mutex was free (CASE fixes the order; a refused claim takes nothing). The mutex is held only for the statement.
claim_expr() { printf 'case when pg_try_advisory_xact_lock(1179796557, %s) then pg_try_advisory_lock(1179796556, %s) else false end' "$1" "$1"; }
NS_PID=""
NS_OUT=""
trap '[ -n "$NS_PID" ] && kill "$NS_PID" 2>/dev/null; [ -n "$NS_OUT" ] && rm -f "$NS_OUT"; true' EXIT
NS_OUT="$(mktemp)"
for _ in $(seq 1 30); do
  RUN="$(printf '%04x' $((RANDOM % 65536)))"
  : >"$NS_OUT"
  # the holder lives as long as the run (its own, longer deadline); it answers `reserved` or `taken` and exits at once when taken
  printf 'select %s as got \\gset\n\\if :got\nselect pg_backend_pid() as bp, extract(epoch from backend_start)::text as bs from pg_stat_activity where pid = pg_backend_pid() \\gset\n\\echo reserved :bp :bs\nselect pg_sleep(3000);\n\\else\n\\echo taken\n\\endif\n' "$(claim_expr "$((16#$RUN))")" |
    PGCONNECT_TIMEOUT=10 PGOPTIONS="-c statement_timeout=3100000 -c lock_timeout=30000" "$TIMEOUT_BIN" -k 5 3200 psql "$DB" -X -q -t -A -c "set application_name = 'finns-$RUN'" -f - >"$NS_OUT" 2>&1 &
  NS_PID=$!
  for _ in $(seq 1 100); do
    grep -qE '^(reserved [0-9]+ [0-9.]+|taken)$' "$NS_OUT" && break
    kill -0 "$NS_PID" 2>/dev/null || break
    sleep 0.1
  done
  if grep -qE '^reserved [0-9]+ [0-9.]+$' "$NS_OUT"; then
    # the reserving backend's identity: its pid AND start time (a replacement holder of the same RUN has another pair)
    read -r _ NS_BPID NS_BSTART <"$NS_OUT"
    break
  fi
  if ! grep -q '^taken$' "$NS_OUT"; then
    echo "FAIL: could not reserve a run namespace in the database: $(cat "$NS_OUT")" >&2
    exit 1
  fi
  wait "$NS_PID" 2>/dev/null || true
  NS_PID=""
  RUN=""
done
[ -n "$RUN" ] || { echo "FAIL: could not reserve a free run namespace (30 draws were all owned by other runs)" >&2; exit 1; }
S="$(printf '%s' "$RUN" | tr 'a-f' 'A-F')" # game ids are upper-cased by the functions: the per-run suffix must already be upper case
TMPD=""
GATE=$((100000 + 16#$RUN)) # unique per reserved RUN
# Every database call is bounded: finite connect, statement and lock timeouts, so a conflicting lock held by some other
# transaction (on startup, on exit, or in a poll) fails the call instead of hanging CI. (The gate worker and the case
# workers are separate psql processes by design: their waits are exactly what the cases observe.)
# EVERY psql call also has an EXTERNAL deadline ($TIMEOUT_BIN): a connection string that carries its own options (keyword / value form,
# percent-encoded names) could disable the server-side timeouts, but it can never make a client wait forever.
psqlq() { PGCONNECT_TIMEOUT=10 PGOPTIONS="-c statement_timeout=30000 -c lock_timeout=30000" "$TIMEOUT_BIN" -k 5 60 psql "$DB" -v ON_ERROR_STOP=1 -X -q -t -A "$@"; }
# The background clients (the gate and the case workers) are separate psql processes by design, but they are bounded too:
# a finite connect deadline, a statement / lock deadline long enough for the intended gate wait (the gate itself sleeps at
# most 120s), and their LOCAL pids are tracked so the exit handler can stop and reap them even when no backend of theirs
# ever shows up in pg_stat_activity. `exec` makes the background pid the psql process itself.
WORKERS=()
# The worker name is set IN the session (before the case SQL): an `application_name` carried by the connection URI in $DB would
# otherwise win over PGAPPNAME and the polls could never find the worker.
psqlw() { PGCONNECT_TIMEOUT=10 PGOPTIONS="-c statement_timeout=150000 -c lock_timeout=150000" exec "$TIMEOUT_BIN" -k 5 200 psql "$DB" -X -q -c "set application_name = '${PGAPPNAME:-psqlw}'" "$@"; }
track() { WORKERS+=("$1"); }

# Stale-fixture cleanup: ends this run's sessions (of THIS database only: pg_stat_activity lists the whole server) and deletes its
# fixtures. It never touches the namespace reservation, so the startup call keeps the RUN reserved for the whole run.
# The reservation is still held by this run's own holder session (session-level advisory lock 1179796556 / RUN).
# Ownership is the EXACT reserving backend (pid + start time captured when it took the lock) in THIS database, never just the
# name: a run that lost its reservation and another run that drew the same RUN both use 'finns-RUN' and the same lock key.
ns_held() { [ "$(psqlq -c "select exists (select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.classid = 1179796556 and l.objid = $((16#$RUN)) and l.objsubid = 2 and l.granted and a.pid = ${NS_BPID:-0} and extract(epoch from a.backend_start)::text = '${NS_BSTART:-}' and a.datname = current_database() and a.application_name = 'finns-$RUN')" 2>/dev/null)" = "t" ]; }
# Fixture creation is fenced against a namespace transfer: a run that lost its reservation connection (and whose RUN suffix another run has
# claimed and cleaned up meanwhile) must not insert FINL*$S rows under a suffix it no longer owns. Each fixture setup is ONE transaction that
# takes the claim mutex (held until commit, so no other run can claim or clean up this RUN between the check and the insert) and then
# re-verifies the EXACT reservation (backend pid + start time) before any insert; a lost reservation raises and nothing is created.
# The fence itself (shared by the fixture setup and EVERY raw writer below): inside the caller's transaction, the claim mutex first, then the
# exact reservation. A raw writer that stalls after reading its version and loses its reservation must not write into a replacement
# run's rows that reuse the same suffix: its transaction raises before the write.
ns_fence_sql() {
  printf 'select pg_advisory_xact_lock(1179796557, %s);\n' "$((16#$RUN))"
  printf "do \$fx\$ begin if not exists (select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.classid = 1179796556 and l.objid = $((16#$RUN)) and l.objsubid = 2 and l.granted and a.pid = ${NS_BPID:-0} and extract(epoch from a.backend_start)::text = '${NS_BSTART:-}' and a.datname = current_database() and a.application_name = 'finns-$RUN') then raise exception 'the namespace reservation is no longer held: nothing was written'; end if; end \$fx\$;\n"
}
fixture() {
  {
    printf 'begin;\n'
    ns_fence_sql
    cat
    printf '\ncommit;\n'
  } | psqlq
}
cleanup_fixtures() {
  # ONE transaction: the claim mutex first (waited for, bounded; a concurrent claim of this RUN is refused while it is held), then the ownership check, then
  # the termination and the delete. A reservation that is already gone (another run may own this RUN suffix now) raises before any
  # destructive statement. A failure is REPORTED and RETURNED (nonzero): the startup call fails the run, and the exit handler turns an
  # otherwise passing run into a failure (an earlier failure keeps its own status) so a committed fixture is never left behind silently.
  psqlq -c "do \$cleanup\$ begin
    -- a BOUNDED wait for the claim mutex: another run that is checking this suffix holds it only for its claim statement, so the wait
    -- is short, and a mutex that stays busy fails (reported below) instead of hanging the exit. The reservation is checked AFTER the
    -- wait, in this same transaction: a suffix another run owns by then still raises before any destructive statement.
    set local lock_timeout = '10s';
    perform pg_advisory_xact_lock(1179796557, $((16#$RUN)));
    if not exists (select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.classid = 1179796556 and l.objid = $((16#$RUN)) and l.objsubid = 2 and l.granted and a.pid = ${NS_BPID:-0} and extract(epoch from a.backend_start)::text = '${NS_BSTART:-}' and a.datname = current_database() and a.application_name = 'finns-$RUN') then
      raise exception 'the namespace reservation is no longer held';
    end if;
    perform pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name like 'fin-$RUN-%' and pid <> pg_backend_pid();
    delete from public.games where id in ('FINLU$S', 'FINLB$S', 'FINLC$S', 'FINLD$S', 'FINLE$S', 'FINLF$S', 'FINLG$S', 'FINLH$S', 'FINLI$S', 'FINLJ$S', 'FINLK$S', 'FINLL$S', 'FINLM$S', 'FINLN$S');
  end \$cleanup\$" >/dev/null 2>&1 || {
    echo "cleanup: the run's sessions and fixtures (FINL*$S) were left alone or could not be removed (reservation lost, mutex busy, a locked fixture row or a database error)" >&2
    return 1
  }
}
cleanup() {
  # the status the run is ending with (an earlier failure or assertion): a failed fixture cleanup must not replace it, only turn a pass into a failure
  local rc=$?
  # stop and reap every background client this run started (they may never have reached the server)
  for w in ${WORKERS[@]+"${WORKERS[@]}"}; do kill "$w" 2>/dev/null || true; done
  for w in ${WORKERS[@]+"${WORKERS[@]}"}; do wait "$w" 2>/dev/null || true; done
  # a temp-file removal failure must not skip the database cleanup and the reservation release below (set -e would exit the trap
  # here): note it, keep the earlier status, and carry on
  if [ -n "$TMPD" ]; then
    rm -rf "$TMPD" || { echo "cleanup: could not remove the temp directory $TMPD" >&2; [ "$rc" -ne 0 ] || rc=1; }
  fi
  cleanup_fixtures || { [ "$rc" -ne 0 ] || rc=1; }
  # the namespace is released LAST: until the fixtures are gone no other run can draw this RUN. The holder's backend sleeps in
  # pg_sleep(3000) and PostgreSQL does not end such a backend when its client goes away, so killing the local psql alone would leave
  # the reservation (and one connection) behind for up to 50 minutes: the exact backend (pid + start time, as the cleanup above
  # checks it) is terminated first and the advisory lock is confirmed gone before the client is reaped.
  if [ -n "$NS_PID" ] && [ -n "${NS_BPID:-}" ]; then
    psqlq -c "select pg_terminate_backend(pid) from pg_stat_activity where pid = ${NS_BPID} and extract(epoch from backend_start)::text = '${NS_BSTART:-}' and datname = current_database() and application_name = 'finns-$RUN'" >/dev/null 2>&1 ||
      { echo "cleanup: could not terminate the namespace holder backend ${NS_BPID}" >&2; [ "$rc" -ne 0 ] || rc=1; }
    gone=""
    for _ in $(seq 1 50); do
      if [ "$(psqlq -c "select count(*) from pg_locks l where l.locktype = 'advisory' and l.classid = 1179796556 and l.objid = $((16#$RUN)) and l.objsubid = 2 and l.granted" 2>/dev/null)" = "0" ]; then gone=1; break; fi
      sleep 0.1
    done
    [ -n "$gone" ] || { echo "cleanup: the namespace reservation of RUN $RUN is still held after the holder was terminated" >&2; [ "$rc" -ne 0 ] || rc=1; }
  fi
  [ -n "$NS_PID" ] && { kill "$NS_PID" 2>/dev/null || true; wait "$NS_PID" 2>/dev/null || true; }
  if [ -n "$NS_OUT" ]; then
    rm -f "$NS_OUT" || { echo "cleanup: could not remove $NS_OUT" >&2; [ "$rc" -ne 0 ] || rc=1; }
  fi
  exit "$rc"
}
trap cleanup EXIT
cleanup_fixtures || { echo "FAIL: the startup cleanup of stale fixtures failed (see above)" >&2; exit 1; }
# worker outputs live in ONE temp directory that the exit handler removes (also after a failed assertion)
TMPD="$(mktemp -d)"

fail() { echo "FAIL: $*" >&2; exit 1; }
ns_held || fail "the run namespace reservation was lost before the cases started"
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
# SQL that is true once the backend named $1 WAITS for THIS run's gate (the exact single-bigint key $GATE: classid 0, objid $GATE, objsubid 1, not
# granted). A wait on the namespace claim mutex (another invocation checking the same suffix) is also an advisory wait, so the bare wait
# event must never stand for "the writer reached the gate": the raw writer takes the mutex FIRST (ns_fence_sql) and the gate only after.
gate_waiter() {
  printf "select exists (select 1 from pg_stat_activity a join pg_locks l on l.pid = a.pid where a.datname = current_database() and a.application_name = '%s' and l.locktype = 'advisory' and not l.granted and l.classid = 0 and l.objid = $GATE and l.objsubid = 1 and l.database = (select oid from pg_database where datname = current_database()))" "$1"
}
wait_for() { # description, sql returning t when satisfied
  local out
  for _ in $(seq 1 200); do
    # a FAILED query (the database went away, a timeout) stops the wait with its own message: only a query that ran and
    # answered "not yet" is retried
    out="$(psqlq -c "$2")" || fail "the database query failed while waiting for: $1"
    [ "$out" = "t" ] && return 0
    sleep 0.1
  done
  fail "timed out waiting for: $1"
}
# A background worker reports its OWN backend (pid and start time) as its first output line, and every later check or termination of that
# worker names that exact backend: an application name alone could belong to another run that drew the same RUN after this run lost its
# namespace reservation (the claim mutex only protects the fixture cleanup).
ID_SQL="select pg_backend_pid() || ' ' || (select extract(epoch from backend_start)::text from pg_stat_activity where pid = pg_backend_pid())"
read_id() { # file, description: sets ID_PID and ID_START from the worker's first line
  ID_PID=""
  ID_START=""
  for _ in $(seq 1 100); do
    grep -qE '^[0-9]+ [0-9.]+$' "$1" 2>/dev/null && break
    sleep 0.1
  done
  grep -qE '^[0-9]+ [0-9.]+$' "$1" 2>/dev/null || fail "the $2 did not report its backend"
  read -r ID_PID ID_START < <(grep -m1 -E '^[0-9]+ [0-9.]+$' "$1")
}
backend_is() { printf "a.pid = %s and extract(epoch from a.backend_start)::text = '%s' and a.datname = current_database() and a.application_name = '%s'" "$1" "$2" "$3"; }
terminate_backend() { # pid, start, application name, description: ends exactly that backend, and fails when it is already gone
  ns_held || fail "the run namespace reservation was lost before the $4 was ended"
  [ "$(psqlq -c "select pg_terminate_backend(a.pid) from pg_stat_activity a where $(backend_is "$1" "$2" "$3")")" = "t" ] || fail "the $4 backend is gone (this run's own backend could not be ended)"
  wait_for "the $4 backend ended" "select not exists (select 1 from pg_stat_activity a where a.pid = $1 and extract(epoch from a.backend_start)::text = '$2')"
}
start_gate() {
  GATE_ID="$(mktemp "$TMPD/f.XXXXXX")"
  PGAPPNAME=fin-$RUN-gate psqlw -t -A -c "$ID_SQL" -c "select pg_advisory_lock($GATE)" -c "select pg_sleep(120)" >"$GATE_ID" 2>&1 &
  GATE_PID=$!
  track "$GATE_PID"
  read_id "$GATE_ID" gate
  GATE_BPID=$ID_PID
  GATE_BSTART=$ID_START
  # THIS run's gate backend (the exact pid and start time it reported) must hold the exact single-bigint key ($GATE < 2^32: classid 0,
  # objid $GATE, objsubid 1) in this database: a two-integer advisory lock of another backend with the same objid cannot satisfy the check
  wait_for "gate held" "select exists (select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and l.classid = 0 and l.objid = $GATE and l.objsubid = 1 and l.database = (select oid from pg_database where datname = current_database()) and $(backend_is "$GATE_BPID" "$GATE_BSTART" "fin-$RUN-gate"))"
}
open_gate() {
  # only the gate backend THIS run started (a gate of another run, or a replacement, is never ended); a gate that is already gone fails the run
  terminate_backend "$GATE_BPID" "$GATE_BSTART" "fin-$RUN-gate" gate
  rm -f "$GATE_ID"
  # reap the local gate client (its backend was terminated, so a nonzero exit is expected) and stop tracking its PID, so the exit
  # trap can never signal an unrelated process that reused it
  for _ in $(seq 1 100); do kill -0 "$GATE_PID" 2>/dev/null || break; sleep 0.1; done
  # a client that is STILL alive at the deadline is a failure (it stays tracked, so the exit handler stops it); one that has exited
  # is reaped, and its nonzero exit (its backend was terminated) is expected
  kill -0 "$GATE_PID" 2>/dev/null && fail "the gate client did not exit after its backend was terminated"
  wait "$GATE_PID" 2>/dev/null || true
  untrack "$GATE_PID"
}

P1=00000000-0000-0000-$RUN-00000000f001
P2=00000000-0000-0000-$RUN-00000000f002
P3=00000000-0000-0000-$RUN-00000000f003
P4=00000000-0000-0000-$RUN-00000000f004
P5=00000000-0000-0000-$RUN-00000000f005
P6=00000000-0000-0000-$RUN-00000000f006
P7=00000000-0000-0000-$RUN-00000000f007
P8=00000000-0000-0000-$RUN-00000000f008
P9=00000000-0000-0000-$RUN-00000000f009
P10=00000000-0000-0000-$RUN-00000000f010
P11=00000000-0000-0000-$RUN-00000000f011
P12=00000000-0000-0000-$RUN-00000000f012
P13=00000000-0000-0000-$RUN-00000000f013
P14=00000000-0000-0000-$RUN-00000000f014
P15=00000000-0000-0000-$RUN-00000000f015
P16=00000000-0000-0000-$RUN-00000000f016
P17=00000000-0000-0000-$RUN-00000000f017
P18=00000000-0000-0000-$RUN-00000000f018
P19=00000000-0000-0000-$RUN-00000000f019
P20=00000000-0000-0000-$RUN-00000000f020
P21=00000000-0000-0000-$RUN-00000000f021
P22=00000000-0000-0000-$RUN-00000000f022
P23=00000000-0000-0000-$RUN-00000000f023
P24=00000000-0000-0000-$RUN-00000000f024
P25=00000000-0000-0000-$RUN-00000000f025
P26=00000000-0000-0000-$RUN-00000000f026
P27=00000000-0000-0000-$RUN-00000000f027
P28=00000000-0000-0000-$RUN-00000000f028
P29=00000000-0000-0000-$RUN-00000000f029
P30=00000000-0000-0000-$RUN-00000000f030
P31=00000000-0000-0000-$RUN-00000000f031
P32=00000000-0000-0000-$RUN-00000000f032
P33=00000000-0000-0000-$RUN-00000000f033
P34=00000000-0000-0000-$RUN-00000000f034
P35=00000000-0000-0000-$RUN-00000000f035
P36=00000000-0000-0000-$RUN-00000000f036
P37=00000000-0000-0000-$RUN-00000000f037

# ---- Self-check: the claim mutex ------------------------------------------------------------------------------
# A claim (the statement every run uses to reserve its RUN) must be refused while the claim mutex of that RUN is held: this is what keeps
# a RUN reserved through the cleanup transaction. MX is outside the 16-bit RUN space, and derived from this run's reserved RUN, so two
# runs (different reserved RUNs) never draw the same key: a second run cannot take the mutex while the first still asserts on it.
MX=$((65536 + 16#$RUN))
MX_ID="$(mktemp "$TMPD/f.XXXXXX")"
PGAPPNAME=fin-$RUN-mutex psqlw -t -A -c "$ID_SQL" -c "select pg_advisory_lock(1179796557, $MX)" -c "select pg_sleep(60)" >"$MX_ID" 2>&1 &
MX_PID=$!
track "$MX_PID"
read_id "$MX_ID" "claim mutex holder"
MX_BPID=$ID_PID
MX_BSTART=$ID_START
wait_for "claim mutex held" "select exists (select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and l.classid = 1179796557 and l.objid = $MX and l.objsubid = 2 and $(backend_is "$MX_BPID" "$MX_BSTART" "fin-$RUN-mutex"))"
# The refused claimant STAYS CONNECTED while a second connection checks the namespace lock: a claim that took the lock and still answered
# false would release it as soon as its own connection closed, so a check made after the close could never see it.
# both files live in TMPD, which the exit trap removes (a failed assertion below exits before any explicit cleanup)
CL_OUT="$(mktemp "$TMPD/f.XXXXXX")"
CL_SQL="$(mktemp "$TMPD/f.XXXXXX")"
printf 'select %s as got \\gset\n\\echo got=:got\nselect pg_backend_pid() as bp, (select extract(epoch from backend_start)::text from pg_stat_activity where pid = pg_backend_pid()) as bs \\gset\n\\echo id=:bp :bs\nselect pg_sleep(60);\n' "$(claim_expr "$MX")" >"$CL_SQL"
PGAPPNAME=fin-$RUN-claimant psqlw -f "$CL_SQL" >"$CL_OUT" 2>&1 &
CL_PID=$!
track "$CL_PID"
for _ in $(seq 1 100); do grep -q '^got=' "$CL_OUT" && break; sleep 0.1; done
grep -q '^got=f$' "$CL_OUT" || fail "a claim succeeded while the claim mutex was held (claimant said: $(cat "$CL_OUT"))"
for _ in $(seq 1 100); do grep -q '^id=[0-9]* [0-9.]*$' "$CL_OUT" && break; sleep 0.1; done
read -r CL_BPID CL_BSTART < <(sed -n 's/^id=//p' "$CL_OUT" | head -n1)
[ -n "${CL_BPID:-}" ] || fail "the refused claimant did not report its backend"
wait_for "refused claimant still connected" "select exists (select 1 from pg_stat_activity a where $(backend_is "$CL_BPID" "$CL_BSTART" "fin-$RUN-claimant"))"
[ "$(psqlq -c "select exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.granted and l.classid = 1179796556 and l.objid = $MX and l.objsubid = 2 and l.database = (select oid from pg_database where datname = current_database()))")" = "f" ] || fail "a refused claim holds the namespace lock while connected"
terminate_backend "$CL_BPID" "$CL_BSTART" "fin-$RUN-claimant" claimant
for _ in $(seq 1 100); do kill -0 "$CL_PID" 2>/dev/null || break; sleep 0.1; done
kill -0 "$CL_PID" 2>/dev/null && fail "the claimant client did not exit after its backend was terminated"
wait "$CL_PID" 2>/dev/null || true
untrack "$CL_PID"
rm -f "$CL_OUT" "$CL_SQL"
terminate_backend "$MX_BPID" "$MX_BSTART" "fin-$RUN-mutex" "claim mutex holder"
for _ in $(seq 1 100); do kill -0 "$MX_PID" 2>/dev/null || break; sleep 0.1; done
kill -0 "$MX_PID" 2>/dev/null && fail "the mutex client did not exit after its backend was terminated"
wait "$MX_PID" 2>/dev/null || true
untrack "$MX_PID"
# the refused claim took nothing, and with the mutex free the claim goes through (and ends with its session)
[ "$(psqlq -c "select $(claim_expr "$MX")")" = "t" ] || fail "a claim was refused with the claim mutex free (a refused claim left its reservation behind)"

# ---- Self-check: the fixture fence ----------------------------------------------------------------------------
# A fixture setup under a reservation this run does not hold (a wrong backend identity stands in for a lost reservation connection whose
# RUN another run has taken over) must fail and create nothing, in the same transaction that would have inserted it.
if NS_BPID=0 fixture >/dev/null 2>&1 <<SQL; then
insert into public.games (id, title, host_token, game_type, status) values ('FINLU$S', 'fence test', 'tok-finlu$S', 'uno', 'waiting');
SQL
  fail "a fixture was created under a reservation this run does not hold"
fi
[ "$(psqlq -c "select count(*) from public.games where id = 'FINLU$S'")" = "0" ] || fail "the refused fixture left a row behind"
# The same fence in front of a RAW writer (cases B, G, H, I): under a reservation this run does not hold the writer's transaction must raise
# before its update. The target row exists here only to prove the update never ran.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLU$S', 'fence test', 'tok-finlu$S', 'uno', 'waiting');
SQL
if psqlq -c "begin; $(NS_BPID=0 ns_fence_sql) update public.games set title = 'raw write' where id = 'FINLU$S'; commit;" >/dev/null 2>&1; then
  fail "a raw writer wrote under a reservation this run does not hold"
fi
[ "$(psqlq -c "select title from public.games where id = 'FINLU$S'")" = "fence test" ] || fail "the refused raw writer changed the row"
# The DELETE of that fixture is fenced too (same transaction as the claim mutex + reservation check): an old owner that lost its reservation
# after the title check above must stop BEFORE the delete, or it would remove the FINLU fixture a replacement run reserved the same suffix for.
if psqlq -c "begin; $(NS_BPID=0 ns_fence_sql) delete from public.games where id = 'FINLU$S'; commit;" >/dev/null 2>&1; then
  fail "a raw fixture delete ran under a reservation this run does not hold"
fi
[ "$(psqlq -c "select count(*) from public.games where id = 'FINLU$S'")" = "1" ] || fail "the refused raw delete removed the fixture"
psqlq -c "begin; $(ns_fence_sql) delete from public.games where id = 'FINLU$S'; commit;" >/dev/null || fail "could not remove the raw-fence fixture"

# ---- Case A: Uno ---------------------------------------------------------------------------------------------
CASE=A
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status, uno_series_scoring, uno_series_target)
  values ('FINLU$S', 'lock test U', 'tok-finlu$S', 'uno', 'waiting', true, 1000);
insert into public.players (id, game_id, name) values ('$P1', 'FINLU$S', 'A'), ('$P2', 'FINLU$S', 'B');
update public.games set status = 'active' where id = 'FINLU$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLU$S', array['$P1'::uuid, '$P2'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLU$S', '$P1', '[{"id":"initial"}]', 0), ('FINLU$S', '$P2', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLU$S'")
# the version read above is unfenced: a reservation lost in that window could leave the workers calling the RPC with the version of a
# replacement run's fixture (the RPC carries no run identity), so the reservation is re-verified before any worker starts
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
# Same expected version and the same series award in both calls; the hand payloads differ (initial / first / second).
CALL_U="select public.finish_uno_session('FINLU$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P1\",\"cards\":[{\"id\":\"first\"}]}]'::jsonb, '{\"winner_id\":\"$P1\",\"points\":50}'::jsonb, null)->>'status'"
CALL_U2="select public.finish_uno_session('FINLU$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P1\",\"cards\":[{\"id\":\"second\"}]}]'::jsonb, '{\"winner_id\":\"$P1\",\"points\":50}'::jsonb, null)->>'status'"

start_gate
# each statement is its own -c, so the finish status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_U" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "first finisher holds its locks" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_U="$TMPD/out_U"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "$CALL_U2" >"$OUT_U" 2>&1 &
W_U=$!
track $W_U
wait_for "second finisher waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "second finisher answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_U" "case U"
reap "$W1" "case U first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case $CASE: the FIRST finisher must answer 'finished' (the second's 'already_finished' proves nothing if the first did not publish), got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_U")" = "already_finished" ] || fail "case A: expected the second finish to be 'already_finished', got '$(cat "$OUT_U")'"
[ "$(psqlq -c "select uno_series_scores->>'$P1' from public.games where id = 'FINLU$S'")" = "50" ] || fail "case A: series points were not awarded exactly once"
[ "$(psqlq -c "select status from public.games where id = 'FINLU$S'")" = "finished" ] || fail "case A: game not finished"
# the first call's hand is written (not skipped) and the second call did not rewrite it
[ "$(psqlq -c "select cards->0->>'id' from public.uno_player_hands where game_id = 'FINLU$S' and player_id = '$P1'")" = "first" ] || fail "case A: expected the FIRST call's hand to remain (skipped first write or repeated second write)"


# ---- Case B: an expiry finish racing a rematch ---------------------------------------------------------------
CASE=B
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# Session R moves the game on to the next round (a rematch: sessions_played + 1, a new session start) and keeps its transaction
# open. Session X is an expiry finish that was decided about the PREVIOUS round (it names sessions_played = 1). X must be observed
# WAITING on R and, once R commits, answer `lost` from the locked games row: the next round is not finished.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status, sessions_played, session_started_at)
  values ('FINLB$S', 'lock test B', 'tok-finlb$S', 'uno', 'waiting', 1, '2026-01-01T00:00:00Z');
insert into public.players (id, game_id, name) values ('$P3', 'FINLB$S', 'A'), ('$P4', 'FINLB$S', 'B');
update public.games set status = 'active' where id = 'FINLB$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLB$S', array['$P3'::uuid, '$P4'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLB$S', '$P3', '[{"id":"a"}]', 0), ('FINLB$S', '$P4', '[{"id":"b"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLB$S'")
# the version read above is unfenced (see case A): re-verify the reservation before any worker uses it
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) update public.games set sessions_played = 2, session_started_at = '2026-02-01T00:00:00Z' where id = 'FINLB$S'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the rematch holds the games lock" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_B="$TMPD/out_B"
# ONE finish call: status and reason are read from the SAME racing result (two calls could pass on `lost` without a reason plus a
# second call that answers `round`)
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "with r as materialized (select public.finish_uno_session('FINLB$S', '$VER', '{\"status_message\":\"expired\"}'::jsonb, '[]'::jsonb, null, null, '{\"sessions_played\":1,\"session_started_at\":\"2026-01-01T00:00:00Z\"}'::jsonb) as j) select (j->>'status') || '/' || coalesce(j->>'reason', '') from r" >"$OUT_B" 2>&1 &
W_B=$!
track $W_B
wait_for "the expiry waits on the rematch" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the expiry answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_B" "case B"
reap "$W1" "case B first backend"
[ "$(cat "$OUT_B")" = "lost/round" ] || fail "case B: expected the stale expiry to answer 'lost' (reason round), got '$(cat "$OUT_B")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLB$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLB$S')")" = "active/playing" ] || fail "case B: the stale expiry finished the next round"
# the stale finish must not have touched the next round's session at all (the version trigger bumps updated_at on ANY session update)
[ "$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLB$S'")" = "$VER" ] || fail "case B: the stale expiry changed the next round's session version"


# ---- Case C: a finish whose version is older than the published one -------------------------------------------
CASE=C
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# F publishes the round and keeps its transaction open. W claims an OLDER session version (the finish bumped it): W must wait,
# then answer `already_finished` - NOT `lost` for the stale version and NOT a second `finished` - because the locked session is
# already finished: it re-ranks nothing, rewrites no hand and awards no points.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status, uno_series_scoring, uno_series_target)
  values ('FINLC$S', 'lock test C', 'tok-finlc$S', 'uno', 'waiting', true, 1000);
insert into public.players (id, game_id, name) values ('$P5', 'FINLC$S', 'A'), ('$P6', 'FINLC$S', 'B');
update public.games set status = 'active' where id = 'FINLC$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLC$S', array['$P5'::uuid, '$P6'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLC$S', '$P5', '[{"id":"a"}]', 0), ('FINLC$S', '$P6', '[{"id":"b"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLC$S'")
# the version read above is unfenced (see case A): re-verify the reservation before any worker uses it
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
CALL_F="select public.finish_uno_session('FINLC$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P5\",\"cards\":[]}]'::jsonb, '{\"winner_id\":\"$P5\",\"points\":30}'::jsonb)->>'status'"
CALL_W="select public.finish_uno_session('FINLC$S', '$VER'::timestamptz - interval '1 second', '{\"status_message\":\"late\"}'::jsonb, '[{\"player_id\":\"$P5\",\"cards\":[{\"id\":\"zz\"}]}]'::jsonb, '{\"winner_id\":\"$P6\",\"points\":999}'::jsonb)->>'status'"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_F" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the finisher holds its locks" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_C="$TMPD/out_C"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "$CALL_W" >"$OUT_C" 2>&1 &
W_C=$!
track $W_C
wait_for "the late finisher waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the late finisher answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_C" "case C"
reap "$W1" "case C first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case C: the FIRST finisher must answer 'finished', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_C")" = "already_finished" ] || fail "case C: expected the late finish to be 'already_finished', got '$(cat "$OUT_C")'"
[ "$(psqlq -c "select uno_series_scores::text from public.games where id = 'FINLC$S'")" = "{\"$P5\": 30}" ] || fail "case C: series points are not exactly the first finisher's"
[ "$(psqlq -c "select cards::text from public.uno_player_hands where game_id = 'FINLC$S' and player_id = '$P5'")" = "[]" ] || fail "case C: the late finish rewrote the published hand"
[ "$(psqlq -c "select status_message from public.uno_sessions where game_id = 'FINLC$S'")" = "done" ] || fail "case C: the late finish rewrote the published session"

# ---- Case D: a move racing a finish -------------------------------------------------------------------------
CASE=D
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# F publishes the round and keeps its transaction open (the games and session locks held). M is a move built from the SAME version:
# it must be observed BLOCKED BY F and, once F commits, answer `lost`: the published hand is not overwritten.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLD$S', 'lock test D', 'tok-finld$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P7', 'FINLD$S', 'A'), ('$P8', 'FINLD$S', 'B');
update public.games set status = 'active' where id = 'FINLD$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLD$S', array['$P7'::uuid, '$P8'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLD$S', '$P7', '[{"id":"a"}]', 0), ('FINLD$S', '$P8', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLD$S'")
# the version read above is unfenced (see case A): re-verify the reservation before any worker uses it
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
CALL_D="select public.finish_uno_session('FINLD$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P7\",\"cards\":[]}]'::jsonb, null, null, null)->>'status'"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_D" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the finisher holds its locks" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_D="$TMPD/out_D"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_uno_move('FINLD$S', '$VER', '{\"status_message\":\"moved\"}'::jsonb, '[{\"player_id\":\"$P7\",\"cards\":[{\"id\":\"zz\"}]}]'::jsonb)->>'status'" >"$OUT_D" 2>&1 &
W_D=$!
track $W_D
wait_for "the move waits on the finish" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the move answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_D" "case D"
reap "$W1" "case D first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case D: the finisher must answer 'finished', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_D")" = "lost" ] || fail "case D: expected the move to be 'lost', got '$(cat "$OUT_D")'"
[ "$(psqlq -c "select cards::text from public.uno_player_hands where game_id = 'FINLD$S' and player_id = '$P7'")" = "[]" ] || fail "case D: the move overwrote the finished hand"
[ "$(psqlq -c "select status_message from public.uno_sessions where game_id = 'FINLD$S'")" = "done" ] || fail "case D: the move rewrote the published session"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLD$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLD$S')")" = "finished/finished" ] || fail "case D: the finish did not publish the round (game and session finished)"

# ---- Case E: a finish racing a move that holds the locks -----------------------------------------------------
CASE=E
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# M applies a move and keeps its transaction open. F is a finish decided from the version the move REPLACED (an expiry that read the
# session before the move): it must be observed BLOCKED BY M and, once M commits, answer `lost` from the locked row: nothing is ranked,
# the move's hand stays and the round is not published.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLE$S', 'lock test E', 'tok-finle$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P9', 'FINLE$S', 'A'), ('$P10', 'FINLE$S', 'B');
update public.games set status = 'active' where id = 'FINLE$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLE$S', array['$P9'::uuid, '$P10'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLE$S', '$P9', '[{"id":"a"}]', 0), ('FINLE$S', '$P10', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLE$S'")
# the version read above is unfenced (see case A): re-verify the reservation before any worker uses it
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
CALL_E="select public.apply_uno_move('FINLE$S', '$VER', '{\"status_message\":\"moved\"}'::jsonb, '[{\"player_id\":\"$P9\",\"cards\":[{\"id\":\"a\"},{\"id\":\"drawn\"}]}]'::jsonb)->>'status'"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_E" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the move holds its locks" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_E="$TMPD/out_E"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.finish_uno_session('FINLE$S', '$VER', '{\"status_message\":\"ranked from the old hands\"}'::jsonb, '[{\"player_id\":\"$P9\",\"cards\":[]}]'::jsonb)->>'status'" >"$OUT_E" 2>&1 &
W_E=$!
track $W_E
wait_for "the finish waits on the move" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the finish answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_E" "case E"
reap "$W1" "case E first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "applied" ] || fail "case E: the move must answer 'applied', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_E")" = "lost" ] || fail "case E: expected the finish decided from the replaced version to be 'lost', got '$(cat "$OUT_E")'"
[ "$(psqlq -c "select jsonb_array_length(cards) from public.uno_player_hands where game_id = 'FINLE$S' and player_id = '$P9'")" = "2" ] || fail "case E: the finish rewrote the move's hand"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLE$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLE$S') || '/' || (select status_message from public.uno_sessions where game_id = 'FINLE$S')")" = "active/playing/moved" ] || fail "case E: the stale finish published or rewrote the round"

# ---- Case F: two moves with the same version -----------------------------------------------------------------
CASE=F
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# M1 applies a move and keeps its transaction open. M2 was built from the same version: it must be observed BLOCKED BY M1 and, once M1
# commits, answer `lost`: exactly one move lands and the second move's hand write never does.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLF$S', 'lock test F', 'tok-finlf$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P11', 'FINLF$S', 'A'), ('$P12', 'FINLF$S', 'B');
update public.games set status = 'active' where id = 'FINLF$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLF$S', array['$P11'::uuid, '$P12'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLF$S', '$P11', '[{"id":"a"}]', 0), ('FINLF$S', '$P12', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLF$S'")
# the version read above is unfenced (see case A): re-verify the reservation before any worker uses it
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
CALL_F1="select public.apply_uno_move('FINLF$S', '$VER', '{\"status_message\":\"first\"}'::jsonb, '[{\"player_id\":\"$P11\",\"cards\":[{\"id\":\"first\"}]}]'::jsonb)->>'status'"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_F1" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the first move holds its locks" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_F="$TMPD/out_F"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_uno_move('FINLF$S', '$VER', '{\"status_message\":\"second\"}'::jsonb, '[{\"player_id\":\"$P11\",\"cards\":[{\"id\":\"second\"}]},{\"player_id\":\"$P12\",\"cards\":[]}]'::jsonb)->>'status'" >"$OUT_F" 2>&1 &
W_F=$!
track $W_F
wait_for "the second move waits on the first" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the second move answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_F" "case F"
reap "$W1" "case F first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "applied" ] || fail "case F: the first move must answer 'applied', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_F")" = "lost" ] || fail "case F: expected the second move to be 'lost', got '$(cat "$OUT_F")'"
[ "$(psqlq -c "select (select status_message from public.uno_sessions where game_id = 'FINLF$S') || '/' || (select cards->0->>'id' from public.uno_player_hands where game_id = 'FINLF$S' and player_id = '$P11') || '/' || (select jsonb_array_length(cards) from public.uno_player_hands where game_id = 'FINLF$S' and player_id = '$P12')")" = "first/first/1" ] || fail "case F: exactly the first move must have landed (session, hand A) and the second move's hand B write must not"

# ---- Case G: a move racing a game ended otherwise (Admin End) ------------------------------------------------
CASE=G
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# A ends the game (status finished, the session row untouched and still `playing`) and keeps its transaction open: only the GAMES row is
# locked. M is a move from the session's current version: it must be observed BLOCKED BY A (the move takes the games lock first) and, once
# A commits, answer `lost` from the locked status. A move that read the games row without locking it would apply to the ended game.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLG$S', 'lock test G', 'tok-finlg$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P13', 'FINLG$S', 'A'), ('$P14', 'FINLG$S', 'B');
update public.games set status = 'active' where id = 'FINLG$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLG$S', array['$P13'::uuid, '$P14'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLG$S', '$P13', '[{"id":"a"}]', 0), ('FINLG$S', '$P14', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLG$S'")
# the version read above is unfenced (see case A): re-verify the reservation before any worker uses it
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) update public.games set status = 'finished', finished_at = now() where id = 'FINLG$S'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the game ender holds the games lock" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_G="$TMPD/out_G"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_uno_move('FINLG$S', '$VER', '{\"status_message\":\"late\"}'::jsonb, '[{\"player_id\":\"$P13\",\"cards\":[{\"id\":\"zz\"}]}]'::jsonb)->>'status'" >"$OUT_G" 2>&1 &
W_G=$!
track $W_G
wait_for "the move waits on the games lock" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the move answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_G" "case G"
reap "$W1" "case G first backend"
[ "$(cat "$OUT_G")" = "lost" ] || fail "case G: expected the move on the ended game to be 'lost', got '$(cat "$OUT_G")'"
[ "$(psqlq -c "select (select coalesce(status_message, '-') from public.uno_sessions where game_id = 'FINLG$S') || '/' || (select cards->0->>'id' || '#' || jsonb_array_length(cards) from public.uno_player_hands where game_id = 'FINLG$S' and player_id = '$P13') || '/' || (select updated_at = '$VER' from public.uno_sessions where game_id = 'FINLG$S')")" = "-/a#1/true" ] || fail "case G: the move wrote to a game that was ended"

# ---- Case H: a move racing a plain session write -------------------------------------------------------------
CASE=H
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLH$S', 'lock test H', 'tok-finlh$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P15', 'FINLH$S', 'A'), ('$P16', 'FINLH$S', 'B');
update public.games set status = 'active' where id = 'FINLH$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLH$S', array['$P15'::uuid, '$P16'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLH$S', '$P15', '[{"id":"a"}]', 0), ('FINLH$S', '$P16', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLH$S'")
# the version read above is unfenced (see case A): re-verify the reservation before any worker uses it
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) update public.uno_sessions set status_message = 'other writer' where game_id = 'FINLH$S'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the other writer holds the session row" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_H="$TMPD/out_H"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_uno_move('FINLH$S', '$VER', '{\"status_message\":\"moved\"}'::jsonb, '[{\"player_id\":\"$P15\",\"cards\":[{\"id\":\"zz\"}]}]'::jsonb)->>'status'" >"$OUT_H" 2>&1 &
W_H=$!
track $W_H
wait_for "the move waits on the session row" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the move answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_H" "case H"
reap "$W1" "case H first backend"
[ "$(cat "$OUT_H")" = "lost" ] || fail "case H: expected the move built from the replaced version to be 'lost', got '$(cat "$OUT_H")'"
[ "$(psqlq -c "select (select status_message from public.uno_sessions where game_id = 'FINLH$S') || '/' || (select cards->0->>'id' || '#' || jsonb_array_length(cards) from public.uno_player_hands where game_id = 'FINLH$S' and player_id = '$P15')")" = "other writer/a#1" ] || fail "case H: the stale move overwrote the other writer's session or wrote a hand"

# ---- Case I: a finish whose draw writes a hand racing a leave that deletes that hand --------------------------
CASE=I
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# D deletes the penalised seat's hand row (a leave's cleanup: the session version does not move) and keeps its transaction open. F is a
# finish whose draw spends the last cards on that seat's missed-UNO penalty (a CARDS write for it). F's up-front validation can pass
# while D is uncommitted; F must WAIT on the hand row (locked, as apply_uno_move locks it) and, once D commits, answer `invalid`: the
# result is not published and the game stays active (an UPDATE of zero rows would otherwise report `finished`).
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLI$S', 'lock test I', 'tok-finli$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P26', 'FINLI$S', 'A'), ('$P27', 'FINLI$S', 'B');
update public.games set status = 'active' where id = 'FINLI$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLI$S', array['$P26'::uuid, '$P27'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLI$S', '$P26', '[{"id":"a"}]', 0), ('FINLI$S', '$P27', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLI$S'")
# the version read above is unfenced (see case A): re-verify the reservation before any worker uses it
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) delete from public.uno_player_hands where game_id = 'FINLI$S' and player_id = '$P27'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the leave holds the hand row" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_I="$TMPD/out_I"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.finish_uno_session('FINLI$S', '$VER', '{\"status_message\":\"drawn\"}'::jsonb, '[{\"player_id\":\"$P27\",\"cards\":[{\"id\":\"pen\"}]}]'::jsonb)->>'status'" >"$OUT_I" 2>&1 &
W_I=$!
track $W_I
wait_for "the finish waits on the hand row" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the finish answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_I" "case I"
reap "$W1" "case I first backend"
[ "$(cat "$OUT_I")" = "invalid" ] || fail "case I: expected the finish whose hand write lost its row to be 'invalid', got '$(cat "$OUT_I")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLI$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLI$S') || '/' || (select updated_at = '$VER' from public.uno_sessions where game_id = 'FINLI$S')")" = "active/playing/true" ] || fail "case I: the finish published a result although its hand write had no row"

# ---- Case J: a turn handoff racing a leave that deletes the next seat's hand -------------------------------------
CASE=J
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# D deletes B's hand row (a leave's cleanup: the session version does not move) and keeps its transaction open. M is a pass from A to B: it
# writes no hand, so nothing but the handoff check's lock on B's hand can make it wait for D. M must be observed BLOCKED BY D and, once D
# commits, answer `invalid` (B holds no hand any more): the turn is not published to a seat that cannot act.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLJ$S', 'lock test J', 'tok-finlj$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P28', 'FINLJ$S', 'A'), ('$P29', 'FINLJ$S', 'B');
update public.games set status = 'active' where id = 'FINLJ$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLJ$S', array['$P28'::uuid, '$P29'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLJ$S', '$P28', '[{"id":"a"}]', 0), ('FINLJ$S', '$P29', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLJ$S'")
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) delete from public.uno_player_hands where game_id = 'FINLJ$S' and player_id = '$P29'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the leave holds the hand row" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_J="$TMPD/out_J"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_uno_move('FINLJ$S', '$VER', '{\"current_turn_index\":1}'::jsonb, '[]'::jsonb)->>'status'" >"$OUT_J" 2>&1 &
W_J=$!
track $W_J
wait_for "the handoff waits on the next seat's hand row" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the handoff answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_J" "case J"
reap "$W1" "case J first backend"
[ "$(cat "$OUT_J")" = "invalid" ] || fail "case J: expected the handoff to a seat whose hand was deleted to be 'invalid', got '$(cat "$OUT_J")'"
[ "$(psqlq -c "select (select current_turn_index from public.uno_sessions where game_id = 'FINLJ$S') || '/' || (select updated_at = '$VER' from public.uno_sessions where game_id = 'FINLJ$S')")" = "0/true" ] || fail "case J: the turn was handed to a seat with no hand"

# ---- Case K: the standalone UNO call's optional stats write meets a busy hand row ----------------------------------
CASE=K
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# W holds a lock on B's hand row. M is the standalone UNO call (best-effort stats credit for B, a session patch that records the call):
# it must NOT wait for the row (a wait that reaches statement_timeout aborts the whole call): with a 3s statement timeout it answers
# `applied`, the call is recorded and the busy row's counters are left alone.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLK$S', 'lock test K', 'tok-finlk$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P30', 'FINLK$S', 'A'), ('$P31', 'FINLK$S', 'B');
update public.games set status = 'active' where id = 'FINLK$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLK$S', array['$P30'::uuid, '$P31'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLK$S', '$P30', '[{"id":"a"}]', 0), ('FINLK$S', '$P31', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLK$S'")
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) update public.uno_player_hands set player_order = player_order where game_id = 'FINLK$S' and player_id = '$P31'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the writer holds the hand row" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_K="$TMPD/out_K"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "set statement_timeout = '3s'" -c "select public.apply_uno_move('FINLK$S', '$VER', '{\"status_message\":\"uno called\"}'::jsonb, '[{\"player_id\":\"$P31\",\"stats\":{\"k\":1}}]'::jsonb, null, false, true)->>'status'" >"$OUT_K" 2>&1 &
W_K=$!
track $W_K
wait_for "the call answered without waiting for the busy row" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_K" "case K"
open_gate
reap "$W1" "case K first backend"
[ "$(grep -v -e '^SET$' -e '^WARNING' "$OUT_K")" = "applied" ] || fail "case K: expected the call to be 'applied' despite the busy stats row, got '$(cat "$OUT_K")'"
[ "$(psqlq -c "select (select status_message from public.uno_sessions where game_id = 'FINLK$S') || '/' || (select stats::text from public.uno_player_hands where game_id = 'FINLK$S' and player_id = '$P31')")" = 'uno called/{}' ] || fail "case K: the call was not recorded, or the busy row's counters were written"

# ---- Case L: a scoring-on finish whose series recipient's hand is deleted by a leave -----------------------------
CASE=L
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# D deletes the series recipient's hand row (a leave's cleanup: the session version does not move) and keeps its transaction open. F is
# a finish that awards that seat series points with scoring ON: it must LOCK the recipient's hand, so it WAITS on D and, once D commits,
# answers `lost` (a stale ranking, not an award to a seat with no hand). Without the lock F would pass the check at once.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status, uno_series_scoring, uno_series_target)
  values ('FINLL$S', 'lock test L', 'tok-finll$S', 'uno', 'waiting', true, 1000);
insert into public.players (id, game_id, name) values ('$P32', 'FINLL$S', 'A'), ('$P33', 'FINLL$S', 'B');
update public.games set status = 'active' where id = 'FINLL$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLL$S', array['$P32'::uuid, '$P33'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLL$S', '$P32', '[{"id":"a"}]', 0), ('FINLL$S', '$P33', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLL$S'")
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) delete from public.uno_player_hands where game_id = 'FINLL$S' and player_id = '$P33'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the leave holds the recipient's hand row" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_L="$TMPD/out_L"
# ONE finish call: status and reason are read from the SAME result (`lost/round` would mean a different stale-round answer, which the
# expiry route handles differently from a stale ranking)
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "with r as materialized (select public.finish_uno_session('FINLL$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[]'::jsonb, '{\"winner_id\":\"$P33\",\"points\":50}'::jsonb) as j) select (j->>'status') || '/' || coalesce(j->>'reason', '') from r" >"$OUT_L" 2>&1 &
W_L=$!
track $W_L
wait_for "the finish waits on the recipient's hand row" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the finish answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_L" "case L"
reap "$W1" "case L first backend"
[ "$(cat "$OUT_L")" = "lost/award_recipient" ] || fail "case L: expected the award to a seat whose hand was deleted to be 'lost' (reason award_recipient), got '$(cat "$OUT_L")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLL$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLL$S') || '/' || (select uno_series_scores = '{}'::jsonb from public.games where id = 'FINLL$S')")" = "active/playing/true" ] || fail "case L: the finish published a result or an award although the recipient's hand was gone"

# ---- Case M: a finish naming a winner whose player row a leave is deleting ----------------------------------------
CASE=M
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# T (first) only LOCKS the games row (it writes nothing) so that the finish F (second) queues on the games row FIRST and the leave D
# (third) queues behind it. D is a raw writer, so it runs behind the namespace fence; T takes no fence (the fence's mutex would block D's).
# When T commits, F gets the games row, and D already holds the winner's player row (it deletes it first, then waits in the activity trigger
# for the games row). F must answer `lost`/`player_leaving` instead of waiting for D's row, and D must complete.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status, uno_series_scoring, uno_series_target)
  values ('FINLM$S', 'lock test M', 'tok-finlm$S', 'uno', 'waiting', false, 1000);
insert into public.players (id, game_id, name) values ('$P34', 'FINLM$S', 'A'), ('$P35', 'FINLM$S', 'B');
update public.games set status = 'active' where id = 'FINLM$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLM$S', array['$P34'::uuid, '$P35'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLM$S', '$P34', '[{"id":"a"}]', 0), ('FINLM$S', '$P35', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLM$S'")
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; select 1 from public.games where id = 'FINLM$S' for update; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the lock holder holds the games row" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_M="$TMPD/out_M"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "with r as materialized (select public.finish_uno_session('FINLM$S', '$VER', '{\"status_message\":\"done\",\"winner_player_id\":\"$P35\"}'::jsonb, '[]'::jsonb) as j) select (j->>'status') || '/' || coalesce(j->>'reason', '') from r" >"$OUT_M" 2>&1 &
W_M=$!
track $W_M
wait_for "the finish waits on the games row" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
PGAPPNAME=fin-$RUN-$CASE-third psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) delete from public.players where id = '$P35' and game_id = 'FINLM$S'; commit;" >/dev/null 2>&1 &
W_D=$!
track $W_D
wait_for "the leave holds the winner's player row and waits for the games row" "select exists (select 1 from pg_stat_activity d where d.datname = current_database() and d.application_name = 'fin-$RUN-$CASE-third' and d.wait_event_type = 'Lock' and pg_blocking_pids(d.pid) && array(select p.pid from pg_stat_activity p where p.datname = current_database() and p.application_name in ('fin-$RUN-$CASE-first', 'fin-$RUN-$CASE-second')))"
open_gate
wait_for "the finish answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_M" "case M"
reap "$W1" "case M first backend"
reap "$W_D" "case M leave"
[ "$(cat "$OUT_M")" = "lost/player_leaving" ] || fail "case M: expected the finish naming a leaving winner to be 'lost' (reason player_leaving), got '$(cat "$OUT_M")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLM$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLM$S') || '/' || (select count(*) from public.players where id = '$P35') || '/' || (select count(*) from public.uno_player_hands where player_id = '$P35')")" = "active/playing/0/0" ] || fail "case M: the finish published a result, or the leave did not complete"

# ---- Case N: a finish whose SPECTATOR target's player row a leave is deleting (the target is no session reference and has no hand write) ----------------------------------------
CASE=N
ns_held || fail "the run namespace reservation was lost before case ${CASE}"
# T (first) only LOCKS the games row (it writes nothing) so that the finish F (second) queues on the games row FIRST and the leave D
# (third) queues behind it. D is a raw writer, so it runs behind the namespace fence; T takes no fence (the fence's mutex would block D's).
# When T commits, F gets the games row, and D already holds the winner's player row (it deletes it first, then waits in the activity trigger
# for the games row). F must answer `lost`/`player_leaving` instead of waiting for D's row, and D must complete.
fixture <<SQL
insert into public.games (id, title, host_token, game_type, status, uno_series_scoring, uno_series_target)
  values ('FINLN$S', 'lock test N', 'tok-finln$S', 'uno', 'waiting', false, 1000);
insert into public.players (id, game_id, name) values ('$P36', 'FINLN$S', 'A'), ('$P37', 'FINLN$S', 'B');
update public.games set status = 'active' where id = 'FINLN$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLN$S', array['$P36'::uuid, '$P37'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLN$S', '$P36', '[{"id":"a"}]', 0), ('FINLN$S', '$P37', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLN$S'")
ns_held || fail "the run namespace reservation was lost before case ${CASE} started its workers"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; select 1 from public.games where id = 'FINLN$S' for update; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the lock holder holds the games row" "$(gate_waiter "fin-$RUN-$CASE-first")"
OUT_N="$TMPD/out_M"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "with r as materialized (select public.finish_uno_session('FINLN$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[]'::jsonb, null, array['$P37']::uuid[]) as j) select (j->>'status') || '/' || coalesce(j->>'reason', '') from r" >"$OUT_N" 2>&1 &
W_N=$!
track $W_N
wait_for "the finish waits on the games row" "select exists (select 1 from pg_stat_activity w where w.datname = current_database() and w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.datname = current_database() and f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
PGAPPNAME=fin-$RUN-$CASE-third psqlw -v ON_ERROR_STOP=1 -c "begin; $(ns_fence_sql) delete from public.players where id = '$P37' and game_id = 'FINLN$S'; commit;" >/dev/null 2>&1 &
W_D=$!
track $W_D
wait_for "the leave holds the winner's player row and waits for the games row" "select exists (select 1 from pg_stat_activity d where d.datname = current_database() and d.application_name = 'fin-$RUN-$CASE-third' and d.wait_event_type = 'Lock' and pg_blocking_pids(d.pid) && array(select p.pid from pg_stat_activity p where p.datname = current_database() and p.application_name in ('fin-$RUN-$CASE-first', 'fin-$RUN-$CASE-second')))"
open_gate
wait_for "the finish answered" "select not exists (select 1 from pg_stat_activity where datname = current_database() and application_name = 'fin-$RUN-$CASE-second')"
reap "$W_N" "case N"
reap "$W1" "case N first backend"
reap "$W_D" "case N leave"
[ "$(cat "$OUT_N")" = "lost/player_leaving" ] || fail "case N: expected the finish naming a leaving winner to be 'lost' (reason player_leaving), got '$(cat "$OUT_N")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLN$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLN$S') || '/' || (select count(*) from public.players where id = '$P37') || '/' || (select count(*) from public.uno_player_hands where player_id = '$P37')")" = "active/playing/0/0" ] || fail "case N: the finish published a result, or the leave did not complete"

echo "finish-session-locks: ok"
