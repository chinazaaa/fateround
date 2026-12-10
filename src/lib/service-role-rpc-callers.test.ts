// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
  claim_host_transfer: { 'src/app/api/games/[code]/claim-host/route.ts': 1 },
}

/**
 * The number of `<expr>.rpc('fn', …)` call expressions per function name in `source`, found with the TypeScript parser, so formatting
 * does not matter (a comment or line break between the parts of the call is still one call; the text of a comment or a string that
 * merely contains `.rpc('fn')` is not a call) and an escaped literal (`'remove_player_if_game_\u006fpen'`) counts under its DECODED
 * name. Every file is parsed (no text prefilter: an escape hides the name from a text search), with the grammar its extension
 * selects (a `.ts` file must not be read as TSX: `<T>x` is a type assertion there). The name must be a string literal (a template
 * without substitutions counts).
 */
/** The expression inside any parentheses, non-null assertion or type assertion: `(client.rpc)('f')`, `client.rpc!('f')` and `(client.rpc as T)('f')` call the same method as `client.rpc('f')`. */
const unwrap = (node: ts.Expression): ts.Expression => {
  let n = node
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isTypeAssertionExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    // An instantiation expression (TS 4.7): `(client.rpc<T>)('f')` calls rpc with the literal name too.
    ts.isExpressionWithTypeArguments(n)
  )
    n = n.expression
  return n
}

function rpcCallCounts(source: string, fileName = 'x.ts'): Record<string, number> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)
  const counts: Record<string, number> = {}
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      const isRpc =
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'rpc') ||
        (ts.isElementAccessExpression(callee) &&
          ts.isStringLiteralLike(unwrap(callee.argumentExpression)) &&
          (unwrap(callee.argumentExpression) as ts.StringLiteralLike).text === 'rpc')
      const first = node.arguments[0] && unwrap(node.arguments[0])
      if (isRpc && first && ts.isStringLiteralLike(first)) counts[first.text] = (counts[first.text] ?? 0) + 1
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return counts
}

const countRpcCalls = (source: string, fn: string, fileName = 'x.ts'): number =>
  rpcCallCounts(source, fileName)[fn] ?? 0

// Not source: dependencies (a mobile or package install can carry thousands of files), wherever they sit.
const DEPENDENCY_DIR = 'node_modules'
// Not source: build output. Skipped by LOCATION, never by name alone: such a directory is output only directly inside a package
// (a directory holding a package.json: apps/mobile, packages/shared), while the same name inside the web app's `src` is a route
// segment (src/app/api/monopoly/build) whose RPC calls are production code.
const BUILD_OUTPUT_DIRS = new Set(['dist', 'build', '.next', '.expo', 'ios', 'android', 'coverage'])

/** The sources the root tsconfig compiles (`allowJs`: TypeScript `.ts`, `.tsx`, `.mts`, `.cts` and JavaScript `.js`, `.jsx`, `.mjs`, `.cjs`), minus test files. */
const isAuditedSource = (name: string): boolean =>
  /\.(?:[mc]?[jt]s|[jt]sx)$/.test(name) && !/\.test\.(?:[mc]?[jt]s|[jt]sx)$/.test(name)

function sourceFiles(dir: string, out: string[] = []): string[] {
  const isPackageRoot = existsSync(join(dir, 'package.json'))
  for (const name of readdirSync(dir)) {
    if (name === DEPENDENCY_DIR || (isPackageRoot && BUILD_OUTPUT_DIRS.has(name))) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) sourceFiles(full, out)
    else if (isAuditedSource(name)) out.push(full)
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
    `(c.rpc)('f', {})`,
    `((c.rpc))('f')`,
    `c.rpc(('f'), {})`,
    `(c.rpc)(('f'))`,
    `(c?.rpc)('f')`,
    `(c.rpc<Args>)('f', {})`,
    `(c.rpc<Args, Res>)?.('f')`,
    `((c.rpc<Args>))('f')`,
    `c[('rpc')]('f')`,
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
  it('counts an escaped literal under its decoded name', () => {
    expect(countRpcCalls(`client.rpc('remove_player_if_game_\\u006fpen', args)`, 'remove_player_if_game_open')).toBe(1)
  })
  it('reads a .ts file as TypeScript, not TSX (a type assertion does not swallow the next call)', () => {
    const src = `const typed = <Client>client\ntyped.rpc('f')`
    expect(countRpcCalls(src, 'f', 'x.ts')).toBe(1)
  })
  it('counts a call through a non-null assertion or a type assertion', () => {
    expect(countRpcCalls(`client.rpc!('f', args)`, 'f')).toBe(1)
    expect(countRpcCalls(`(client.rpc as Fn)('f', args)`, 'f')).toBe(1)
    expect(countRpcCalls(`client['rpc']!('f', args)`, 'f')).toBe(1)
  })
  it('counts every call', () => {
    expect(countRpcCalls(`a.rpc('f'); b.rpc('f'); c.rpc('g')`, 'f')).toBe(2)
  })
})

describe('the file discovery', () => {
  it('finds .ts, .tsx, .mts, .cts, .js, .jsx, .mjs and .cjs sources (not tests, not skipped directories) and parses them with the RPC matcher', () => {
    const root = mkdtempSync(join(tmpdir(), 'rpc-audit-'))
    try {
      mkdirSync(join(root, 'lib'))
      mkdirSync(join(root, 'node_modules'))
      writeFileSync(join(root, 'lib', 'a.ts'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'b.tsx'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'helper.mts'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'helper.cts'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'plain.js'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'view.jsx'), `const v = <div>{c.rpc('f')}</div>`)
      writeFileSync(join(root, 'lib', 'esm.mjs'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'cjs.cjs'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'plain.test.js'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'helper.test.mts'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'a.test.ts'), `c.rpc('f')`)
      writeFileSync(join(root, 'lib', 'notes.md'), `c.rpc('f')`)
      writeFileSync(join(root, 'node_modules', 'dep.mts'), `c.rpc('f')`)
      // A route segment named like a build-output directory is production code (not inside a package root)...
      mkdirSync(join(root, 'app', 'api', 'build'), { recursive: true })
      writeFileSync(join(root, 'app', 'api', 'build', 'route.ts'), `c.rpc('f')`)
      mkdirSync(join(root, 'app', 'api', 'dist'), { recursive: true })
      writeFileSync(join(root, 'app', 'api', 'dist', 'route.ts'), `c.rpc('f')`)
      // ...while a package's own output directories and every dependency directory (at any depth) are not source.
      mkdirSync(join(root, 'pkg', 'build'), { recursive: true })
      mkdirSync(join(root, 'pkg', 'dist'), { recursive: true })
      mkdirSync(join(root, 'pkg', 'src', 'node_modules'), { recursive: true })
      writeFileSync(join(root, 'pkg', 'package.json'), '{}')
      writeFileSync(join(root, 'pkg', 'build', 'out.js'), `c.rpc('f')`)
      writeFileSync(join(root, 'pkg', 'dist', 'out.js'), `c.rpc('f')`)
      writeFileSync(join(root, 'pkg', 'src', 'node_modules', 'dep.js'), `c.rpc('f')`)
      writeFileSync(join(root, 'pkg', 'src', 'real.ts'), `c.rpc('f')`)
      const found = sourceFiles(root)
        .map((f) => relative(root, f).split(sep).join('/'))
        .sort()
      expect(found).toEqual([
        'app/api/build/route.ts',
        'app/api/dist/route.ts',
        'lib/a.ts',
        'lib/b.tsx',
        'lib/cjs.cjs',
        'lib/esm.mjs',
        'lib/helper.cts',
        'lib/helper.mts',
        'lib/plain.js',
        'lib/view.jsx',
        'pkg/src/real.ts',
      ])
      const total = found.reduce((n, f) => n + countRpcCalls(readFileSync(join(root, f), 'utf8'), 'f', f), 0)
      expect(total).toBe(11)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('service-role-only database functions', () => {
  // The web app AND every other client of the same database (the mobile app, the shared packages): a mobile module that calls one of
  // these would meet the permission error only when it runs that path, so it is part of the inventory, not exempt from it.
  const files = ['src', 'apps/mobile', 'packages'].flatMap((root) => {
    const dir = join(process.cwd(), root)
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? sourceFiles(dir) : []
  })

  // Each file is parsed once; the counts are looked up per audited function below.
  const parsed = files.map((f) => ({
    path: relative(process.cwd(), f).split(sep).join('/'),
    counts: rpcCallCounts(readFileSync(f, 'utf8'), f),
  }))

  it.each(Object.entries(ALLOWED))('%s is called only from the audited call sites', (fn, allowed) => {
    const callers: Record<string, number> = {}
    for (const { path, counts } of parsed) if ((counts[fn] ?? 0) > 0) callers[path] = counts[fn]
    expect(callers).toEqual(allowed)
  })
})
