#!/usr/bin/env node
// Deploy-order gate: wait until the database functions the NEW image calls exist on the target project.
//
// Why: `build-push-image.yml` redeploys the instance as soon as the image is pushed, while the `migrate` job of ci.yml
// applies supabase/migrations in a separate workflow. An image that calls a function its database does not have yet
// (e.g. Word Tiles' apply_scrabble_move) would fail every move in the gap. The redeploy step runs after this gate, so a
// migration that is late waits and a migration that failed blocks activation (the step fails after the timeout).
//
// How: PostgREST resolves `POST /rest/v1/rpc/<fn>` by name and argument names. A function that is not installed answers
// 404 / PGRST202; an installed one that the publishable key may not execute (every function listed here revokes it) answers
// 401/403 / 42501 (or anything else). Only PGRST202 counts as "missing", so the probe needs no secret and never runs the
// function. Its schema cache reloads after the migration, which the polling absorbs.
//
// Add an entry for every future migration whose function the app starts calling (migration = the version that creates it).
//
// Usage: SUPABASE_URL=... SUPABASE_ANON_KEY=... node scripts/wait-for-db-functions.mjs [--timeout-seconds 900]

export const REQUIRED_DB_FUNCTIONS = [
  {
    migration: '20261204200000_finish_scrabble_session.sql',
    fn: 'apply_scrabble_move',
    args: {
      p_game_id: 'GATEPROBE',
      p_expected_updated_at: '1970-01-01T00:00:00Z',
      p_session_patch: {},
      p_state_writes: [],
      p_start_turn_clock: false,
    },
  },
  {
    migration: '20261204200000_finish_scrabble_session.sql',
    fn: 'finish_scrabble_session',
    args: {
      p_game_id: 'GATEPROBE',
      p_expected_updated_at: '1970-01-01T00:00:00Z',
      p_session_patch: {},
      p_state_writes: [],
    },
  },
]
// 20261204190000_scrabble_sessions_bump_version.sql is a trigger (not callable over REST). `supabase db push` applies
// migrations in version order, so it has been applied whenever the later 20261204200000 functions above exist.

/** True when the function is installed (anything but PostgREST's "no such function"). */
export async function functionInstalled(baseUrl, anonKey, { fn, args }, fetchImpl = fetch) {
  const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: anonKey, authorization: `Bearer ${anonKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  })
  if (res.status !== 404) return true
  const body = await res.json().catch(() => ({}))
  return body?.code !== 'PGRST202'
}

export async function missingFunctions(baseUrl, anonKey, required = REQUIRED_DB_FUNCTIONS, fetchImpl = fetch) {
  const missing = []
  for (const entry of required) {
    if (!(await functionInstalled(baseUrl, anonKey, entry, fetchImpl))) missing.push(entry)
  }
  return missing
}

async function main() {
  const baseUrl = process.env.SUPABASE_URL
  const anonKey = process.env.SUPABASE_ANON_KEY
  if (!baseUrl || !anonKey) {
    console.error('SUPABASE_URL and SUPABASE_ANON_KEY are required.')
    process.exit(2)
  }
  const flag = process.argv.indexOf('--timeout-seconds')
  const timeoutMs = (flag > -1 ? Number(process.argv[flag + 1]) : 900) * 1000
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const missing = await missingFunctions(baseUrl, anonKey)
    if (missing.length === 0) {
      console.log(`All ${REQUIRED_DB_FUNCTIONS.length} required database functions are installed.`)
      return
    }
    const list = missing.map((m) => `${m.fn} (${m.migration})`).join(', ')
    if (Date.now() >= deadline) {
      console.error(`::error::Not activating the image: database functions missing after ${timeoutMs / 1000}s: ${list}. The DB Migrate job has not applied them (failed, skipped or still queued).`)
      process.exit(1)
    }
    console.log(`Waiting for migrations to apply: ${list}`)
    await new Promise((r) => setTimeout(r, 15000))
  }
}

import { pathToFileURL } from 'node:url'
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
