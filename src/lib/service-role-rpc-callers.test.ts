// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * These database functions are granted to service_role ONLY (their migrations revoke them from public, anon and
 * authenticated): a call through the anon client fails at runtime, and does so only on the rarely-taken path that
 * reaches it (an expired room, a lost finish race). So every call site is pinned here: a new one must be added to
 * the list, which is the moment to check it runs on a service-role client. The inventory counts the literal call
 * expressions per file (a second call in an audited file is as unreviewed as a call in a new file).
 */
const ALLOWED: Record<string, Record<string, number>> = {
  settle_host_leave: { 'src/app/api/players/route.ts': 1 },
  end_game_if_host_alone: { 'src/app/api/players/route.ts': 1 },
  remove_player_if_game_open: { 'src/lib/codewords.ts': 1 },
  delete_seat_if_game_open: { 'src/lib/seat-removal.ts': 1 },
}

/** A literal `.rpc('fn', …)` call: whitespace may sit before the parenthesis and between it and the name (`.rpc ('fn'`). */
function rpcCallPattern(fn: string): RegExp {
  return new RegExp(`\\.rpc\\s*\\(\\s*['"\`]${fn}['"\`]`, 'g')
}

// Not source: dependencies and build output (a mobile or package install can carry thousands of files).
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', '.next', '.expo', 'ios', 'android', 'coverage'])

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name)) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) sourceFiles(full, out)
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full)
  }
  return out
}

describe('the RPC call matcher', () => {
  it.each([`.rpc('f', {})`, `.rpc ('f', {})`, `.rpc(\n 'f',`, `.rpc\n(\n"f"`, '.rpc(`f`)'])(
    'counts %j as a call of f',
    (src) => {
      expect(src.match(rpcCallPattern('f'))).toHaveLength(1)
    }
  )
  it('does not count another function that merely starts with the name', () => {
    expect(`.rpc('fg', {})`.match(rpcCallPattern('f'))).toBeNull()
  })
})

describe('service-role-only database functions', () => {
  // The web app AND every other client of the same database (the mobile app, the shared packages): a mobile module that calls one of
  // these would meet the permission error only when it runs that path, so it is part of the inventory, not exempt from it.
  const files = ['src', 'apps/mobile', 'packages'].flatMap((root) => {
    const dir = join(process.cwd(), root)
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? sourceFiles(dir) : []
  })

  it.each(Object.entries(ALLOWED))('%s is called only from the audited call sites', (fn, allowed) => {
    const pattern = rpcCallPattern(fn)
    const callers: Record<string, number> = {}
    for (const f of files) {
      const count = (readFileSync(f, 'utf8').match(pattern) ?? []).length
      if (count > 0) callers[relative(process.cwd(), f).split(sep).join('/')] = count
    }
    expect(callers).toEqual(allowed)
  })
})
