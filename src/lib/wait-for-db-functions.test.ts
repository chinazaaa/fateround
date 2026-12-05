import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { functionInstalled, missingFunctions, REQUIRED_DB_FUNCTIONS } from '../../scripts/wait-for-db-functions.mjs'

const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status })

describe('deploy-order gate (scripts/wait-for-db-functions.mjs)', () => {
  const entry = REQUIRED_DB_FUNCTIONS[0]

  it('a function PostgREST does not know (404 / PGRST202) is missing', async () => {
    expect(await functionInstalled('https://x.test', 'k', entry, reply(404, { code: 'PGRST202' }))).toBe(false)
  })

  it('an installed function the publishable key may not run (401/403) is installed', async () => {
    expect(await functionInstalled('https://x.test', 'k', entry, reply(401, { code: '42501' }))).toBe(true)
    expect(await functionInstalled('https://x.test', 'k', entry, reply(403, { code: '42501' }))).toBe(true)
  })

  it('any other 404 (a gateway, a wrong path) is not read as a missing function', async () => {
    expect(await functionInstalled('https://x.test', 'k', entry, reply(404, { code: 'PGRST125' }))).toBe(true)
  })

  it('names exactly the functions still missing', async () => {
    const fetchImpl = async (url: string) =>
      url.endsWith('/apply_scrabble_move')
        ? new Response(JSON.stringify({ code: 'PGRST202' }), { status: 404 })
        : new Response('{}', { status: 401 })
    const missing = await missingFunctions('https://x.test', 'k', REQUIRED_DB_FUNCTIONS, fetchImpl as never)
    expect(missing.map((m: { fn: string }) => m.fn)).toEqual(['apply_scrabble_move'])
  })

  it('lists both Word Tiles functions and the migration that creates them', () => {
    expect(REQUIRED_DB_FUNCTIONS.map((r: { fn: string }) => r.fn).sort()).toEqual([
      'apply_scrabble_move',
      'finish_scrabble_session',
    ])
    for (const r of REQUIRED_DB_FUNCTIONS) {
      expect(readFileSync(`supabase/migrations/${r.migration}`, 'utf8')).toContain(`function public.${r.fn}(`)
    }
  })

  it('the redeploy workflow runs the gate before it activates the image', () => {
    const wf = readFileSync('.github/workflows/build-push-image.yml', 'utf8')
    const gate = wf.indexOf('node scripts/wait-for-db-functions.mjs')
    expect(gate).toBeGreaterThan(-1)
    expect(gate).toBeLessThan(wf.indexOf('Redeploy on the instance (SSM)'))
  })
})
