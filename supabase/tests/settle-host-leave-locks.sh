#!/usr/bin/env bash
# Two-session regression tests for the row locking in public.settle_host_leave(), public.end_game_if_host_alone()
# and public.remove_player_if_game_open()
# (supabase/migrations/20261204100000_settle_host_leave.sql).
#
#   DB=postgresql://postgres:postgres@127.0.0.1:54322/postgres supabase/tests/settle-host-leave-locks.sh
#
# Case A (lobby join vs the "nobody else is eligible" finish): session J inserts a player into the lobby and keeps its
# transaction open. A join takes KEY SHARE on the games row through its foreign key, which conflicts with the
# FOR UPDATE that end_game_if_host_alone() takes. The test asserts the function is observed WAITING on J, and that once
# J commits it answers `continue` (it SEES the new player) instead of finishing the lobby with that player seated.
#
# Case B (nominee leaves vs the nomination): session S runs settle_host_leave() and keeps its transaction open.
# Session D deletes the nominated player. The test asserts D is observed WAITING on S, and that the nomination
# committed. What this can and cannot show: once the nomination UPDATE has run, its foreign key already holds a
# KEY SHARE on the nominee, so D waits with or without the explicit lock in the candidate query. That lock closes the
# window INSIDE the function (between choosing the candidate and writing the nomination), which no outside session can
# hold open.
#
# Case C (eligibility changes vs the nomination): same shape, but session U makes an ORDINARY non-key update of the
# chosen player (it flips the spectator flag). A foreign key's KEY SHARE does not block that, so U waits only because
# the election locks the candidate FOR NO KEY UPDATE: the nominee cannot stop being eligible between the choice and the
# write (this one does fail without the lock).
#
# Case D (a removal vs a finish): session F finishes the game and keeps its transaction open; session R calls
# remove_player_if_game_open() for a seated player. R is observed WAITING on F, and once F commits it answers
# `game_finished` and the seat is still there (a finish that committed first is never raced by the delete).
#
# Case E (a spectator update of the EXISTING nominee vs the settlement that keeps it): the settlement's eligibility check
# locks the nominee FOR NO KEY UPDATE, so a spectator update waits until the settlement commits (this one fails without
# the lock: the update would commit in between and leave an ineligible nominee).
#
# Case H (a nominee starting to spectate vs the claim of the host token): the claim locks the claimant's seat after the games row, so the
# spectate update waits for it, and a demotion that committed first makes the claim refuse (`not_eligible`) without writing the token.
#
# Case K (a join vs a host leave that may finish the game): remove_player_if_game_open(p_host_leave) takes the games row FOR UPDATE, which
# conflicts with the KEY SHARE a join holds, so the leave waits for the join and then sees the joiner (it is a leave, not a finish).
#
# Case L (a join vs a finish that is committing): the insert's BEFORE trigger re-checks the status under the games row lock; the join
# waits for the finish and is then refused (`game_finished`).
#
# Case Q (a joiners-mode removal that deletes a participant BY NAME vs a same-name participant insert in flight): the removal takes
# the games row FOR UPDATE, which conflicts with the KEY SHARE the insert holds on it, so it waits for the insert and then COUNTS it
# (`participant_ambiguous`, nothing deleted) instead of counting one participant and deleting both.
#
# Case S (the only successor sits out vs the host leaving): the host-leave decision LOCKS the successor, so a spectate update of
# that player that is in flight makes the leave WAIT, and the leave then sees nobody eligible and ends the game with the host's
# seat intact (instead of deleting the seat and finishing without it afterwards).
#
# Case V (the same for a LOBBY host leave): remove_player_if_game_open(p_host_leave) locks the games row and then the successor, so a
# spectate update of the only other player that is in flight makes it WAIT, and it then ends the room with `host_ended` and the host's
# seat KEPT, instead of deleting the host seat from a room that the settlement would then finish without it.
#
# Case T (the HOST's seat removal in flight vs the NOMINEE's removal): the nominee's delete waits for the host's and, once it has
# committed, decides against that: the nomination is not just cancelled (the host looked seated before the commit) but moves to the
# next eligible player, so the game never ends up with no host and no nominee. (What this can and cannot show: PostgreSQL's own
# foreign-key locking already makes the nominee's delete wait for a host removal that has begun updating the game row, so this case
# also passes for a trigger that reads first and locks later; the explicit lock-first order closes the same window without relying
# on that. It guards the OUTCOME.)
#
# Case U (the reverse order): the nominee's removal holds the games row first, the host's removal waits for it and, with the
# nomination gone, nominates the next eligible player itself (fails without the host-seat branch of the delete trigger).
#
# Case X (lock order: games row first, everywhere): a HOST LEAVE and the delete of the NOMINEE'S seat are both queued on the games
# row (held by a third session) with the nominee the oldest eligible successor, the host leave first. The nominee's seat goes through
# remove_player_if_game_open (a GUARDED delete), which takes the games row BEFORE the seat, so it queues behind the host
# leave without holding the seat; the host leave then locks its successor (that same nominee) and neither waits for the other. A bare
# DELETE of the nominee would hold the seat first and wait for the games row: PostgreSQL would abort one of the two as a deadlock.
# Both complete, the host's seat and the nominee's are gone, and the room is left with the third player as the nominee.
#
# Case Y (a spectator update of the EXISTING nominee in flight vs the host seat's deletion): the delete trigger locks the nominee
# before it decides the nomination may stay, so it waits for the demotion, sees a spectator and elects the third player (without the
# lock it reads the nominee as eligible, keeps it, and the room ends up with a spectator as its only nominee although another eligible
# player is seated).
#
# Case Z (the reverse order): the host seat's deletion is in flight and has locked the eligible nominee; the demotion waits for it. The
# nomination the deletion kept is the one that was committed, and the demotion then applies (no deadlock: the demotion holds one lock).
# The nominee is a HINT: the stale nomination on the new spectator exists for a moment but is re-validated where it is used, so the
# settlement that follows the delete replaces it with the eligible third player (asserted at the end of the case).
#
# Case D (lock order: the games row first, so a hard game DELETION and a host-left finish cannot deadlock): the deletion holds the games row and
# has not yet cascaded to the rounds (it still holds its gate) when a host-alone leave starts. The finish must queue on the games row
# HOLDING NO ROUND LOCK, so the deletion can take the rounds and commit; the finish then answers game_missing. Taking the rounds first
# makes the two wait for each other: PostgreSQL aborts one with a deadlock. D1 is end_game_if_host_alone, D2 is
# remove_player_if_game_open(p_host_leave). (The flip-vs-finish crossing this order leaves is an accepted limit, see end_game_if_host_alone.)
#
# Sessions are coordinated through pg_stat_activity and an advisory-lock gate, not timing. Fixtures are committed (two
# sessions cannot share a transaction) and removed on exit. Every identifier is run-specific (worker names, fixture game
# and player ids, the gate key) and cleanup touches only those, so concurrent runs on one database do not interfere.
set -euo pipefail

DB="${DB:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}"
# Foreground calls are BOUNDED: a lock that nobody releases (a concurrent migration on public.games, a leaked fixture lock) fails the call
# instead of leaving the script waiting before it reaches `cleanup`. Three deadlines, none of which a `DB` override can switch off (a libpq
# URI option beats PGOPTIONS / PGCONNECT_TIMEOUT, so `options=-c statement_timeout=0` or `connect_timeout=0` in $DB would otherwise win):
#   * FOREGROUND_TIMEOUT_S, a statement deadline SET AFTER CONNECTING (the first statement of the session; the cleanup's own SET comes later and wins),
#   * CONNECT_TIMEOUT_S, also passed as the default connection deadline,
#   * a wall-clock limit around the whole psql process (both deadlines plus a margin), which covers a stalled connection setup.
FOREGROUND_TIMEOUT_S="${FOREGROUND_TIMEOUT_S:-30}"
CONNECT_TIMEOUT_S="${CONNECT_TIMEOUT_S:-10}"
psqlq() {
  local init="set statement_timeout = '${FOREGROUND_TIMEOUT_S}s'"
  local limit=$(( FOREGROUND_TIMEOUT_S + CONNECT_TIMEOUT_S + 5 ))
  if [ "$#" -eq 0 ]; then # statements arrive on stdin: the deadline goes first
    { echo "$init;"; cat; } | PGCONNECT_TIMEOUT="$CONNECT_TIMEOUT_S" timeout --foreground -k 5 "$limit" psql "$DB" -v ON_ERROR_STOP=1 -X -q -t -A
  else
    PGCONNECT_TIMEOUT="$CONNECT_TIMEOUT_S" timeout --foreground -k 5 "$limit" psql "$DB" -v ON_ERROR_STOP=1 -X -q -t -A -c "$init" "$@"
  fi
}
# A worker session: its name is set IN the session (not through PGAPPNAME, which an application_name in $DB would override), so the
# waits and the exit cleanup that find it by name keep working with any connection string. The extra -c runs first, before any lock.
# Every worker except the gate holder has a statement deadline (WORKER_TIMEOUT_S, longer than the longest expected wait for the gate, which
# the test itself opens): a worker that meets ANOTHER lock after the gate opens (the successor lock, then a seat lock) would otherwise make
# `reap` wait forever and the fixtures would never be cleaned. A timed-out worker exits non-zero and `reap` reports its status.
WORKER_TIMEOUT_S="${WORKER_TIMEOUT_S:-60}"
worker() { # name, then psql arguments. ALWAYS started with `&` by the caller: `exec` makes the background job BE the local psql
  # process (so `$!` / `jobs -p` name it from the moment it is spawned, even while it is still stalled in connection setup, before it has
  # a database session that cleanup could find by application name), and the connection deadline applies to it like to every other call.
  local name="$1"; shift
  export PGCONNECT_TIMEOUT="$CONNECT_TIMEOUT_S"
  if [ "$name" = "gate" ]; then
    exec psql "$DB" -c "set application_name = '$APP-$name'" "$@"
  else
    exec psql "$DB" -c "set application_name = '$APP-$name'" -c "set statement_timeout = '${WORKER_TIMEOUT_S}s'" "$@"
  fi
}

RUN="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n' | tr 'a-f' 'A-F')"
APP="shl-$RUN"
GATE=$(( ((0x${RUN} * 131 + $$) % 2000000000) + 1 ))
GT="SHT$RUN"; GU="SHU$RUN"; GA="SHA$RUN"; GB="SHB$RUN"; GC="SHC$RUN"; GD="SHD$RUN"; GE="SHE$RUN"; GK="SHK$RUN"; GL="SHL$RUN"; GQ="SHQ$RUN"; GS="SHS$RUN"; GV="SHV$RUN"; GX="SHX$RUN"; GM="SHM$RUN"; GN="SHN$RUN"; GH="SHH$RUN"; GD1="SD1$RUN"; GD2="SD2$RUN"
new_uuid() { psqlq -c "select gen_random_uuid()"; }
HOST="$(new_uuid)"; OTHER="$(new_uuid)"; JOINER="$(new_uuid)"; GONE="$(new_uuid)"; OTHER2="$(new_uuid)"; SEATED="$(new_uuid)"; NOMINEE="$(new_uuid)"; HOSTK="$(new_uuid)"; JOINERK="$(new_uuid)"; JOINERL="$(new_uuid)"; QSEAT="$(new_uuid)"; SHOST="$(new_uuid)"; SSUCC="$(new_uuid)"; VHOST="$(new_uuid)"; VSUCC="$(new_uuid)"
TH="$(new_uuid)"; TN="$(new_uuid)"; TZ="$(new_uuid)"; UH="$(new_uuid)"; UN="$(new_uuid)"; UZ="$(new_uuid)"; XH="$(new_uuid)"; XN="$(new_uuid)"; XZ="$(new_uuid)"
MH="$(new_uuid)"; MN="$(new_uuid)"; MZ="$(new_uuid)"; NH="$(new_uuid)"; NN="$(new_uuid)"; NZ="$(new_uuid)"; CLAIMANT="$(new_uuid)"; DH1="$(new_uuid)"; DH2="$(new_uuid)"; DR1="$(new_uuid)"; DR2="$(new_uuid)"
# Every worker's output lives in ONE run-specific directory that cleanup removes (no temp files are left behind).
OUT_DIR="$(mktemp -d)"

cleanup() {
  # Stop and reap every local worker process first (tracked as background jobs from the moment they were spawned): one that never got
  # a database session (stalled while connecting) cannot be found by application name below.
  local jobs_pids; jobs_pids="$(jobs -p | tr '\n' ' ')"
  # shellcheck disable=SC2086
  [ -z "$jobs_pids" ] || { kill $jobs_pids 2>/dev/null || true; wait $jobs_pids 2>/dev/null || true; }
  rm -rf "$OUT_DIR"
  psqlq -c "select pg_terminate_backend(pid) from pg_stat_activity where application_name like '$APP-%' and pid <> pg_backend_pid()" >/dev/null 2>&1 || true
  # Bounded: the cleanup must return even if another session holds a conflicting lock on a fixture row (its own deadlines below replace the foreground default). On timeout the fixtures of THIS run stay behind and are named, but the script still exits with its own status.
  psqlq -c "set lock_timeout = '10s'" -c "set statement_timeout = '30s'" -c "delete from public.games where id in ('$GA', '$GB', '$GC', '$GD', '$GE', '$GK', '$GL', '$GQ', '$GS', '$GT', '$GU', '$GV', '$GX', '$GM', '$GN', '$GH', '$GD1', '$GD2')" >/dev/null 2>&1 \
    || echo "WARN: fixture cleanup did not complete for run $RUN (fixture game ids end in $RUN); remove them by hand" >&2
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
wait_for() { # description, sql returning t when satisfied
  local out
  for _ in $(seq 1 200); do
    # A probe that ERRORS (connection lost, statement deadline) is not "the condition is still false": stop at once, do not retry it 200 times.
    out="$(psqlq -c "$2")" || fail "the probe failed (database error, not a false condition) while waiting for: $1"
    [ "$out" = "t" ] && return 0
    sleep 0.1
  done
  fail "timed out waiting for: $1"
}
# Wait for a worker process and require it to have exited cleanly.
reap() { # pid, description
  local status=0
  wait "$1" || status=$?
  if [ "$status" -ne 0 ]; then fail "worker failed (exit status $status; a statement deadline of ${WORKER_TIMEOUT_S}s means it never got its lock): $2"; fi
}

# The gate: held by a separate session for the whole case; a session that wants to keep its locks open does so by
# waiting on it, and the test releases it by ending that holder.
# The worker must be blocked BY the named holder of this run (pg_blocking_pids), not merely waiting on some heavyweight
# lock: an unrelated relation lock wait would otherwise satisfy the check without the row lock under test.
wait_blocked() { # description, waiter app suffix, blocker app suffix
  wait_for "$1" "select exists (select 1 from pg_stat_activity w join pg_stat_activity b on b.pid = any (pg_blocking_pids(w.pid)) where w.application_name = '$APP-$2' and b.application_name = '$APP-$3')"
}

start_gate() {
  worker "gate" -X -q -c "select pg_advisory_lock($GATE); select pg_sleep(120)" >/dev/null 2>&1 &
  GATE_PID=$!
  # THIS run's own holder (matched by its application name), not just "somebody holds the key": another run that happens to
  # derive the same advisory key must not make this check pass while this run's holder is still queued behind it.
  wait_for "gate held" "select exists (select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and a.application_name = '$APP-gate')"
}
open_gate() {
  psqlq -c "select pg_terminate_backend(pid) from pg_stat_activity where application_name = '$APP-gate'" >/dev/null
  wait "$GATE_PID" 2>/dev/null || true # the holder was terminated on purpose
}

# ---- Case A: join vs end_game_if_host_alone -------------------------------------------------------------------
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GA', 'lock test A', 'tok-$RUN-a', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$HOST', '$GA', 'Host');
update public.games set host_player_id = '$HOST' where id = '$GA';
SQL
start_gate
worker "join" -v ON_ERROR_STOP=1 -X -q -c "
  begin;
  select 1 from public.games where id = '$GA' for key share;
  select pg_advisory_xact_lock($GATE);
  insert into public.players (id, game_id, name) values ('$JOINER', '$GA', 'Joiner');
  commit;" >/dev/null 2>&1 &
JOIN_PID=$!
wait_for "join holds its KEY SHARE (FOR UPDATE conflicts with it, FOR NO KEY UPDATE would not)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-join' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_A="$OUT_DIR/out_a"
worker "end" -v ON_ERROR_STOP=1 -X -q -t -A -c "select public.end_game_if_host_alone('$GA', '$HOST', null, 1, false)->>'status'" >"$OUT_A" 2>&1 &
END_PID=$!
wait_blocked "end_game_if_host_alone waits on the join" end join
[ "$(psqlq -c "select status from public.games where id = '$GA'")" = "waiting" ] || fail "the lobby was finished while a join was in flight"
open_gate
# Wait for the client processes themselves (not just the backends) before reading what they wrote.
reap "$JOIN_PID" "join"
reap "$END_PID" "end_game_if_host_alone"
[ "$(cat "$OUT_A")" = "continue" ] || fail "case A: expected 'continue' (the joined player is eligible), got '$(cat "$OUT_A")'"
[ "$(psqlq -c "select status from public.games where id = '$GA'")" = "waiting" ] || fail "case A: lobby was finished with the new player seated"

# ---- Case B: nominee leaving vs the nomination ----------------------------------------------------------------
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GB', 'lock test B', 'tok-$RUN-b', 'uno', 'active');
insert into public.players (id, game_id, name, joined_at) values ('$OTHER', '$GB', 'Other', now());
SQL
start_gate
OUT_S="$OUT_DIR/out_s"
# One -c per statement: before PostgreSQL 15 psql prints only the LAST statement's result of a multi-statement -c string,
# so the settlement's answer would be lost; repeated -c options run in order on one connection (the transaction spans them).
worker "settle" -v ON_ERROR_STOP=1 -X -q \
  -c "begin" \
  -c "select public.settle_host_leave('$GB', '$GONE', null, null, 1, false)" \
  -c "select pg_advisory_xact_lock($GATE)" \
  -c "commit" >"$OUT_S" 2>&1 &
SETTLE_PID=$!
wait_for "settle holds its locks" "select exists (select 1 from pg_stat_activity where application_name = '$APP-settle' and wait_event_type = 'Lock' and wait_event = 'advisory')"
worker "del" -v ON_ERROR_STOP=1 -X -q -c "delete from public.players where id = '$OTHER'" >/dev/null 2>&1 &
DEL_PID=$!
wait_blocked "the nominee's DELETE waits for the nomination" del settle
open_gate
reap "$SETTLE_PID" "settle (case B): $(cat "$OUT_S")"
reap "$DEL_PID" "nominee delete"
# The nomination committed first; the delete then ran (the foreign key nulls the nominee reference), and its trigger, finding nobody
# else eligible, left the room alone (it never finishes one). That the nomination came first is what the settlement itself answered.
[ "$(psqlq -c "select count(*) from public.players where id = '$OTHER'")" = "0" ] || fail "case B: the delete did not complete"
grep -q '"status": "nominated"' "$OUT_S" || fail "case B: the settlement did not nominate first: $(cat "$OUT_S")"
[ "$(psqlq -c "select status || '/' || coalesce(pending_host_player_id::text, 'none') from public.games where id = '$GB'")" = "active/none" ] || fail "case B: the trigger changed the room (it only ever hands over)"

# ---- Case C: a non-key update of the nominee vs the nomination -----------------------------------------------
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GC', 'lock test C', 'tok-$RUN-c', 'uno', 'active');
insert into public.players (id, game_id, name, joined_at) values ('$OTHER2', '$GC', 'Other', now());
SQL
start_gate
OUT_S2="$OUT_DIR/out_s2"
# One -c per statement: before PostgreSQL 15 psql prints only the LAST statement's result of a multi-statement -c string,
# so the settlement's answer would be lost; repeated -c options run in order on one connection (the transaction spans them).
worker "settle2" -v ON_ERROR_STOP=1 -X -q \
  -c "begin" \
  -c "select public.settle_host_leave('$GC', '$GONE', null, null, 1, false)" \
  -c "select pg_advisory_xact_lock($GATE)" \
  -c "commit" >"$OUT_S2" 2>&1 &
SETTLE2_PID=$!
wait_for "settle holds its locks (case C)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-settle2' and wait_event_type = 'Lock' and wait_event = 'advisory')"
worker "flag" -v ON_ERROR_STOP=1 -X -q -c "update public.players set spectator = true where id = '$OTHER2'" >/dev/null 2>&1 &
FLAG_PID=$!
wait_blocked "the spectator-flag UPDATE waits for the nomination" flag settle2
[ "$(psqlq -c "select spectator from public.players where id = '$OTHER2'")" = "f" ] || fail "case C: the flag changed while the nomination was in flight"
open_gate
reap "$SETTLE2_PID" "settle (case C): $(cat "$OUT_S2")"
reap "$FLAG_PID" "spectator flag update"
[ "$(psqlq -c "select pending_host_player_id = '$OTHER2' from public.games where id = '$GC'")" = "t" ] || fail "case C: the nomination did not commit"
[ "$(psqlq -c "select spectator from public.players where id = '$OTHER2'")" = "t" ] || fail "case C: the flag update did not apply once the nomination committed"

# ---- Case D: a removal vs a finish that committed first ------------------------------------------------------
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GD', 'lock test D', 'tok-$RUN-d', 'uno', 'active');
insert into public.players (id, game_id, name) values ('$SEATED', '$GD', 'Seated');
SQL
start_gate
worker "finish" -v ON_ERROR_STOP=1 -X -q -c "
  begin;
  update public.games set status = 'finished', finished_at = now() where id = '$GD';
  select pg_advisory_xact_lock($GATE);
  commit;" >/dev/null 2>&1 &
FINISH_PID=$!
wait_for "the finish holds its uncommitted update" "select exists (select 1 from pg_stat_activity where application_name = '$APP-finish' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_R="$OUT_DIR/out_r"
worker "remove" -v ON_ERROR_STOP=1 -X -q -t -A -c "select public.remove_player_if_game_open('$GD', '$SEATED')->>'status'" >"$OUT_R" 2>&1 &
REMOVE_PID=$!
wait_blocked "the removal waits for the finish" remove finish
[ "$(psqlq -c "select count(*) from public.players where id = '$SEATED'")" = "1" ] || fail "case D: the seat was deleted while a finish was in flight"
open_gate
reap "$FINISH_PID" "finish"
reap "$REMOVE_PID" "removal"
[ "$(cat "$OUT_R")" = "game_finished" ] || fail "case D: expected 'game_finished', got '$(cat "$OUT_R")'"
[ "$(psqlq -c "select count(*) from public.players where id = '$SEATED'")" = "1" ] || fail "case D: the seat of a finished game was deleted"

# ---- Case E: a spectator update of the EXISTING nominee vs the settlement that keeps it -----------------------
# The settlement decides "the nominee is still eligible" and returns 'settled'. Without a lock on the nominee row a
# spectator update could commit between that read and the settlement's commit and leave an ineligible nominee in place.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GE', 'lock test E', 'tok-$RUN-e', 'uno', 'active');
insert into public.players (id, game_id, name, joined_at) values ('$NOMINEE', '$GE', 'Nominee', now());
update public.games set pending_host_player_id = '$NOMINEE' where id = '$GE';
SQL
start_gate
OUT_E="$OUT_DIR/out_e"
worker "settle3" -v ON_ERROR_STOP=1 -X -q -t -A \
  -c "begin" \
  -c "select public.settle_host_leave('$GE', '$GONE', null, null, 1, false)->>'status'" \
  -c "select pg_advisory_xact_lock($GATE)" \
  -c "commit" >"$OUT_E" 2>&1 &
SETTLE3_PID=$!
wait_for "settle holds its locks (case E)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-settle3' and wait_event_type = 'Lock' and wait_event = 'advisory')"
worker "flag2" -v ON_ERROR_STOP=1 -X -q -c "update public.players set spectator = true where id = '$NOMINEE'" >/dev/null 2>&1 &
FLAG2_PID=$!
wait_blocked "the spectator update of the nominee waits for the settlement" flag2 settle3
[ "$(psqlq -c "select spectator from public.players where id = '$NOMINEE'")" = "f" ] || fail "case E: the nominee's flag changed while the settlement was in flight"
open_gate
reap "$SETTLE3_PID" "settle (case E): $(cat "$OUT_E")"
reap "$FLAG2_PID" "nominee spectator update"
[ "$(tr -d '[:space:]' <"$OUT_E")" = "settled" ] || fail "case E: expected exactly 'settled', got '$(cat "$OUT_E")'"

# ---- Case K: a join vs a host leave that may finish the game (remove_player_if_game_open, p_host_leave) --------------
# The host-leave path takes the games row FOR UPDATE, which conflicts with the KEY SHARE a join holds through its foreign
# key. Without it the successor check could miss a join that commits right after it and finish the game over a seated joiner.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GK', 'lock test K', 'tok-$RUN-k', 'uno', 'waiting');
insert into public.players (id, game_id, name) values ('$HOSTK', '$GK', 'Host');
update public.games set host_player_id = '$HOSTK' where id = '$GK';
SQL
start_gate
# A join in flight holds exactly the KEY SHARE its foreign key takes on the games row; it is taken explicitly here because
# the lobby's AFTER INSERT trigger (players_touch_game_activity) would otherwise also take a NO KEY UPDATE lock, which
# would hide whether the host-leave lock itself conflicts. The joiner appears (and commits) only after the gate opens.
worker "joink" -v ON_ERROR_STOP=1 -X -q -c "
  begin;
  select 1 from public.games where id = '$GK' for key share;
  select pg_advisory_xact_lock($GATE);
  insert into public.players (id, game_id, name) values ('$JOINERK', '$GK', 'Joiner');
  commit;" >/dev/null 2>&1 &
JOINK_PID=$!
wait_for "the join holds its KEY SHARE (case K)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-joink' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_K="$OUT_DIR/out_k"
worker "hostleave" -v ON_ERROR_STOP=1 -X -q -t -A -c "select public.remove_player_if_game_open('$GK', '$HOSTK', p_host_leave => true, p_sessions_played => 1)->>'status'" >"$OUT_K" 2>&1 &
HOSTLEAVE_PID=$!
wait_blocked "the host leave waits for the join (the games row lock)" hostleave joink
open_gate
reap "$JOINK_PID" "join (case K)"
reap "$HOSTLEAVE_PID" "host leave (case K)"
[ "$(tr -d '[:space:]' <"$OUT_K")" = "deleted" ] || fail "case K: the host leave finished the game over a seated joiner (got $(cat "$OUT_K"))"
[ "$(psqlq -c "select status from public.games where id = '$GK'")" = "waiting" ] || fail "case K: the game was finished"
[ "$(psqlq -c "select count(*) from public.players where game_id = '$GK'")" = "1" ] || fail "case K: the joiner was lost"
# ...and it is the HOST that was removed, not the joiner (a removal of the wrong seat would leave one seat and still pass the count)
[ "$(psqlq -c "select exists (select 1 from public.players where id = '$JOINERK')")" = "t" ] || fail "case K: the joiner's seat is gone"
[ "$(psqlq -c "select exists (select 1 from public.players where id = '$HOSTK')")" = "f" ] || fail "case K: the host's seat remains"

# ---- Case L: a join vs a finish that is committing (the seat is never inserted into the finished game) --------------
# The join handler reads the status and inserts in separate calls; the insert's BEFORE trigger re-checks the status under the
# games row lock. A finish that holds the row (uncommitted) makes the join WAIT, and once it commits the join is refused.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GL', 'lock test L', 'tok-$RUN-l', 'uno', 'waiting');
SQL
start_gate
worker "finl" -v ON_ERROR_STOP=1 -X -q -c "
  begin;
  update public.games set status = 'finished', result_reason = 'host_ended', finished_at = clock_timestamp() where id = '$GL';
  select pg_advisory_xact_lock($GATE);
  commit;" >/dev/null 2>&1 &
FINL_PID=$!
wait_for "the finish holds its uncommitted update (case L)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-finl' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_L="$OUT_DIR/out_l"
worker "joinl" -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -X -q -c "insert into public.players (id, game_id, name) values ('$JOINERL', '$GL', 'Joiner')" >"$OUT_L" 2>&1 &
JOINL_PID=$!
wait_blocked "the join waits for the finish (the games row lock)" joinl finl
open_gate
reap "$FINL_PID" "finish (case L)"
# The join must FAIL (nonzero exit) with the trigger's own diagnostic, identified by its SQLSTATE and message (verbose error
# output: `<SQLSTATE>: <message>`; the localised severity word in front of it is deliberately not part of the check): a NOTICE that
# merely mentions it, or a join that was skipped silently, would not do. `wait` is checked explicitly so `set -e` cannot skip the check.
JOINL_RC=0
wait "$JOINL_PID" || JOINL_RC=$?
[ "$JOINL_RC" -ne 0 ] || fail "case L: the join succeeded (exit 0) into a game its host ended"
grep -Eq "P0001:[[:space:]]+game_finished:" "$OUT_L" || fail "case L: the join was not refused by the trigger (got $(cat "$OUT_L"))"
[ "$(psqlq -c "select count(*) from public.players where game_id = '$GL'")" = "0" ] || fail "case L: a seat was inserted into the finished game"

# ---- Case Q / R: a participant delete by NAME vs a same-name participant insert in flight --------------------------------
participant_race() { # case letter, game id, seat id, sql of the removal call
  local c="$1" g="$2" seat="$3" call="$4" out="$OUT_DIR/out_$1"
  psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status, participant_mode) values ('$g', 'lock test $c', 'tok-$RUN-$c', 'trivia', 'waiting', 'joiners');
insert into public.players (id, game_id, name) values ('$seat', '$g', 'Dup');
insert into public.participants (game_id, name) values ('$g', 'Dup');
SQL
  start_gate
  worker "ins$c" -v ON_ERROR_STOP=1 -X -q -c "
    begin;
    insert into public.participants (game_id, name) values ('$g', 'Dup');
    select pg_advisory_xact_lock($GATE);
    commit;" >/dev/null 2>&1 &
  local ins_pid=$!
  wait_for "the insert holds its uncommitted participant (case $c)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-ins$c' and wait_event_type = 'Lock' and wait_event = 'advisory')"
  worker "rm$c" -v ON_ERROR_STOP=1 -X -q -t -A -c "$call" >"$out" 2>&1 &
  local rm_pid=$!
  wait_blocked "the removal waits for the participant insert (the games row lock, case $c)" "rm$c" "ins$c"
  open_gate
  reap "$ins_pid" "participant insert (case $c)"
  reap "$rm_pid" "removal (case $c)"
  [ "$(tr -d '[:space:]' <"$out")" = "participant_ambiguous" ] || fail "case $c: expected participant_ambiguous, got '$(cat "$out")'"
  [ "$(psqlq -c "select count(*) from public.participants where game_id = '$g'")" = "2" ] || fail "case $c: a participant was deleted"
  [ "$(psqlq -c "select count(*) from public.players where id = '$seat'")" = "1" ] || fail "case $c: the seat was deleted"
}
participant_race Q "$GQ" "$QSEAT" "select public.remove_player_if_game_open('$GQ', '$QSEAT', 'Dup')->>'status'"

# ---- Case S: the only successor sits out (spectate) vs the host leaving ------------------------------------------------
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GS', 'lock test S', 'tok-$RUN-s', 'trivia', 'active');
insert into public.players (id, game_id, name, joined_at) values ('$SHOST', '$GS', 'Host', now() - interval '2 minutes'), ('$SSUCC', '$GS', 'Succ', now() - interval '1 minute');
update public.games set host_player_id = '$SHOST' where id = '$GS';
SQL
start_gate
worker "spec" -v ON_ERROR_STOP=1 -X -q -c "
  begin;
  update public.players set spectator = true where id = '$SSUCC';
  select pg_advisory_xact_lock($GATE);
  commit;" >/dev/null 2>&1 &
SPEC_PID=$!
wait_for "the spectate holds its uncommitted update (case S)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-spec' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_S="$OUT_DIR/out_s"
worker "hostleave" -v ON_ERROR_STOP=1 -X -q -t -A -c "select public.remove_player_if_game_open('$GS', '$SHOST', p_host_leave => true, p_sessions_played => (select sessions_played from public.games where id = '$GS'))->>'status'" >"$OUT_S" 2>&1 &
HL_PID=$!
wait_blocked "the host leave waits for the successor's spectate update (the successor lock)" hostleave spec
open_gate
reap "$SPEC_PID" "spectate (case S)"
reap "$HL_PID" "host leave (case S)"
[ "$(tr -d '[:space:]' <"$OUT_S")" = "host_ended" ] || fail "case S: expected host_ended (nobody eligible once the spectate committed), got '$(cat "$OUT_S")'"
[ "$(psqlq -c "select count(*) from public.players where id = '$SHOST'")" = "1" ] || fail "case S: the host's seat was deleted"

# ---- Case V: the lobby host leaves through remove_player_if_game_open while the only other player sits out ----------------------
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GV', 'lock test V', 'tok-$RUN-v', 'chess', 'waiting');
insert into public.players (id, game_id, name, joined_at) values ('$VHOST', '$GV', 'Host', now() - interval '2 minutes'), ('$VSUCC', '$GV', 'Succ', now() - interval '1 minute');
update public.games set host_player_id = '$VHOST' where id = '$GV';
SQL
start_gate
worker "vspec" -v ON_ERROR_STOP=1 -X -q -c "
  begin;
  update public.players set spectator = true where id = '$VSUCC';
  select pg_advisory_xact_lock($GATE);
  commit;" >/dev/null 2>&1 &
VSPEC_PID=$!
wait_for "the spectate holds its uncommitted update (case V)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-vspec' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_V="$OUT_DIR/out_v"
worker "vleave" -v ON_ERROR_STOP=1 -X -q -t -A -c "select public.remove_player_if_game_open('$GV', '$VHOST', p_host_leave => true, p_sessions_played => (select sessions_played from public.games where id = '$GV'))->>'status'" >"$OUT_V" 2>&1 &
VLEAVE_PID=$!
wait_blocked "the lobby host's seat delete waits for the successor's spectate update (the successor lock)" vleave vspec
open_gate
reap "$VSPEC_PID" "spectate (case V)"
reap "$VLEAVE_PID" "lobby host seat delete (case V)"
[ "$(tr -d '[:space:]' <"$OUT_V")" = "host_ended" ] || fail "case V: expected host_ended (nobody eligible once the spectate committed), got '$(cat "$OUT_V")'"
[ "$(psqlq -c "select count(*) from public.players where id = '$VHOST'")" = "1" ] || fail "case V: the host's seat was deleted"
[ "$(psqlq -c "select status || '/' || result_reason from public.games where id = '$GV'")" = "finished/host_ended" ] || fail "case V: the room was not ended as host_ended"

# ---- Case T / U: the host seat and the nominee seat are removed by two sessions (one lock decides both) ----------------------
# Three seated players: the host, the nominated successor and a third eligible player.
host_nominee_race() { # case letter, game id, host id, nominee id, third id, mode (host_first | nominee_first)
  local c="$1" g="$2" h="$3" n="$4" z="$5" mode="$6"
  psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$g', 'lock test $c', 'tok-$RUN-$c', 'trivia', 'active');
insert into public.players (id, game_id, name, joined_at) values ('$h', '$g', 'Host', now() - interval '3 minutes'), ('$n', '$g', 'Nominee', now() - interval '2 minutes'), ('$z', '$g', 'Third', now() - interval '1 minute');
update public.games set host_player_id = '$h', pending_host_player_id = '$n', pending_host_nominated_at = now() where id = '$g';
SQL
  start_gate
  local first_id second_id hold=""
  if [ "$mode" = host_first ]; then
    # Case T: the HOST's removal is in flight and holds the games row (its delete trigger / foreign-key action took it); the
    # nominee's removal arrives while the host still looks seated to any read that does not wait for it.
    first_id="$h"; second_id="$n"
    hold="select 1 from public.games where id = '$g' for no key update;"
  else
    # Case U: the nominee's removal is in flight (its trigger holds the games row until it commits); the host's removal waits for it.
    first_id="$n"; second_id="$h"
  fi
  worker "first$c" -v ON_ERROR_STOP=1 -X -q -c "
    begin;
    $hold
    delete from public.players where id = '$first_id';
    select pg_advisory_xact_lock($GATE);
    commit;" >/dev/null 2>&1 &
  local first_pid=$!
  wait_for "the first removal holds its uncommitted delete (case $c)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-first$c' and wait_event_type = 'Lock' and wait_event = 'advisory')"
  worker "second$c" -v ON_ERROR_STOP=1 -X -q -c "delete from public.players where id = '$second_id'" >/dev/null 2>&1 &
  local second_pid=$!
  wait_blocked "the second removal waits for the first (case $c)" "second$c" "first$c"
  open_gate
  reap "$first_pid" "first removal (case $c)"
  reap "$second_pid" "second removal (case $c)"
  [ "$(psqlq -c "select count(*) from public.players where id in ('$h', '$n')")" = "0" ] || fail "case $c: a removal did not complete"
  [ "$(psqlq -c "select coalesce(pending_host_player_id::text, 'none') from public.games where id = '$g'")" = "$z" ] \
    || fail "case $c: the game was left with no nominee although a player is eligible (got $(psqlq -c "select coalesce(pending_host_player_id::text, 'none') from public.games where id = '$g'"))"
  [ "$(psqlq -c "select pending_host_nominated_at is not null from public.games where id = '$g'")" = "t" ] || fail "case $c: the nomination carries no timestamp"
}
host_nominee_race T "$GT" "$TH" "$TN" "$TZ" host_first
host_nominee_race U "$GU" "$UH" "$UN" "$UZ" nominee_first

# ---- Case X: a host leave and the delete of the nominee's seat, both queued on the games row -------------------------------
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GX', 'lock test X', 'tok-$RUN-x', 'chess', 'active');
insert into public.players (id, game_id, name, joined_at) values ('$XH', '$GX', 'Host', now() - interval '3 minutes'), ('$XN', '$GX', 'Nominee', now() - interval '2 minutes'), ('$XZ', '$GX', 'Third', now() - interval '1 minute');
update public.games set host_player_id = '$XH', pending_host_player_id = '$XN', pending_host_nominated_at = now() where id = '$GX';
SQL
start_gate
worker "holdx" -v ON_ERROR_STOP=1 -X -q -c "
  begin;
  select 1 from public.games where id = '$GX' for no key update;
  select pg_advisory_xact_lock($GATE);
  commit;" >/dev/null 2>&1 &
HOLDX_PID=$!
wait_for "the holder has the games row (case X)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-holdx' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_XH="$OUT_DIR/out_xh"; OUT_XN="$OUT_DIR/out_xn"
worker "xleave" -v ON_ERROR_STOP=1 -X -q -t -A -c "select public.remove_player_if_game_open('$GX', '$XH', p_host_leave => true, p_sessions_played => (select sessions_played from public.games where id = '$GX'))->>'status'" >"$OUT_XH" 2>&1 &
XLEAVE_PID=$!
wait_blocked "the host leave waits for the games row (case X)" xleave holdx
worker "xdel" -v ON_ERROR_STOP=1 -X -q -t -A -c "select public.remove_player_if_game_open('$GX', '$XN')->>'status'" >"$OUT_XN" 2>&1 &
XDEL_PID=$!
wait_blocked "the nominee's seat delete queues behind the host leave on the games row, holding no seat lock (case X)" xdel xleave
open_gate
reap "$HOLDX_PID" "holder (case X)"
reap "$XLEAVE_PID" "host leave (case X): $(cat "$OUT_XH")"
reap "$XDEL_PID" "nominee seat delete (case X): $(cat "$OUT_XN")"
[ "$(tr -d '[:space:]' <"$OUT_XH")" = "deleted" ] || fail "case X: expected the host leave to delete the seat, got '$(cat "$OUT_XH")'"
[ "$(tr -d '[:space:]' <"$OUT_XN")" = "deleted" ] || fail "case X: expected the nominee's seat delete to complete, got '$(cat "$OUT_XN")'"
[ "$(psqlq -c "select count(*) from public.players where id in ('$XH', '$XN')")" = "0" ] || fail "case X: a seat is still there"
[ "$(psqlq -c "select coalesce(pending_host_player_id::text, 'none') from public.games where id = '$GX'")" = "$XZ" ] || fail "case X: the room was left without the third player as nominee"

# ---- Case Y / Z: a spectator update of the EXISTING nominee vs the host seat's deletion (both orders) ------------------------------
# The delete trigger keeps the nomination only for a nominee that is still ELIGIBLE, and it locks that nominee to decide (games row, then
# the nominee). Three seated players: the host, the nominated successor and a third eligible player.
nominee_demotion_race() { # case letter, game id, host id, nominee id, third id, mode (demotion_first | delete_first)
  local c="$1" g="$2" h="$3" n="$4" z="$5" mode="$6"
  psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$g', 'lock test $c', 'tok-$RUN-$c', 'trivia', 'active');
insert into public.players (id, game_id, name, joined_at) values ('$h', '$g', 'Host', now() - interval '3 minutes'), ('$n', '$g', 'Nominee', now() - interval '2 minutes'), ('$z', '$g', 'Third', now() - interval '1 minute');
update public.games set host_player_id = '$h', pending_host_player_id = '$n', pending_host_nominated_at = now() where id = '$g';
SQL
  start_gate
  local demote="update public.players set spectator = true where id = '$n'" delete_host="delete from public.players where id = '$h'"
  local first_sql second_sql first_name="first$c" second_name="second$c"
  if [ "$mode" = demotion_first ]; then
    # Case Y: the demotion is in flight (uncommitted); the host seat's deletion reads the nominee as eligible UNLESS it waits for
    # the demotion: it must wait, then see the nominee as a spectator and elect the third player instead.
    first_sql="$demote"; second_sql="$delete_host"
  else
    # Case Z: the host seat's deletion is in flight and has locked the nominee; the demotion waits for it (the nomination was kept
    # because the nominee WAS eligible when the deletion decided, and nothing can change that before it commits).
    first_sql="$delete_host"; second_sql="$demote"
  fi
  worker "$first_name" -v ON_ERROR_STOP=1 -X -q -c "
    begin;
    $first_sql;
    select pg_advisory_xact_lock($GATE);
    commit;" >/dev/null 2>&1 &
  local first_pid=$!
  wait_for "the first transaction holds its uncommitted change (case $c)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-$first_name' and wait_event_type = 'Lock' and wait_event = 'advisory')"
  worker "$second_name" -v ON_ERROR_STOP=1 -X -q -c "$second_sql" >/dev/null 2>&1 &
  local second_pid=$!
  wait_blocked "the second statement waits for the first (case $c)" "$second_name" "$first_name"
  open_gate
  reap "$first_pid" "first transaction (case $c)"
  reap "$second_pid" "second statement (case $c)"
  [ "$(psqlq -c "select count(*) from public.players where id = '$h'")" = "0" ] || fail "case $c: the host's seat was not deleted"
  [ "$(psqlq -c "select spectator from public.players where id = '$n'")" = "t" ] || fail "case $c: the demotion did not apply"
  local want="$z"
  [ "$mode" = demotion_first ] || want="$n"
  [ "$(psqlq -c "select coalesce(pending_host_player_id::text, 'none') from public.games where id = '$g'")" = "$want" ] \
    || fail "case $c: expected nominee $want, got $(psqlq -c "select coalesce(pending_host_player_id::text, 'none') from public.games where id = '$g'")"
  if [ "$mode" != demotion_first ]; then
    # The nominee is a hint, re-validated at use: the settlement that follows the host's delete replaces the spectator by the eligible player.
    [ "$(psqlq -c "select public.settle_host_leave('$g', '$h', null, null, (select sessions_played from public.games where id = '$g'), false)->>'status'")" = "nominated" ] \
      || fail "case $c: the settlement did not re-elect over the stale (spectator) nominee"
    [ "$(psqlq -c "select pending_host_player_id from public.games where id = '$g'")" = "$z" ] \
      || fail "case $c: the settlement did not nominate the eligible third player"
  fi
}
nominee_demotion_race Y "$GM" "$MH" "$MN" "$MZ" demotion_first
nominee_demotion_race Z "$GN" "$NH" "$NN" "$NZ" delete_first

# ---- Case H: a nominee starting to spectate vs the claim of the host token (claim_host_transfer) ----------------
# The claim re-validates the claimant on the locked row and holds the claimant's seat (FOR NO KEY UPDATE) until it commits, so a
# spectate update (it takes no games lock) waits for the claim instead of landing between the eligibility read and the swap and leaving
# a spectator holding the host token. The claim wins here (it started first): the nominee becomes host, and the demotion applies after.
psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$GH', 'lock test H', 'tok-$RUN-h', 'uno', 'active');
insert into public.players (id, game_id, name, joined_at) values ('$CLAIMANT', '$GH', 'Claimant', now());
update public.games set pending_host_player_id = '$CLAIMANT', pending_host_nominated_at = now() where id = '$GH';
SQL
start_gate
OUT_H="$OUT_DIR/out_h"
worker "claim" -v ON_ERROR_STOP=1 -X -q -t -A \
  -c "begin" \
  -c "select public.claim_host_transfer('$GH', '$CLAIMANT', 'tok-new-$RUN', 60)->>'status'" \
  -c "select pg_advisory_xact_lock($GATE)" \
  -c "commit" >"$OUT_H" 2>&1 &
CLAIM_PID=$!
wait_for "the claim holds its locks (case H)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-claim' and wait_event_type = 'Lock' and wait_event = 'advisory')"
worker "spectate" -v ON_ERROR_STOP=1 -X -q -c "update public.players set spectator = true where id = '$CLAIMANT'" >/dev/null 2>&1 &
SPECTATE_PID=$!
wait_blocked "the spectate update of the claimant waits for the claim" spectate claim
[ "$(psqlq -c "select spectator from public.players where id = '$CLAIMANT'")" = "f" ] || fail "case H: the claimant's flag changed while the claim was in flight"
open_gate
reap "$CLAIM_PID" "claim (case H): $(cat "$OUT_H")"
reap "$SPECTATE_PID" "claimant spectate update"
[ "$(tr -d '[:space:]' <"$OUT_H")" = "claimed" ] || fail "case H: expected exactly 'claimed', got '$(cat "$OUT_H")'"
[ "$(psqlq -c "select host_token from public.games where id = '$GH'")" = "tok-new-$RUN" ] || fail "case H: the host token was not swapped"
# ...and the other order: the demotion committed first, so a claim by the same (now spectating) seat is refused and writes nothing.
psqlq -c "update public.games set host_token = 'tok-$RUN-h', host_player_id = null, pending_host_player_id = '$CLAIMANT', pending_host_nominated_at = now() where id = '$GH'" >/dev/null
[ "$(psqlq -c "select public.claim_host_transfer('$GH', '$CLAIMANT', 'tok-late-$RUN', 60)->>'status'")" = "not_eligible" ] || fail "case H: a spectating claimant was not refused"
[ "$(psqlq -c "select host_token from public.games where id = '$GH'")" = "tok-$RUN-h" ] || fail "case H: a refused claim wrote the host token"

# ---- Case H2: a claim with nothing to claim vs a delete holding the claimant's seat -------------------------------------
# A player who is neither the nominee nor past the open-claim delay is refused (`no_transfer`) from the locked games row ALONE,
# before any seat is locked: it must not queue on a seat that a concurrent delete holds (that delete's activity trigger waits for the
# games lock the claim holds, so queuing would be a lock cycle that aborts one of them). The seat is held here by a session that has
# locked it and waits on the gate; the claim must answer while that lock is still held.
psqlq -c "update public.games set host_token = 'tok-$RUN-h', host_player_id = null, pending_host_player_id = null, pending_host_nominated_at = null where id = '$GH'" >/dev/null
# (an eligible seat again: the earlier cases left it spectating, and the seat would then be filtered out before it is ever locked)
psqlq -c "update public.players set spectator = false where id = '$CLAIMANT'" >/dev/null
start_gate
worker "seatlock" -v ON_ERROR_STOP=1 -X -q -c "
  begin;
  select 1 from public.players where id = '$CLAIMANT' for update;
  select pg_advisory_xact_lock($GATE);
  commit;" >/dev/null 2>&1 &
SEATLOCK_PID=$!
wait_for "the seat lock is held (case H2)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-seatlock' and wait_event_type = 'Lock' and wait_event = 'advisory')"
OUT_H2="$OUT_DIR/out_h2"
worker "claim2" -v ON_ERROR_STOP=1 -X -q -t -A -c "select public.claim_host_transfer('$GH', '$CLAIMANT', 'tok-none-$RUN', 60)->>'status'" >"$OUT_H2" 2>&1 &
CLAIM2_PID=$!
# A POSITIVE completion signal: the claim has printed its answer (the absence of its backend would also hold while it has not connected
# yet, or after it timed out waiting for the seat). It must have answered while the seat holder is STILL waiting on the gate.
for _ in $(seq 1 200); do
  grep -q 'no_transfer' "$OUT_H2" 2>/dev/null && break
  sleep 0.1
done
grep -q 'no_transfer' "$OUT_H2" 2>/dev/null || fail "case H2: the claim without a transfer did not answer while the claimant's seat was locked: '$(cat "$OUT_H2")'"
[ "$(psqlq -c "select exists (select 1 from pg_stat_activity where application_name = '$APP-seatlock' and wait_event_type = 'Lock' and wait_event = 'advisory')")" = "t" ] || fail "case H2: the seat holder was no longer waiting on the gate when the claim answered (the claim returned too late to prove it did not queue on the seat)"
reap "$CLAIM2_PID" "claim without a transfer (case H2): $(cat "$OUT_H2")"
[ "$(tr -d '[:space:]' <"$OUT_H2")" = "no_transfer" ] || fail "case H2: expected exactly 'no_transfer', got '$(cat "$OUT_H2")'"
open_gate
reap "$SEATLOCK_PID" "seat lock holder (case H2)"
[ "$(psqlq -c "select host_token from public.games where id = '$GH'")" = "tok-$RUN-h" ] || fail "case H2: a refused claim wrote the host token"

# ---- Case D: a hard game deletion vs a host-left finish (both finish paths) ----------------------------------------------
game_delete_vs_finish() { # label, game id, host id, round id, finish SQL (returns the status)
  local label="$1" game="$2" host="$3" round="$4" finish_sql="$5"
  psqlq <<SQL
insert into public.games (id, title, host_token, game_type, status) values ('$game', 'lock test $label', 'tok-$RUN-$label', 'matching_pairs', 'active');
insert into public.players (id, game_id, name) values ('$host', '$game', 'Host');
update public.games set host_player_id = '$host' where id = '$game';
insert into public.rounds (id, game_id, round_number, status, memory_match_metadata) values ('$round', '$game', 1, 'active', '{"gridSizePairs":4,"pairs":[],"playerBoards":[]}');
SQL
  start_gate
  # The deletion's order: the games row first, the cascade to the rounds after (here separated by the gate).
  worker "del$label" -v ON_ERROR_STOP=1 -X -q -c "
    begin;
    select 1 from public.games where id = '$game' for update;
    select pg_advisory_xact_lock($GATE);
    delete from public.games where id = '$game';
    commit;" >/dev/null 2>&1 &
  local del_pid=$!
  wait_for "the deletion holds the games row ($label)" "select exists (select 1 from pg_stat_activity where application_name = '$APP-del$label' and wait_event_type = 'Lock' and wait_event = 'advisory')"
  local out="$OUT_DIR/out_d$label"
  worker "find$label" -v ON_ERROR_STOP=1 -X -q -t -A -c "$finish_sql" >"$out" 2>&1 &
  local fin_pid=$!
  wait_blocked "the host-left finish waits for the deletion ($label)" "find$label" "del$label"
  open_gate
  reap "$del_pid" "game deletion ($label): it must not be a deadlock victim"
  reap "$fin_pid" "host-left finish ($label): $(cat "$out")"
  [ "$(tr -d '[:space:]' <"$out")" = "game_missing" ] || fail "case D ($label): expected game_missing after the deletion, got '$(cat "$out")'"
  [ "$(psqlq -c "select count(*) from public.games where id = '$game'")" = "0" ] || fail "case D ($label): the game was not deleted"
}
game_delete_vs_finish D1 "$GD1" "$DH1" "$DR1" "select public.end_game_if_host_alone('$GD1', '$DH1', null, 1, false)->>'status'"
game_delete_vs_finish D2 "$GD2" "$DH2" "$DR2" "select public.remove_player_if_game_open('$GD2', '$DH2', null, true, 1, false)->>'status'"

echo "ok"
