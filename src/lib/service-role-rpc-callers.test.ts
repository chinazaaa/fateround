// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'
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
  reopen_host_ended_game_for_play_again: { 'src/app/api/games/[code]/play-again/route.ts': 1 },
}

/**
 * The number of `<expr>.rpc('fn', …)` call expressions in `source`, found with the TypeScript parser, so formatting does not
 * matter (a comment or line break between the parts of the call is still one call; the text of a comment or a string that
 * merely contains `.rpc('fn')` is not a call). The name must be a string literal (a template without substitutions counts).
 */
function countRpcCalls(source: string, fn: string, fileName = 'x.tsx'): number {
  // The function name has to appear in the text for the file to hold such a call: skip the parse for every other file.
  if (!source.includes(fn)) return 0
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let count = 0
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const isRpc =
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'rpc') ||
        (ts.isElementAccessExpression(callee) &&
          ts.isStringLiteralLike(callee.argumentExpression) &&
          callee.argumentExpression.text === 'rpc')
      const first = node.arguments[0]
      if (isRpc && first && ts.isStringLiteralLike(first) && first.text === fn) count++
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return count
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
  it.each([
    `c.rpc('f', {})`,
    `c.rpc ('f', {})`,
    `c.rpc(\n 'f',`,
    `c.rpc\n(\n"f")`,
    'c.rpc(`f`)',
    `c.rpc /* why */ ('f', {})`,
    `c.rpc(/* why */ 'f', {})`,
    `c?.rpc('f')`,
    `c['rpc']('f')`,
  ])('counts %j as a call of f', (src) => {
    expect(countRpcCalls(src, 'f')).toBe(1)
  })
  it.each([
    `// c.rpc('f', {})`,
    `/* c.rpc('f', {}) */ g()`,
    `const s = "c.rpc('f')"`,
    `c.rpc('fg', {})`,
    `c.rpc(name)`,
    `c.other('f')`,
  ])('does not count %j', (src) => {
    expect(countRpcCalls(src, 'f')).toBe(0)
  })
  it('counts every call', () => {
    expect(countRpcCalls(`a.rpc('f'); b.rpc('f'); c.rpc('g')`, 'f')).toBe(2)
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
    const callers: Record<string, number> = {}
    for (const f of files) {
      const count = countRpcCalls(readFileSync(f, 'utf8'), fn, f)
      if (count > 0) callers[relative(process.cwd(), f).split(sep).join('/')] = count
    }
    expect(callers).toEqual(allowed)
  })
})
