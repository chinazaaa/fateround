#!/usr/bin/env bash
# Image activation gate: succeed only once every named database function is visible to PostgREST on the target project.
#
#   wait-for-db-functions.sh <supabase-url> <publishable-key> <function>...
#
# DB Migrate (ci.yml) and Build & Push Image (build-push-image.yml) run independently on the same push, so the new image
# can be ready before its migrations land (or stay unapplied when the revoke guard rejects them). The app then answers a
# retryable 503 to valid game actions. This script runs BEFORE the redeploy step: while it fails the previous image keeps
# serving.
#
# The probe is a bare POST to /rest/v1/rpc/<fn> with the publishable (anon) key. Game functions are granted to service_role
# only, so a function that EXISTS answers a permission error (401/403) before anything runs, and one that is not in the
# PostgREST schema cache answers 404 / PGRST202. Nothing is executed and no service credential is needed. Network errors
# and 5xx fail closed (retried until the deadline).
#
# DB_GATE_TIMEOUT_SECONDS (default 1500) and DB_GATE_INTERVAL_SECONDS (default 20) bound the wait.
set -euo pipefail

if [ "$#" -lt 3 ]; then
  echo "usage: $0 <supabase-url> <publishable-key> <function>..." >&2
  exit 2
fi
url="${1%/}"
key="$2"
shift 2

timeout_s="${DB_GATE_TIMEOUT_SECONDS:-1500}"
interval_s="${DB_GATE_INTERVAL_SECONDS:-20}"
deadline=$((SECONDS + timeout_s))

# prints "present" or the reason it is not
probe() {
  local fn="$1" body code
  body="$(mktemp)"
  code="$(curl -sS -o "$body" -w '%{http_code}' --max-time 20 -X POST \
    -H "apikey: $key" -H 'Content-Type: application/json' -d '{}' \
    "$url/rest/v1/rpc/$fn" 2>/dev/null || true)"
  if [ -z "$code" ] || [ "$code" = "000" ]; then
    echo "no answer from PostgREST"
  elif [ "$code" = "404" ] || grep -q 'PGRST202' "$body"; then
    echo "not in the PostgREST schema cache (HTTP $code)"
  elif [ "$code" -ge 500 ]; then
    echo "PostgREST answered HTTP $code"
  else
    echo "present"
  fi
  rm -f "$body"
}

while true; do
  missing=""
  for fn in "$@"; do
    state="$(probe "$fn")"
    [ "$state" = "present" ] || missing="$missing  $fn: $state"$'\n'
  done
  if [ -z "$missing" ]; then
    echo "All required database functions are available: $*"
    exit 0
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "::error::Refusing to activate the new image: required database functions are not available after ${timeout_s}s. The previous image keeps running."
    printf '%s' "$missing"
    echo "Apply the pending migrations (the DB Migrate job; an unacknowledged revoke needs MOBILE_ROLLOUT_ACK), then re-run this workflow."
    exit 1
  fi
  echo "Waiting for database functions (retry in ${interval_s}s):"
  printf '%s' "$missing"
  sleep "$interval_s"
done
