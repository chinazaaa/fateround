import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * Play Again reuses the game id (and can reuse the turn index) with a NEW word_rush_sessions row, so every UPDATE of a
 * session row made by code that inspected a session must name that session's id: a stale call then matches nothing.
 *
 * Audited on the TypeScript syntax tree (not on the text): a comment between the calls, a commented-out predicate or an
 * odd layout cannot hide an unbound update or fake a bound one. Only real `.update(...)` chains rooted at
 * `from('word_rush_sessions')` are inspected, and only their real `.eq('id', <session id>)` calls count.
 */
const FILE = join(process.cwd(), 'src', 'lib', 'word-rush-server.ts')
const source = ts.createSourceFile(FILE, readFileSync(FILE, 'utf8'), ts.ScriptTarget.Latest, true)

type Chain = { calls: Array<{ name: string; args: ts.NodeArray<ts.Expression> }>; fn: string; text: string }

/** Strips the wrappers that do not change what an expression IS: `(x)`, `x!`, `x as T`. */
function unwrap(node: ts.Expression): ts.Expression {
  let n = node
  while (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n)) n = n.expression
  return n
}

/** `x.name` and `x['name']` (a string-literal key) are the same member access: its name and receiver, or null. */
function memberOf(e: ts.Node): { name: string; receiver: ts.Expression } | null {
  if (ts.isPropertyAccessExpression(e)) return { name: e.name.text, receiver: e.expression }
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
    return { name: e.argumentExpression.text, receiver: e.expression }
  }
  return null
}

/**
 * The initializer of the variable this identifier REFERS to, resolved through its lexical scope: the nearest enclosing block (or
 * file) that declares the name before the use, stopping at a function whose parameter shadows it. Two functions that declare the
 * same name for different tables each resolve to their own declaration.
 */
function localInitializer(id: ts.Identifier): ts.Expression | undefined {
  const declares = (statement: ts.Statement): ts.Expression | undefined | null => {
    if (!ts.isVariableStatement(statement) || statement.getStart() >= id.getStart()) return null
    for (const d of statement.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === id.text) {
        // A MUTABLE builder may be reassigned to another table before the update, so its initializer proves nothing: the audit
        // fails loudly instead of guessing (use a `const` builder).
        if (!(statement.declarationList.flags & ts.NodeFlags.Const) && d.initializer) {
          throw new Error(
            `cannot determine the table of the mutable query builder '${id.text}' (declared with let/var)`
          )
        }
        return d.initializer
      }
    }
    return null
  }
  for (let n: ts.Node | undefined = id.parent; n; n = n.parent) {
    if (ts.isFunctionLike(n) && n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === id.text))
      return undefined
    if (ts.isBlock(n) || ts.isSourceFile(n) || ts.isModuleBlock(n)) {
      // the latest declaration in this scope that precedes the use
      let found: ts.Expression | undefined | null = null
      for (const st of n.statements) {
        const d = declares(st)
        if (d !== null) found = d
      }
      if (found !== null) return found
    }
  }
  return undefined
}

/** The calls of one method chain, outermost first, down to the receiver that is not itself a call (parentheses are seen through). */
function chainOf(top: ts.CallExpression): Chain['calls'] {
  const calls: Chain['calls'] = []
  let node: ts.Expression = top
  let hops = 0
  for (;;) {
    node = unwrap(node)
    // A LOCAL query builder (`const rows = supabase.from('word_rush_sessions')` ... `rows.update(p)`) is followed to its initializer.
    if (ts.isIdentifier(node) && hops < 4) {
      const init = localInitializer(node)
      if (init) {
        hops += 1
        node = init
        continue
      }
    }
    if (!ts.isCallExpression(node)) break
    // The called METHOD may be parenthesized too: `(x.update)(patch)`.
    const method = memberOf(unwrap(node.expression))
    if (!method) break
    calls.push({ name: method.name, args: node.arguments })
    node = method.receiver
  }
  return calls
}

function enclosingFunction(node: ts.Node): string {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text
  }
  return '<top level>'
}

/** Every chain that starts at `from('word_rush_sessions')` and contains an `.update(...)`, in the given source file. */
function sessionUpdateChains(sf: ts.SourceFile): Chain[] {
  const out: Chain[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      // Only the OUTERMOST call of a chain: climb through parentheses / `!` / `as`; its parent is not a property access
      // whose receiver it is.
      let top: ts.Node = node
      while (
        top.parent &&
        (ts.isParenthesizedExpression(top.parent) ||
          ts.isNonNullExpression(top.parent) ||
          ts.isAsExpression(top.parent))
      ) {
        top = top.parent
      }
      const parent = top.parent
      const isInner = parent !== undefined && memberOf(parent) !== null && memberOf(parent)!.receiver === top
      if (!isInner) {
        const calls = chainOf(node)
        const from = calls.find(
          (c) =>
            c.name === 'from' &&
            c.args[0] &&
            ts.isStringLiteralLike(unwrap(c.args[0])) &&
            (unwrap(c.args[0]) as ts.StringLiteralLike).text === 'word_rush_sessions'
        )
        if (from && calls.some((c) => c.name === 'update')) {
          out.push({ calls, fn: enclosingFunction(node), text: node.getText(sf).replace(/\s+/g, ' ') })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

/** The member names that hold a SESSION id, by receiver: `session.id` and `pending.session_id` (the round-finalize marker). */
const SESSION_ID_MEMBERS: Record<string, string> = { session: 'id', pending: 'session_id' }

/** True when the expression is a property access `<session | pending>.<id | session_id>` on the syntax tree (spacing is irrelevant). */
function namesSessionId(expr: ts.Expression): boolean {
  // `session.id`, `session['id']`, `(session).id` ... are all the same member access (memberOf sees through dot and literal-bracket).
  const m = memberOf(unwrap(expr))
  if (!m) return false
  const receiver = unwrap(m.receiver)
  return ts.isIdentifier(receiver) && SESSION_ID_MEMBERS[receiver.text] === m.name
}

/** True when the chain has a real `.eq('id', <expression naming a session id>)` call. */
function bindsSessionId(chain: Chain): boolean {
  return chain.calls.some(
    (c) =>
      c.name === 'eq' &&
      c.args.length === 2 &&
      ts.isStringLiteralLike(unwrap(c.args[0])) &&
      (unwrap(c.args[0]) as ts.StringLiteralLike).text === 'id' &&
      namesSessionId(c.args[1])
  )
}

describe('word_rush_sessions writes in word-rush-server.ts', () => {
  const chains = sessionUpdateChains(source)

  it('finds the statements', () => {
    expect(chains.length).toBeGreaterThanOrEqual(9)
  })

  it('every update names the session id, except the one initialization that replaces the row on purpose', () => {
    const unbound = chains.filter((c) => !bindsSessionId(c))
    // The exception creates the session state from the host's start request (it replaces the whole row on purpose): one
    // call site, in the initialization function, updating with the prepared `row`.
    expect(unbound.map((c) => c.fn)).toEqual(['initializeWordRushGame'])
    const update = unbound[0].calls.find((c) => c.name === 'update')!
    expect(update.args[0].getText(source)).toBe('row')
  })

  it.each(chains.map((c) => [c.text.slice(0, 80), c] as const))('%s', (_label, chain) => {
    if (!bindsSessionId(chain)) expect(chain.fn).toBe('initializeWordRushGame')
  })
})

describe('the scanner itself (self-checks on synthetic sources, through the same functions)', () => {
  const scan = (code: string) => sessionUpdateChains(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true))

  it('a comment-separated update with a commented-out predicate is found and is NOT bound', () => {
    const found = scan("await supabase.from('word_rush_sessions') /* c */ .update(patch) // .eq('id', session.id)\n")
    expect(found).toHaveLength(1)
    expect(bindsSessionId(found[0])).toBe(false)
  })

  it('an update through a PARENTHESIZED receiver is found and rejected as unbound', () => {
    const found = scan("void (supabase.from('word_rush_sessions')).update(patch).eq('game_id', gameId)\n")
    expect(found).toHaveLength(1)
    expect(bindsSessionId(found[0])).toBe(false)
    const wrapped = scan("void ((supabase.from('word_rush_sessions').update(patch)).eq('game_id', gameId))\n")
    expect(wrapped).toHaveLength(1)
    expect(bindsSessionId(wrapped[0])).toBe(false)
  })

  it('a literal BRACKET method call is the same as the dot form: found and rejected as unbound', () => {
    const found = scan("void supabase.from('word_rush_sessions')['update'](patch).eq('game_id', gameId)\n")
    expect(found).toHaveLength(1)
    expect(bindsSessionId(found[0])).toBe(false)
    const viaFrom = scan("void supabase['from']('word_rush_sessions').update(patch).eq('game_id', gameId)\n")
    expect(viaFrom).toHaveLength(1)
    const bound = scan("void supabase.from('word_rush_sessions')['update'](p)['eq']('id', session.id)\n")
    expect(bound).toHaveLength(1)
    expect(bindsSessionId(bound[0])).toBe(true)
  })

  it('an update through a LOCAL query builder is followed to its table: found, unbound unless it names the session id', () => {
    const unbound = scan(
      "async function f() { const rows = supabase.from('word_rush_sessions'); await rows.update(patch).eq('game_id', gameId) }"
    )
    expect(unbound).toHaveLength(1)
    expect(bindsSessionId(unbound[0])).toBe(false)
    const bound = scan(
      "async function f() { const rows = supabase.from('word_rush_sessions'); await rows.update(patch).eq('id', session.id) }"
    )
    expect(bound).toHaveLength(1)
    expect(bindsSessionId(bound[0])).toBe(true)
    // ...and a local builder of ANOTHER table is not a session write.
    expect(
      scan("async function f() { const rows = supabase.from('games'); await rows.update(p).eq('id', x) }")
    ).toHaveLength(0)
  })

  it('a MUTABLE (let) query builder is not guessed from its initializer: the audit fails explicitly', () => {
    expect(() =>
      scan(
        "async function f() { let rows = supabase.from('games'); rows = supabase.from('word_rush_sessions'); await rows.update(p).eq('game_id', gameId) }"
      )
    ).toThrow(/mutable query builder 'rows'/)
    // ...while a const builder (the controls above) is still followed
    expect(
      scan(
        "async function f() { const rows = supabase.from('word_rush_sessions'); await rows.update(p).eq('id', session.id) }"
      )
    ).toHaveLength(1)
  })

  it("a same-named builder in two functions resolves to each function's OWN declaration", () => {
    const found = scan(
      "async function a() { const rows = supabase.from('games'); await rows.update(p).eq('id', x) }\n" +
        "async function b() { const rows = supabase.from('word_rush_sessions'); await rows.update(p).eq('game_id', gameId) }"
    )
    // only the Word Rush update is found, and it is rejected as unbound (the first declaration is not used for both)
    expect(found).toHaveLength(1)
    expect(found[0].fn).toBe('b')
    expect(bindsSessionId(found[0])).toBe(false)
    // ...and in the opposite order
    const reversed = scan(
      "async function b() { const rows = supabase.from('word_rush_sessions'); await rows.update(p).eq('game_id', gameId) }\n" +
        "async function a() { const rows = supabase.from('games'); await rows.update(p).eq('id', x) }"
    )
    expect(reversed).toHaveLength(1)
    expect(reversed[0].fn).toBe('b')
  })

  it('a PARENTHESIZED table argument is the same table: found and rejected as unbound', () => {
    const found = scan("void supabase.from(('word_rush_sessions')).update(patch).eq('game_id', gameId)\n")
    expect(found).toHaveLength(1)
    expect(bindsSessionId(found[0])).toBe(false)
    const asCast = scan("void supabase.from('word_rush_sessions' as string).update(patch).eq('game_id', gameId)\n")
    expect(asCast).toHaveLength(1)
  })

  it('a PARENTHESIZED called method is seen through as well', () => {
    const found = scan("void (supabase.from('word_rush_sessions').update)(patch).eq('game_id', gameId)\n")
    expect(found).toHaveLength(1)
    expect(bindsSessionId(found[0])).toBe(false)
    const bound = scan("void (supabase.from('word_rush_sessions').update)(patch).eq('id', session.id)\n")
    expect(bound).toHaveLength(1)
    expect(bindsSessionId(bound[0])).toBe(true)
  })

  it('a bound update is recognised whatever its spacing or parentheses, by receiver and member', () => {
    for (const bound of [
      "supabase.from('word_rush_sessions').update(p).eq('id', session.id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', session . id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', (session.id))",
      "supabase.from('word_rush_sessions').update(p).eq('id', pending.session_id)",
      "(supabase.from('word_rush_sessions')).update(p).eq('id', session.id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', (session).id)",
      "supabase.from('word_rush_sessions').update(p).eq(('id'), session.id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', session['id'])",
      "supabase.from('word_rush_sessions').update(p).eq('id', pending['session_id'])",
      "supabase.from('word_rush_sessions').update(p).eq('id', (pending).session_id)",
    ]) {
      const found = scan(bound)
      expect(found, bound).toHaveLength(1)
      expect(bindsSessionId(found[0]), bound).toBe(true)
    }
  })

  it('a different receiver or member does not bind the session', () => {
    for (const unbound of [
      "supabase.from('word_rush_sessions').update(p).eq('id', other.id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', session.game_id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', (other).id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', other['id'])",
      "supabase.from('word_rush_sessions').update(p).eq('id', session['game_id'])",
      "supabase.from('word_rush_sessions').update(p).eq('id', pending.id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', session)",
      "supabase.from('word_rush_sessions').update(p).eq('game_id', session.id)",
      "supabase.from('word_rush_sessions').update(p).eq('id', 'session.id')",
    ]) {
      const found = scan(unbound)
      expect(found, unbound).toHaveLength(1)
      expect(bindsSessionId(found[0]), unbound).toBe(false)
    }
  })
})
