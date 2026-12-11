// @vitest-environment node
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// The image activation gate (scripts/ci/wait-for-db-functions.sh, run by build-push-image.yml before the redeploy): it must
// pass only when EVERY named function is in the PostgREST schema cache, and fail (leaving the old image running) otherwise.

const script = path.resolve(__dirname, '../../scripts/ci/wait-for-db-functions.sh')

let server: Server | undefined
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
})

/** The real signatures (supabase/migrations/20261204200000_finish_scrabble_session.sql): PostgREST resolves an RPC by body key names. */
const sigs: Record<string, string[]> = {
  finish_scrabble_session: ['p_game_id', 'p_expected_updated_at', 'p_session_patch', 'p_state_writes', 'p_round'],
  apply_scrabble_move: [
    'p_game_id',
    'p_expected_updated_at',
    'p_session_patch',
    'p_state_writes',
    'p_start_turn_clock',
  ],
}
const specs = Object.entries(sigs).map(([fn, params]) => `${fn}:${params.join(',')}`)

/**
 * A PostgREST stand-in that mimics real 12.x behaviour: a rejected key answers 401 PGRST301; a function is found only when the
 * body names exactly its parameters (404 PGRST202 otherwise); a found function that anon cannot execute answers 401 {"code":"42501"}.
 */
async function startPostgrest(
  installed: () => string[],
  seen: string[] = [],
  opts: { badKey?: boolean } = {}
): Promise<string> {
  server = createServer((req, res) => {
    const fn = (req.url ?? '').replace('/rest/v1/rpc/', '')
    seen.push(fn)
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (opts.badKey) {
        res.statusCode = 401
        res.end(JSON.stringify({ code: 'PGRST301', message: 'JWSError JWSInvalidSignature' }))
        return
      }
      let names: string[] = []
      try {
        names = Object.keys(JSON.parse(raw) as Record<string, unknown>).sort()
      } catch {
        // not JSON: no names
      }
      const want = [...(sigs[fn] ?? [])].sort()
      if (installed().includes(fn) && JSON.stringify(names) === JSON.stringify(want)) {
        res.statusCode = 401
        res.end(JSON.stringify({ code: '42501', message: `permission denied for function ${fn}` }))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ code: 'PGRST202', message: `Could not find the function public.${fn}` }))
      }
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}

function run(url: string, fns: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; out: string }>((resolve) => {
    execFile(
      'bash',
      [script, url, 'anon-key', ...fns],
      { env: { ...process.env, DB_GATE_TIMEOUT_SECONDS: '2', DB_GATE_INTERVAL_SECONDS: '1', ...env } },
      (error, stdout, stderr) => {
        const code = error ? ((error as { code?: number }).code ?? 1) : 0
        resolve({ code, out: stdout + stderr })
      }
    )
  })
}

describe('wait-for-db-functions.sh (image activation gate)', () => {
  const both = Object.keys(sigs)

  it('passes when every function is installed (a permission error means the function exists)', async () => {
    const url = await startPostgrest(() => both)
    const result = await run(url, specs)
    expect(result.code).toBe(0)
  })

  it('fails closed when one of the two functions is missing', async () => {
    const url = await startPostgrest(() => ['finish_scrabble_session'])
    const result = await run(url, specs)
    expect(result.code).toBe(1)
    expect(result.out).toContain('apply_scrabble_move')
    expect(result.out).not.toMatch(/finish_scrabble_session: /)
  })

  it('fails closed when PostgREST cannot be reached', async () => {
    const result = await run('http://127.0.0.1:9', specs)
    expect(result.code).toBe(1)
    expect(result.out).toContain('no answer from PostgREST')
  })

  it('waits for migrations that land after it starts', async () => {
    let installed: string[] = []
    const url = await startPostgrest(() => installed)
    setTimeout(() => (installed = both), 1200)
    const result = await run(url, specs, { DB_GATE_TIMEOUT_SECONDS: '10' })
    expect(result.code).toBe(0)
  })

  it('probes every named function exactly once per round with the key', async () => {
    const seen: string[] = []
    const url = await startPostgrest(() => both, seen)
    await run(url, specs)
    expect(seen).toEqual(both)
  })

  it('fails closed on a rejected key (401 PGRST301 is not "present")', async () => {
    const url = await startPostgrest(() => both, [], { badKey: true })
    const result = await run(url, specs)
    expect(result.code).toBe(1)
    expect(result.out).toContain('unexpected answer (HTTP 401)')
  })

  it('fails closed when the parameter names are not sent (PostgREST answers PGRST202 for a bare function name)', async () => {
    const url = await startPostgrest(() => both)
    const result = await run(url, both)
    expect(result.code).toBe(1)
    expect(result.out).toContain('not in the PostgREST schema cache')
  })

  it('sends every parameter name with a JSON null as the body', async () => {
    const bodies: Record<string, string> = {}
    server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        bodies[(req.url ?? '').replace('/rest/v1/rpc/', '')] = raw
        res.statusCode = 401
        res.end(JSON.stringify({ code: '42501' }))
      })
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
    const result = await run(url, specs)
    expect(result.code).toBe(0)
    for (const [fn, params] of Object.entries(sigs)) {
      expect(JSON.parse(bodies[fn]!)).toEqual(Object.fromEntries(params.map((p) => [p, null])))
    }
  })

  it('runs in the workflow before the image is built/pushed and before the redeploy', () => {
    const wf = readFileSync(path.resolve(__dirname, '../../.github/workflows/build-push-image.yml'), 'utf8')
    const at = (needle: string) => {
      const i = wf.indexOf(needle)
      expect(i, `${needle} missing from build-push-image.yml`).toBeGreaterThan(-1)
      return i
    }
    const gate = at('scripts/ci/wait-for-db-functions.sh')
    // `latest` and the SHA tag are pulled by fresh instances, so nothing may be pushed (or registry-authenticated) before the gate passes.
    expect(gate).toBeLessThan(at('Log in to Amazon ECR'))
    expect(gate).toBeLessThan(at('name: Build and push'))
    expect(gate).toBeLessThan(at('name: Redeploy on the instance'))
    // It needs the per-environment URL and key, which the first step (Resolve environment config) exports, and the checked-out script.
    expect(gate).toBeGreaterThan(at('Resolve environment config'))
    expect(gate).toBeGreaterThan(at('actions/checkout@'))
  })
})
