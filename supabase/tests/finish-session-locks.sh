#!/usr/bin/env bash
# Two-session regression test for the row locking in public.finish_uno_session() and public.finish_scrabble_session()
# (supabase/migrations/20261204000000_finish_uno_session.sql, 20261204100000_finish_scrabble_session.sql).
#
#   DB=postgresql://postgres:postgres@127.0.0.1:54322/postgres supabase/tests/finish-session-locks.sh
#
# Case A (Uno double finish): session F1 runs finish_uno_session() and keeps its transaction open (the lock held).
# Session F2 runs the SAME finish (an identical payload, with series points) at the SAME expected version. The test
# asserts F2 is observed WAITING on F1, and that once F1 commits F2 answers `already_finished` (not a second
# `finished`), so the round's series points are added exactly once and the hand is written once.
# Case B (Scrabble double finish): the same shape; the scores are written once and F2 is `already_finished`.
# Case G (two overlapping UNO starts): the second answers `not_waiting`; the first start's deal and activation stand.
# Case H (a join racing a start): the late seat is refused (UF409), no seat without a hand exists.
# Case I (a Play Again spectator reset racing a start): the reset answers `conflict` and writes nothing.
# Case Q (a delayed Play Again wipe racing the Play Again that took its claim over): the wipe waits on the games lock, then refuses on
# the locked row (`changed`): the rounds a newer round wrote survive.
# Case P (a Play Again clear racing a finish that owes its bookkeeping): the clear waits on the games lock, then refuses on the locked row.
# Case K (a Scrabble start racing a bookkeeping marker): a start that WAITS on the games lock decides on the locked row, so a marker
# that became owed meanwhile refuses it (`bookkeeping_pending`) and the finished round's score rows are not replaced.
# Case R (a stale Scrabble start racing a start that ran and finished the round): the stale start finds the game no longer
# waiting (`not_waiting`) and the finished round's score rows survive.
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
S="${RUN^^}" # game ids are upper-cased by the functions: the per-run suffix must already be upper case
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
  psqlq -c "delete from public.games where id in ('FINLU$S', 'FINLS$S', 'FINLM$S', 'FINLV$S', 'FINLD$S', 'FINLF$S', 'FINLG$S', 'FINLK$S', 'FINLR$S', 'FINLH$S', 'FINLI$S', 'FINLP$S', 'FINLQ$S')" >/dev/null 2>&1 || echo "cleanup: could not delete the run's fixtures (FINL*$S)" >&2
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
CALL_U="select public.finish_uno_session('FINLU$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P1\",\"cards\":[{\"id\":\"first\"}]}]'::jsonb, '{\"winner_id\":\"$P1\",\"points\":50}'::jsonb, null, null)->>'status'"
CALL_U2="select public.finish_uno_session('FINLU$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P1\",\"cards\":[{\"id\":\"second\"}]}]'::jsonb, '{\"winner_id\":\"$P1\",\"points\":50}'::jsonb, null, null)->>'status'"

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

# ---- Case B: Scrabble ----------------------------------------------------------------------------------------
CASE=B
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLS$S', 'lock test S', 'tok-finls$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P3', 'FINLS$S', 'A'), ('$P4', 'FINLS$S', 'B');
update public.games set status = 'active' where id = 'FINLS$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('FINLS$S', array['$P3'::uuid, '$P4'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('FINLS$S', '$P3', '[]', 10, 0), ('FINLS$S', '$P4', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'FINLS$S'")
CALL_S="select public.finish_scrabble_session('FINLS$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P3\",\"score\":7},{\"player_id\":\"$P4\",\"score\":21}]'::jsonb)->>'status'"
# Same expected version; the second call carries DIFFERENT scores, so a rewrite by the second call is visible.
CALL_S2="select public.finish_scrabble_session('FINLS$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P3\",\"score\":999},{\"player_id\":\"$P4\",\"score\":998}]'::jsonb)->>'status'"

start_gate
# each statement is its own -c, so the finish status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_S" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "first finisher holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_S="$TMPD/out_S"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "$CALL_S2" >"$OUT_S" 2>&1 &
W_S=$!
track $W_S
wait_for "second finisher waits on the first" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "second finisher answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_S" "case S"
reap "$W1" "case S first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case $CASE: the FIRST finisher must answer 'finished' (the second's 'already_finished' proves nothing if the first did not publish), got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_S")" = "already_finished" ] || fail "case B: expected the second finish to be 'already_finished', got '$(cat "$OUT_S")'"
[ "$(psqlq -c "select score from public.scrabble_player_state where game_id = 'FINLS$S' and player_id = '$P3'")" = "7" ] || fail "case B: scores not written once"
[ "$(psqlq -c "select score from public.scrabble_player_state where game_id = 'FINLS$S' and player_id = '$P4'")" = "21" ] || fail "case B: the second call rewrote the scores (or the first never wrote them)"
[ "$(psqlq -c "select status from public.games where id = 'FINLS$S'")" = "finished" ] || fail "case B: game not finished"

# ---- Case C: a move racing a finish -------------------------------------------------------------------------
CASE=C
# apply_scrabble_move() takes the same session row lock as the finish. Session F runs finish_scrabble_session()
# (score 7) and keeps its transaction open; session W runs a move (score 999) claimed against the SAME version. W must
# be observed WAITING on F and, once F commits, answer `lost` (the round is finished): the published score stays 7.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLM$S', 'lock test M', 'tok-finlm$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P5', 'FINLM$S', 'A'), ('$P6', 'FINLM$S', 'B');
update public.games set status = 'active' where id = 'FINLM$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('FINLM$S', array['$P5'::uuid, '$P6'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('FINLM$S', '$P5', '[]', 10, 0), ('FINLM$S', '$P6', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'FINLM$S'")
CALL_F="select public.finish_scrabble_session('FINLM$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P5\",\"score\":7}]'::jsonb)->>'status'"
start_gate
# each statement is its own -c, so the finish status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_F" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "finisher holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_M="$TMPD/out_M"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_scrabble_move('FINLM$S', '$VER', '{}'::jsonb, '[{\"player_id\":\"$P5\",\"score\":999}]'::jsonb)->>'status'" >"$OUT_M" 2>&1 &
W_M=$!
track $W_M
wait_for "the move waits on the finish" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the move answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_M" "case M"
reap "$W1" "case M first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case $CASE: the FIRST finisher must answer 'finished' (the second's 'already_finished' proves nothing if the first did not publish), got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_M")" = "lost" ] || fail "case C: expected the move to be 'lost', got '$(cat "$OUT_M")'"
[ "$(psqlq -c "select score from public.scrabble_player_state where game_id = 'FINLM$S' and player_id = '$P5'")" = "7" ] || fail "case C: the published score was changed after the finish"
# the first RPC PUBLISHED the round (a stale move would also be `lost` if the finish had only written the score)
[ "$(psqlq -c "select (select status from public.games where id = 'FINLM$S') || '/' || (select phase from public.scrabble_sessions where game_id = 'FINLM$S')")" = "finished/finished" ] || fail "case C: the finish did not publish the round (game and session finished)"

# ---- Case D: an Uno move racing a finish ------------------------------------------------------------------------
CASE=D
# Same shape as case C for apply_uno_move(): the move waits on the finish's session lock and then answers `lost`.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLV$S', 'lock test V', 'tok-finlv$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P7', 'FINLV$S', 'A'), ('$P8', 'FINLV$S', 'B');
update public.games set status = 'active' where id = 'FINLV$S';
insert into public.uno_sessions (game_id, turn_order, phase) values ('FINLV$S', array['$P7'::uuid, '$P8'::uuid], 'playing');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLV$S', '$P7', '[{"id":"a"}]', 0), ('FINLV$S', '$P8', '[{"id":"x"}]', 1);
SQL
VER=$(psqlq -c "select updated_at from public.uno_sessions where game_id = 'FINLV$S'")
CALL_V="select public.finish_uno_session('FINLV$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P7\",\"cards\":[]}]'::jsonb, null, null, null)->>'status'"
start_gate
# each statement is its own -c, so the finish status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_V" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "uno finisher holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_V="$TMPD/out_V"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.apply_uno_move('FINLV$S', '$VER', '{}'::jsonb, '[{\"player_id\":\"$P7\",\"cards\":[{\"id\":\"zz\"}]}]'::jsonb)->>'status'" >"$OUT_V" 2>&1 &
W_V=$!
track $W_V
wait_for "the uno move waits on the finish" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the uno move answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_V" "case V"
reap "$W1" "case V first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case $CASE: the FIRST finisher must answer 'finished' (the second's 'already_finished' proves nothing if the first did not publish), got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_V")" = "lost" ] || fail "case D: expected the move to be 'lost', got '$(cat "$OUT_V")'"
[ "$(psqlq -c "select cards::text from public.uno_player_hands where game_id = 'FINLV$S' and player_id = '$P7'")" = "[]" ] || fail "case D: the move overwrote the finished hand"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLV$S') || '/' || (select phase from public.uno_sessions where game_id = 'FINLV$S')")" = "finished/finished" ] || fail "case D: the finish did not publish the round (game and session finished)"

# ---- Case E: a lobby leave racing a deal --------------------------------------------------------------------
CASE=E
# remove_scrabble_lobby_seat() takes the games row lock a start takes. Session F starts a round (start_scrabble_game: the
# deal AND the flip to `active`, one transaction) and keeps its transaction open; session W removes one of the dealt seats as
# a lobby leave. W must be observed WAITING on F and, once F commits, answer `live` (the round is now playing and lists
# the seat): NOTHING is deleted, the round keeps both seats with their player rows, in the dealt order.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLD$S', 'lock test D', 'tok-finld$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P9', 'FINLD$S', 'A'), ('$P10', 'FINLD$S', 'B');
SQL
CALL_D="select public.start_scrabble_game('FINLD$S', '{\"turn_order\":[\"$P9\",\"$P10\"],\"phase\":\"playing\",\"status_message\":\"dealt\"}'::jsonb, '[{\"player_id\":\"$P9\"},{\"player_id\":\"$P10\"}]'::jsonb)->>'status'"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; $CALL_D; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the dealer holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_D="$TMPD/out_D"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.remove_scrabble_lobby_seat('FINLD$S', '$P10')->>'status'" >"$OUT_D" 2>&1 &
W_D=$!
track $W_D
wait_for "the lobby leave waits on the deal" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the lobby leave answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_D" "case D"
reap "$W1" "case D first backend"
[ "$(cat "$OUT_D")" = "live" ] || fail "case E: expected the lobby leave to answer 'live', got '$(cat "$OUT_D")'"
[ "$(psqlq -c "select count(*) from public.players where game_id = 'FINLD$S'")" = "2" ] || fail "case E: a player row was deleted from the dealt round"
[ "$(psqlq -c "select turn_order = array['$P9'::uuid, '$P10'::uuid] from public.scrabble_sessions where game_id = 'FINLD$S'")" = "t" ] || fail "case E: the dealt turn order [P9, P10] changed (a seat was dropped or replaced)"
[ "$(psqlq -c "select status from public.games where id = 'FINLD$S'")" = "active" ] || fail "case E: the start did not activate the game in the same transaction"
[ "$(psqlq -c "select count(*) from public.scrabble_player_state where game_id = 'FINLD$S' and player_id in ('$P9', '$P10')")" = "2" ] || fail "case E: a dealt state row (incl. P10's) was deleted by the lobby leave"

# ---- Case F: a live leave racing a finish -------------------------------------------------------------------
CASE=F
# leave_scrabble_seat() claims the session under the same lock as the finish. F finishes the round and keeps its
# transaction open; W is a live leave claimed against the SAME version. W must wait and then answer `retained`: the
# published result keeps the seat AND its rows (the old shape deleted the rows after the claim, whatever happened).
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLF$S', 'lock test F', 'tok-finlf$S', 'scrabble', 'waiting');
insert into public.players (id, game_id, name) values ('$P11', 'FINLF$S', 'A'), ('$P12', 'FINLF$S', 'B');
update public.games set status = 'active' where id = 'FINLF$S';
insert into public.scrabble_sessions (game_id, turn_order, phase) values ('FINLF$S', array['$P11'::uuid, '$P12'::uuid], 'playing');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('FINLF$S', '$P11', '[]', 10, 0), ('FINLF$S', '$P12', '[]', 20, 1);
SQL
VER=$(psqlq -c "select updated_at from public.scrabble_sessions where game_id = 'FINLF$S'")
CALL_G="select public.finish_scrabble_session('FINLF$S', '$VER', '{\"status_message\":\"done\"}'::jsonb, '[{\"player_id\":\"$P11\",\"score\":7}]'::jsonb)->>'status'"
start_gate
# each statement is its own -c, so the finish status is PRINTED (the first line of the output) and judged after the worker is reaped
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "$CALL_G" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the finisher holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_F="$TMPD/out_F"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.leave_scrabble_seat('FINLF$S', '$P12', '$VER', '{\"turn_order\":[\"$P11\"],\"status_message\":\"B left\"}'::jsonb)->>'status'" >"$OUT_F" 2>&1 &
W_F=$!
track $W_F
wait_for "the live leave waits on the finish" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the live leave answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_F" "case F"
reap "$W1" "case F first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "finished" ] || fail "case $CASE: the FIRST finisher must answer 'finished' (the second's 'already_finished' proves nothing if the first did not publish), got '$(head -n1 "$TMPD/first_$CASE")'"
# the finish committed the round AND the games row: the leave checks the locked game status BEFORE the session version, so it is
# answered `retained` (never `lost`: that would make the app retry instead of reporting the retained seat)
[ "$(cat "$OUT_F")" = "retained" ] || fail "case F: expected the live leave to be 'retained', got '$(cat "$OUT_F")'"
[ "$(psqlq -c "select (select count(*) from public.players where game_id = 'FINLF$S') || '/' || (select count(*) from public.scrabble_player_state where game_id = 'FINLF$S')")" = "2/2" ] || fail "case F: the leave deleted rows of the finished round"
# the published result itself is preserved (the finish committed: game and session finished, P11's score written)
[ "$(psqlq -c "select (select status from public.games where id = 'FINLF$S') || '/' || (select phase from public.scrabble_sessions where game_id = 'FINLF$S') || '/' || (select score from public.scrabble_player_state where game_id = 'FINLF$S' and player_id = '$P11')")" = "finished/finished/7" ] || fail "case F: the published result (finished game and session, P11 score 7) was not preserved"
# the leave's patch ([P11] only) was NOT applied: the finished session keeps the exact rotation
[ "$(psqlq -c "select turn_order = array['$P11'::uuid, '$P12'::uuid] from public.scrabble_sessions where game_id = 'FINLF$S'")" = "t" ] || fail "case F: the finished session's turn order is no longer exactly [P11, P12]"

# ---- Case G: two overlapping UNO starts ---------------------------------------------------------------------------
CASE=G
# start_uno_game() deals AND activates under the games row lock. Start 1 deals and keeps its transaction open; start 2 (a
# second host tap, or a retry) is observed WAITING on it and, once start 1 commits, answers `not_waiting`: it neither
# replaces the dealt hands and session nor flips anything, and the game stays `active` with start 1's deal.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLG$S', 'lock test G', 'tok-finlg$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P13', 'FINLG$S', 'A'), ('$P14', 'FINLG$S', 'B');
SQL
START_ROW1="{\"turn_order\":[\"$P13\",\"$P14\"],\"phase\":\"playing\",\"status_message\":\"deal one\"}"
START_ROW2="{\"turn_order\":[\"$P14\",\"$P13\"],\"phase\":\"playing\",\"status_message\":\"deal two\"}"
# DISTINCT cards per start, so a second start that overwrote the hands while keeping the status text would be visible
HANDS1="[{\"player_id\":\"$P13\",\"cards\":[{\"id\":\"one-a\"}],\"player_order\":0},{\"player_id\":\"$P14\",\"cards\":[{\"id\":\"one-b\"}],\"player_order\":1}]"
HANDS2="[{\"player_id\":\"$P13\",\"cards\":[{\"id\":\"two-a\"}],\"player_order\":1},{\"player_id\":\"$P14\",\"cards\":[{\"id\":\"two-b\"}],\"player_order\":0}]"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; select public.start_uno_game('FINLG$S', '$START_ROW1'::jsonb, '$HANDS1'::jsonb)->>'status'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the first start holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_G="$TMPD/out_G"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.start_uno_game('FINLG$S', '$START_ROW2'::jsonb, '$HANDS2'::jsonb)->>'status'" >"$OUT_G" 2>&1 &
W_G=$!
track $W_G
wait_for "the second start waits on the first" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the second start answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_G" "case G"
reap "$W1" "case G first backend"
[ "$(cat "$OUT_G")" = "not_waiting" ] || fail "case G: expected the second start to answer 'not_waiting', got '$(cat "$OUT_G")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLG$S') || '/' || (select status_message from public.uno_sessions where game_id = 'FINLG$S') || '/' || (select count(*) from public.uno_sessions where game_id = 'FINLG$S') || '/' || (select count(*) from public.uno_player_hands where game_id = 'FINLG$S')")" = "active/deal one/1/2" ] || fail "case G: the first start's deal was replaced or the game is not active"
[ "$(psqlq -c "select string_agg(player_id::text || '=' || (cards->0->>'id'), ',' order by player_order) from public.uno_player_hands where game_id = 'FINLG$S'")" = "$P13=one-a,$P14=one-b" ] || fail "case G: a player's cards no longer match the first start"
[ "$(psqlq -c "select turn_order = array['$P13'::uuid, '$P14'::uuid] from public.uno_sessions where game_id = 'FINLG$S'")" = "t" ] || fail "case G: the turn order is not the first start's exact [P13, P14]"

# ---- Case K: a Scrabble start waiting while a bookkeeping marker becomes owed ---------------------------------
CASE=K
# A finished round's score rows are read by its post-finish bookkeeping. The lobby reads as `waiting` with the finished session
# and scores still in place. Session M makes the marker owed and keeps its transaction open; session S (a Start that was
# authorized BEFORE the marker) is observed WAITING on the games lock. Once M commits, S decides on the LOCKED row: it answers
# `bookkeeping_pending` and neither the session nor a single score row is replaced.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status, sessions_played) values ('FINLK$S', 'lock test K', 'tok-finlk$S', 'scrabble', 'waiting', 5);
insert into public.players (id, game_id, name) values ('$P15', 'FINLK$S', 'A'), ('$P16', 'FINLK$S', 'B');
insert into public.scrabble_sessions (game_id, turn_order, phase, status_message) values ('FINLK$S', array['$P15'::uuid, '$P16'::uuid], 'finished', 'old result');
insert into public.scrabble_player_state (game_id, player_id, rack, score, player_order) values ('FINLK$S', '$P15', '[]', 55, 0), ('FINLK$S', '$P16', '[]', 44, 1);
SQL
SROW="{\"turn_order\":[\"$P15\",\"$P16\"],\"phase\":\"playing\",\"status_message\":\"new deal\"}"
SSTATES="[{\"player_id\":\"$P15\"},{\"player_id\":\"$P16\"}]"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'FINLK$S'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the marker writer holds the games lock" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_K="$TMPD/out_K"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.start_scrabble_game('FINLK$S', '$SROW'::jsonb, '$SSTATES'::jsonb, null, true, 5)->>'status'" >"$OUT_K" 2>&1 &
W_K=$!
track $W_K
wait_for "the start waits on the marker writer" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the start answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_K" "case K"
reap "$W1" "case K first backend"
[ "$(cat "$OUT_K")" = "bookkeeping_pending" ] || fail "case K: expected the waiting start to answer 'bookkeeping_pending', got '$(cat "$OUT_K")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLK$S') || '/' || (select status_message from public.scrabble_sessions where game_id = 'FINLK$S') || '/' || (select string_agg(score::text, ',' order by player_order) from public.scrabble_player_state where game_id = 'FINLK$S')")" = "waiting/old result/55,44" ] || fail "case K: the owed round's session or score rows were replaced, or the game was activated"

# ---- Case R: a stale Scrabble start racing a start that ran and FINISHED the round ---------------------------
CASE=R
# Two Starts pass authorization for the same waiting lobby. Session F is the winner: it deals, plays the round out (the games row
# is `finished`, the marker owed, the score rows hold the result) and keeps its transaction open. Session S, the slower Start, is
# observed WAITING on the games lock. Once F commits, S answers `not_waiting`: the finished round's score rows are NOT replaced
# (the old guard read the marker BEFORE the deal and then wrote the deal, activating the room under a pending marker).
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status, sessions_played) values ('FINLR$S', 'lock test R', 'tok-finlr$S', 'scrabble', 'waiting', 2);
insert into public.players (id, game_id, name) values ('$P17', 'FINLR$S', 'A'), ('$P18', 'FINLR$S', 'B');
SQL
RROW="{\"turn_order\":[\"$P17\",\"$P18\"],\"phase\":\"playing\",\"status_message\":\"first deal\"}"
RSTATES="[{\"player_id\":\"$P17\"},{\"player_id\":\"$P18\"}]"
RFIN="update public.scrabble_sessions set phase = 'finished', status_message = 'result' where game_id = 'FINLR$S'; update public.scrabble_player_state set score = 90 where game_id = 'FINLR$S' and player_id = '$P17'; update public.games set status = 'finished', finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'FINLR$S'"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -t -A -c "begin" -c "select public.start_scrabble_game('FINLR$S', '$RROW'::jsonb, '$RSTATES'::jsonb, null, true, 2)->>'status'" -c "$RFIN" -c "select pg_advisory_xact_lock($GATE)" -c "commit" >"$TMPD/first_$CASE" 2>&1 &
W1=$!
track $W1
wait_for "the winning start holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_R="$TMPD/out_R"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.start_scrabble_game('FINLR$S', '$RROW'::jsonb, '$RSTATES'::jsonb, null, true, 2)->>'status'" >"$OUT_R" 2>&1 &
W_R=$!
track $W_R
wait_for "the stale start waits on the winner" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the stale start answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_R" "case R"
reap "$W1" "case R first backend"
[ "$(head -n1 "$TMPD/first_$CASE")" = "started" ] || fail "case R: the winning start must answer 'started', got '$(head -n1 "$TMPD/first_$CASE")'"
[ "$(cat "$OUT_R")" = "not_waiting" ] || fail "case R: expected the stale start to answer 'not_waiting', got '$(cat "$OUT_R")'"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLR$S') || '/' || (select status_message from public.scrabble_sessions where game_id = 'FINLR$S') || '/' || (select string_agg(score::text, ',' order by player_id) from public.scrabble_player_state where game_id = 'FINLR$S') || '/' || ((select finish_bookkeeping from public.games where id = 'FINLR$S') is not null)")" = "finished/result/90,0/true" ] || fail "case R: the finished round's score rows were replaced, or its marker was cleared"

# ---- Case H: a join racing a start --------------------------------------------------------------------------
CASE=H
# A join that read the lobby while it was `waiting` inserts its player row while start_uno_game holds the games lock. The
# insert (trigger) waits on the start, re-reads the status once the lock is granted and, the game being active by then, is
# REFUSED: a seat with no hand and no turn in the started round can never exist (the joiner retries on a fresh read).
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLH$S', 'lock test H', 'tok-finlh$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P19', 'FINLH$S', 'A'), ('$P20', 'FINLH$S', 'B');
SQL
START_ROW3="{\"turn_order\":[\"$P19\",\"$P20\"],\"phase\":\"playing\",\"status_message\":\"deal H\"}"
HANDS3="[{\"player_id\":\"$P19\",\"cards\":[],\"player_order\":0},{\"player_id\":\"$P20\",\"cards\":[],\"player_order\":1}]"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; select public.start_uno_game('FINLH$S', '$START_ROW3'::jsonb, '$HANDS3'::jsonb)->>'status'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the start holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_H="$TMPD/out_H"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "set client_min_messages = notice; do \$\$ begin insert into public.players (id, game_id, name, spectator) values ('$P21', 'FINLH$S', 'Late', false); raise notice 'JOIN-INSERTED'; exception when sqlstate 'UF409' then raise notice 'JOIN-REFUSED'; end \$\$" >"$OUT_H" 2>&1 &
W_H=$!
track $W_H
wait_for "the join waits on the start" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the join answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_H" "case H"
reap "$W1" "case H first backend"
grep -q JOIN-REFUSED "$OUT_H" || fail "case H: expected the late seat to be refused, got '$(cat "$OUT_H")'"
[ "$(psqlq -c "select count(*) from public.players where id = '$P21'")" = "0" ] || fail "case H: the refused seat exists"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLH$S') || '/' || (select count(*) from public.uno_player_hands where game_id = 'FINLH$S')")" = "active/2" ] || fail "case H: the start did not complete with its two hands"

# ---- Case I: a spectator reset racing a start --------------------------------------------------------------
CASE=I
# Play Again's reset_lobby_spectators() takes the games lock a start holds and re-checks the status under it. The start deals and
# activates first; the reset, observed WAITING on it, then answers `conflict` and writes NOTHING: the started round keeps its
# seated players (the old two-statement reset flagged everyone a spectator before its second statement failed).
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLI$S', 'lock test I', 'tok-finli$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P22', 'FINLI$S', 'A'), ('$P23', 'FINLI$S', 'B');
SQL
START_ROW4="{\"turn_order\":[\"$P22\",\"$P23\"],\"phase\":\"playing\",\"status_message\":\"deal I\"}"
HANDS4="[{\"player_id\":\"$P22\",\"cards\":[],\"player_order\":0},{\"player_id\":\"$P23\",\"cards\":[],\"player_order\":1}]"
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; select public.start_uno_game('FINLI$S', '$START_ROW4'::jsonb, '$HANDS4'::jsonb)->>'status'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the start holds its locks" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_I="$TMPD/out_I"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.reset_lobby_spectators('FINLI$S', array['$P22'::uuid])->>'status'" >"$OUT_I" 2>&1 &
W_I=$!
track $W_I
wait_for "the reset waits on the start" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the reset answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_I" "case I"
reap "$W1" "case I first backend"
[ "$(cat "$OUT_I")" = "conflict" ] || fail "case I: expected the reset to answer 'conflict', got '$(cat "$OUT_I")'"
[ "$(psqlq -c "select count(*) from public.players where game_id = 'FINLI$S' and spectator = true")" = "0" ] || fail "case I: the conflicting reset flagged seated players as spectators"
# both seats still exist and are seated, and the first start left the game active with its dealt rotation
[ "$(psqlq -c "select count(*) from public.players where game_id = 'FINLI$S' and spectator = false and id in ('$P22', '$P23')")" = "2" ] || fail "case I: the conflicting reset deleted or flagged a seat"
[ "$(psqlq -c "select (select status from public.games where id = 'FINLI$S') || '/' || (select array_to_string(turn_order, ',') from public.uno_sessions where game_id = 'FINLI$S')")" = "active/$P22,$P23" ] || fail "case I: the first start did not leave the game active with its dealt rotation"

# ---- Case P: a Play Again clear racing a round whose bookkeeping became owed -----------------------------
CASE=P
# clear_uno_session() decides on the locked games row, at the moment of deletion. Session 1 marks the finished round's bookkeeping as
# owed and keeps its transaction open (the row lock held); the clear, claimed against the SAME round counter and status, is observed
# WAITING on it and, once the marker commits, answers `bookkeeping_pending`: the session and both hands the bookkeeping reads survive.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLP$S', 'lock test P', 'tok-finlp$S', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$P24', 'FINLP$S', 'A'), ('$P25', 'FINLP$S', 'B');
insert into public.uno_sessions (game_id, turn_order, phase, status_message) values ('FINLP$S', array['$P24'::uuid, '$P25'::uuid], 'finished', 'result P');
insert into public.uno_player_hands (game_id, player_id, cards, player_order) values ('FINLP$S', '$P24', '[]', 0), ('FINLP$S', '$P25', '[]', 1);
update public.games set status = 'finished', sessions_played = 3 where id = 'FINLP$S';
SQL
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; update public.games set finish_bookkeeping = jsonb_build_object('finished_at', now(), 'attempts', 0) where id = 'FINLP$S'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the marker write holds the games lock" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_P="$TMPD/out_P"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.clear_uno_session('FINLP$S', 3, 'finished')->>'status'" >"$OUT_P" 2>&1 &
W_P=$!
track $W_P
wait_for "the clear waits on the marker write" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the clear answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_P" "case P"
reap "$W1" "case P first backend"
[ "$(cat "$OUT_P")" = "bookkeeping_pending" ] || fail "case P: expected the clear to answer 'bookkeeping_pending', got '$(cat "$OUT_P")'"
[ "$(psqlq -c "select (select count(*) from public.uno_sessions where game_id = 'FINLP$S') || '/' || (select count(*) from public.uno_player_hands where game_id = 'FINLP$S')")" = "1/2" ] || fail "case P: the clear deleted the session or hands of a round whose bookkeeping is owed"

# ---- Case Q: a delayed Play Again wipe racing the request that took its claim over ---------------------------------
CASE=Q
# play_again_clear_round() decides on the locked games row, at the moment of deletion. Session 1 is the SECOND Play Again: it takes the
# first one's (expired) claim over - a new round counter and a new marker - and keeps its transaction open (the row lock held). The
# first request's wipe, bound to ITS claim (counter 2, its marker), is observed WAITING on it and, once the takeover commits, answers
# `changed`: the round the newer claim's round wrote is not deleted.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('FINLQ$S', 'lock test Q', 'tok-finlq$S', 'uno', 'waiting');
update public.games set status = 'finished', sessions_played = 2, play_again_claimed_at = '2026-05-01T10:00:00.5Z' where id = 'FINLQ$S';
insert into public.rounds (game_id, round_number) values ('FINLQ$S', 7);
SQL
start_gate
PGAPPNAME=fin-$RUN-$CASE-first psqlw -v ON_ERROR_STOP=1 -c "begin; update public.games set sessions_played = 3, play_again_claimed_at = '2026-05-01T10:09:00Z' where id = 'FINLQ$S'; select pg_advisory_xact_lock($GATE); commit;" >/dev/null 2>&1 &
W1=$!
track $W1
wait_for "the takeover holds the games lock" "select exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-first' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_Q="$TMPD/out_Q"
PGAPPNAME=fin-$RUN-$CASE-second psqlw -v ON_ERROR_STOP=1 -t -A -c "select public.play_again_clear_round('FINLQ$S', 2, 'finished', '2026-05-01T10:00:00.5Z')->>'status'" >"$OUT_Q" 2>&1 &
W_Q=$!
track $W_Q
wait_for "the wipe waits on the takeover" "select exists (select 1 from pg_stat_activity w where w.application_name = 'fin-$RUN-$CASE-second' and (select f.pid from pg_stat_activity f where f.application_name = 'fin-$RUN-$CASE-first' limit 1) = any (pg_blocking_pids(w.pid)))"
open_gate
wait_for "the wipe answered" "select not exists (select 1 from pg_stat_activity where application_name = 'fin-$RUN-$CASE-second')"
reap "$W_Q" "case Q"
reap "$W1" "case Q first backend"
[ "$(cat "$OUT_Q")" = "changed" ] || fail "case Q: expected the delayed wipe to answer 'changed', got '$(cat "$OUT_Q")'"
[ "$(psqlq -c "select count(*) from public.rounds where game_id = 'FINLQ$S'")" = "1" ] || fail "case Q: the delayed wipe deleted a round of the newer claim"

echo "finish-session-locks: ok"
