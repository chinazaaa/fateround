#!/usr/bin/env bash
# Two-session regression test for the row locking in public.finish_uno_session()
# (supabase/migrations/20261204000000_finish_uno_session.sql).
#
#   DB=postgresql://postgres:postgres@127.0.0.1:54322/postgres supabase/tests/finish-session-locks.sh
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
# Every run gets its OWN application names, advisory-lock gate, fixture game ids and player ids, and its cleanup only
# touches those: a second run against the same database never terminates the first run's sessions or deletes its rows.
RUN="$(printf '%04x' $((RANDOM % 65536)))"
S="$(printf '%s' "$RUN" | tr 'a-f' 'A-F')" # game ids are upper-cased by the functions: the per-run suffix must already be upper case
TMPD=""
GATE=$((100000 + RANDOM))
# Every database call is bounded: finite connect, statement and lock timeouts, so a conflicting lock held by some other
# transaction (on startup, on exit, or in a poll) fails the call instead of hanging CI. (The gate worker and the case
# workers are separate psql processes by design: their waits are exactly what the cases observe.)
# EVERY psql call also has an EXTERNAL deadline (timeout): a connection string that carries its own options (keyword / value form,
# percent-encoded names) could disable the server-side timeouts, but it can never make a client wait forever.
psqlq() { PGCONNECT_TIMEOUT=10 PGOPTIONS="-c statement_timeout=30000 -c lock_timeout=30000" timeout -k 5 60 psql "$DB" -v ON_ERROR_STOP=1 -X -q -t -A "$@"; }
# The background clients (the gate and the case workers) are separate psql processes by design, but they are bounded too:
# a finite connect deadline, a statement / lock deadline long enough for the intended gate wait (the gate itself sleeps at
# most 120s), and their LOCAL pids are tracked so the exit handler can stop and reap them even when no backend of theirs
# ever shows up in pg_stat_activity. `exec` makes the background pid the psql process itself.
WORKERS=()
# The worker name is set IN the session (before the case SQL): an `application_name` carried by the connection URI in $DB would
# otherwise win over PGAPPNAME and the polls could never find the worker.
psqlw() { PGCONNECT_TIMEOUT=10 PGOPTIONS="-c statement_timeout=150000 -c lock_timeout=150000" exec timeout -k 5 200 psql "$DB" -X -q -c "set application_name = '${PGAPPNAME:-psqlw}'" "$@"; }
track() { WORKERS+=("$1"); }

cleanup() {
  # stop and reap every background client this run started (they may never have reached the server)
  for w in ${WORKERS[@]+"${WORKERS[@]}"}; do kill "$w" 2>/dev/null || true; done
  for w in ${WORKERS[@]+"${WORKERS[@]}"}; do wait "$w" 2>/dev/null || true; done
  [ -n "$TMPD" ] && rm -rf "$TMPD"
  # cleanup failures are REPORTED but never change the exit status of the run (the original failure, if any, stays)
  psqlq -c "select pg_terminate_backend(pid) from pg_stat_activity where application_name like 'fin-$RUN-%' and pid <> pg_backend_pid()" >/dev/null 2>&1 || echo "cleanup: could not terminate the run's sessions" >&2
  psqlq -c "delete from public.games where id in ('FINLU$S', 'FINLB$S', 'FINLC$S')" >/dev/null 2>&1 || echo "cleanup: could not delete the run's fixtures (FINL*$S)" >&2
  return 0
}
trap cleanup EXIT
cleanup
# worker outputs live in ONE temp directory that the exit handler removes (also after a failed assertion)
TMPD="$(mktemp -d)"

fail() { echo "FAIL: $*" >&2; exit 1; }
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
start_gate() {
  PGAPPNAME=fin-$RUN-gate psqlw -c "select pg_advisory_lock($GATE); select pg_sleep(120)" >/dev/null 2>&1 &
  GATE_PID=$!
  track "$GATE_PID"
  # THIS run's gate backend must hold the exact single-bigint key ($GATE < 2^32: classid 0, objid $GATE, objsubid 1) in
  # this database: a two-integer advisory lock of another backend with the same objid cannot satisfy the check
  wait_for "gate held" "select exists (select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and l.classid = 0 and l.objid = $GATE and l.objsubid = 1 and l.database = (select oid from pg_database where datname = current_database()) and a.application_name = 'fin-$RUN-gate')"
}
open_gate() {
  psqlq -c "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'fin-$RUN-gate'" >/dev/null
  # the next case's gate is only judged once this one has really gone (its lock is released with its backend)
  wait_for "the gate closed" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-gate')"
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

# ---- Case A: Uno ---------------------------------------------------------------------------------------------
CASE=A
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status, uno_series_scoring, uno_series_target)
  values ('FINLU$S', 'lock test U', 'tok-finlu$S', 'uno', 'waiting', true, 1000);
insert into public.players (id, game_id, name) values ('$P1', 'FINLU$S', 'A'), ('$P2', 'FINLU$S', 'B');
update public.games set status = 'active' where id = 'FINLU$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLU$S', array['$P1'::uuid, '$P2'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLU$S', '$P1', '[{"id":"initial"}]', 0), ('FINLU$S', '$P2', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLU$S'")
# Same expected version and the same series award in both calls; the hand payloads differ (initial / first / second).
CALL_U="select public.finish_uno_session('FINLU$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P1\",\"cards\":[{\"id\":\"first\"}]}]'::jsonb, '{\"winner_id\":\"$P1\",\"points\":50}'::jsonb, null)->>'status'"
CALL_U2="select public.finish_uno_session('FINLU$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P1\",\"cards\":[{\"id\":\"second\"}]}]'::jsonb, '{\"winner_id\":\"$P1\",\"points\":50}'::jsonb, null)->>'status'"

start_gate
# each statement is its own -c, so the finish status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_U" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "first finisher holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_U="$TMPD/out_U"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "$CALL_U2" >"$OUT_U" 2>&1 &
W_U=$!
track $W_U
wait_for "second finisher waits on the first" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "second finisher answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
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
# Session R moves the game on to the next round (a rematch: sessions_played + 1, a new session start) and keeps its transaction
# open. Session X is an expiry finish that was decided about the PREVIOUS round (it names sessions_played = 1). X must be observed
# WAITING on R and, once R commits, answer `lost` from the locked games row: the next round is not finished.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status, sessions_played, session_started_at)
  values ('FINLB$S', 'lock test B', 'tok-finlb$S', 'uno', 'waiting', 1, '2026-01-01T00:00:00Z');
insert into public.players (id, game_id, name) values ('$P3', 'FINLB$S', 'A'), ('$P4', 'FINLB$S', 'B');
update public.games set status = 'active' where id = 'FINLB$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLB$S', array['$P3'::uuid, '$P4'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLB$S', '$P3', '[{"id":"a"}]', 0), ('FINLB$S', '$P4', '[{"id":"b"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLB$S'")
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; update public.games set sessions_played = 2, session_started_at = '2026-02-01T00:00:00Z' where id = 'FINLB$S'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the rematch holds the games lock" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_B="$TMPD/out_B"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.finish_uno_session('FINLB$S', '$VER', '{\"status_message\":\"expired\"}'::jsonb, '[]'::jsonb, null, null, '{\"sessions_played\":1,\"session_started_at\":\"2026-01-01T00:00:00Z\"}'::jsonb)->>'status' || '/' || coalesce(public.finish_uno_session('FINLB$S', '$VER', '{}'::jsonb, '[]'::jsonb, null, null, '{\"sessions_played\":1}'::jsonb)->>'reason', '')" >"$OUT_B" 2>&1 &
W_B=$!
track $W_B
wait_for "the expiry waits on the rematch" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the expiry answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_B" "case B"
reap "$W1" "case B first backend"
[ "$(cat "$OUT_B")" = "lost/round" ] || fail "case B: expected the stale expiry to answer 'lost' (reason round), got '$(cat "$OUT_B")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLB$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLB$S')")" = "active/playing" ] || fail "case B: the stale expiry finished the next round"

# ---- Case C: a finish whose version is older than the published one -------------------------------------------
CASE=C
# F publishes the round and keeps its transaction open. W claims an OLDER session version (the finish bumped it): W must wait,
# then answer `already_finished` - NOT `lost` for the stale version and NOT a second `finished` - because the locked session is
# already finished: it re-ranks nothing, rewrites no hand and awards no points.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status, uno_series_scoring, uno_series_target)
  values ('FINLC$S', 'lock test C', 'tok-finlc$S', 'uno', 'waiting', true, 1000);
insert into public.players (id, game_id, name) values ('$P5', 'FINLC$S', 'A'), ('$P6', 'FINLC$S', 'B');
update public.games set status = 'active' where id = 'FINLC$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLC$S', array['$P5'::uuid, '$P6'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLC$S', '$P5', '[{"id":"a"}]', 0), ('FINLC$S', '$P6', '[{"id":"b"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLC$S'")
CALL_F="select public.finish_uno_session('FINLC$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P5\",\"cards\":[]}]'::jsonb, '{\"winner_id\":\"$P5\",\"points\":30}'::jsonb)->>'status'"
CALL_W="select public.finish_uno_session('FINLC$S', '$VER'::timestamptz - interval '1 second', '{\"status_message\":\"late\"}'::jsonb, '[{\"player_id\":\"$P5\",\"cards\":[{\"id\":\"zz\"}]}]'::jsonb, '{\"winner_id\":\"$P6\",\"points\":999}'::jsonb)->>'status'"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_F" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the finisher holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_C="$TMPD/out_C"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "$CALL_W" >"$OUT_C" 2>&1 &
W_C=$!
track $W_C
wait_for "the late finisher waits on the first" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the late finisher answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_C" "case C"
reap "$W1" "case C first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case C: the FIRST finisher must answer 'finished', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_C")" = "already_finished" ] || fail "case C: expected the late finish to be 'already_finished', got '$(cat "$OUT_C")'"
[ "$(psqlq -c "select uno_series_scores::text from public.games where id = 'FINLC$S'")" = "{\"$P5\": 30}" ] || fail "case C: series points are not exactly the first finisher's"
[ "$(psqlq -c "select cards::text from public.uno_player_hands where game_id = 'FINLC$S' and player_id = '$P5'")" = "[]" ] || fail "case C: the late finish rewrote the published hand"
[ "$(psqlq -c "select status_message from public.uno_sessions where game_id = 'FINLC$S'")" = "done" ] || fail "case C: the late finish rewrote the published session"

echo "finish-session-locks: ok"
