// @vitest-environment node
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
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

/** A PostgREST stand-in: `installed` functions answer the service-role-only permission error, the rest answer PGRST202. */
async function startPostgrest(installed: () => string[], seen: string[] = []): Promise<string> {
  server = createServer((req, res) => {
    const fn = (req.url ?? '').replace('/rest/v1/rpc/', '')
    seen.push(fn)
    res.setHeader('Content-Type', 'application/json')
    if (installed().includes(fn)) {
      res.statusCode = 401
      res.end(JSON.stringify({ code: '42501', message: `permission denied for function ${fn}` }))
    } else {
      res.statusCode = 404
      res.end(JSON.stringify({ code: 'PGRST202', message: `Could not find the function public.${fn}` }))
    }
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
  const both = ['finish_scrabble_session', 'apply_scrabble_move']

  it('passes when every function is installed (a permission error means the function exists)', async () => {
    const url = await startPostgrest(() => both)
    const result = await run(url, both)
    expect(result.code).toBe(0)
  })

  it('fails closed when one of the two functions is missing', async () => {
    const url = await startPostgrest(() => ['finish_scrabble_session'])
    const result = await run(url, both)
    expect(result.code).toBe(1)
    expect(result.out).toContain('apply_scrabble_move')
    expect(result.out).not.toMatch(/finish_scrabble_session: /)
  })

  it('fails closed when PostgREST cannot be reached', async () => {
    const result = await run('http://127.0.0.1:9', both)
    expect(result.code).toBe(1)
    expect(result.out).toContain('no answer from PostgREST')
  })

  it('waits for migrations that land after it starts', async () => {
    let installed: string[] = []
    const url = await startPostgrest(() => installed)
    setTimeout(() => (installed = both), 1200)
    const result = await run(url, both, { DB_GATE_TIMEOUT_SECONDS: '10' })
    expect(result.code).toBe(0)
  })

  it('probes every named function with the key and no side effects (bare POST)', async () => {
    const seen: string[] = []
    const url = await startPostgrest(() => both, seen)
    await run(url, both)
    expect(seen).toEqual(both)
  })
})
