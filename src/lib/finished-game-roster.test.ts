import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

/**
 * Guard: a finished game's roster is immutable.
 *
 * Leaving a game hard-DELETEs the `players` row, and every per-game score table cascades off
 * it — `trivia_answers.player_id references players(id) on delete cascade`, and the same shape
 * everywhere else. Finished screens rank the rows still present and highlight the top one, so
 * when the players above you closed the results screen their scores were ERASED and you were
 * promoted into first. Reported as "I was 5th, the top four left, and it made me the winner".
 *
 * Not cosmetic: `GameFinishPanel` derives `winnerPlayerId` the same way and `PostWinToCommunity`
 * fires on it, so a phantom win reached the community leaderboard.
 *
 * The fix is a no-op removal once `status === 'finished'`. What this test really protects is its
 * POSITION: each game type runs its own removal helper and returns early, so a guard placed
 * after those branches would only cover the handful that fall through to the generic delete.
 */

const ROUTE = readFileSync(join(process.cwd(), 'src', 'app', 'api', 'players', 'route.ts'), 'utf8')

/** The DELETE handler only — the file also serves POST/PATCH. */
const deleteHandler = (() => {
  const start = ROUTE.indexOf('export async function DELETE(')
  expect(start, 'DELETE handler not found').toBeGreaterThan(-1)
  return ROUTE.slice(start)
})()

/**
 * Whether a finished-status guard `if` ENDS with an unconditional `return retainedLeaveResponse(...)`: the last statement of its own
 * block (not one nested in an `if`, a loop or a `try`, which a finished leave could skip), and no `else` that could bypass it.
 */
function endsWithUnconditionalRetainedReturn(guard: ts.IfStatement): boolean {
  if (guard.elseStatement || !ts.isBlock(guard.thenStatement)) return false
  const last = guard.thenStatement.statements[guard.thenStatement.statements.length - 1]
  if (!last || !ts.isReturnStatement(last) || !last.expression) return false
  let e: ts.Expression = last.expression
  while (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression
  return ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'retainedLeaveResponse'
}

/**
 * Start offsets of the engine removal calls (`removeXxxPlayer(...)`, one per game type) among `calls`. The guard-position check reads
 * these calls themselves, never the `if` that happens to enclose them: a branch written as `gameType === 'mahjong'`, or one that is
 * moved above the finished guard, is still found.
 */
function engineRemovalStarts(calls: ts.CallExpression[], file: ts.SourceFile): number[] {
  return calls
    .filter((c) => ts.isIdentifier(c.expression) && /^remove[A-Z]\w*Player$/.test(c.expression.text))
    .map((c) => c.getStart(file))
}

/** The removal helpers `removePlayer` may call by name: every other `remove...`/`delete...` call is an unreviewed seat removal. */
const KNOWN_BARE_REMOVAL = 'removeSeatUnguarded'
const GUARDED_GENERIC_REMOVAL = 'removePlayerIfGameOpen'

/** Start offsets of calls among `calls` that look like a seat removal but are neither an engine removal nor the guarded generic one. */
function unclassifiedRemovalNames(calls: ts.CallExpression[]): string[] {
  return calls
    .filter((c): c is ts.CallExpression & { expression: ts.Identifier } => ts.isIdentifier(c.expression))
    .map((c) => c.expression.text)
    .filter(
      (n) =>
        /^(remove|delete)[A-Z]/.test(n) &&
        !/^remove[A-Z]\w*Player$/.test(n) &&
        n !== GUARDED_GENERIC_REMOVAL &&
        n !== KNOWN_BARE_REMOVAL
    )
}

/**
 * Every call reachable from `roots`: the calls written in them (nested functions included) and, transitively, the calls in the body of
 * any same-file function they call by name (a function declaration or a `const x = (...) => ...`, at module level or nested in another function). `stop` names are reported but not
 * entered (the one deliberate exception is not followed into). A helper that hides a removal one call down is therefore still seen.
 */
function reachableCalls(file: ts.SourceFile, roots: ts.Node[], stop: string[] = []): ts.CallExpression[] {
  // Every function declared ANYWHERE in the file, nested ones included: a local `function leaveMahjong() {...}` declared below its call is
  // hoisted and still runs, and a name that two scopes both declare is followed in both (conservative: a removal in either is reported).
  const bodies = new Map<string, ts.Node[]>()
  const addBody = (name: string, body: ts.Node) => bodies.set(name, [...(bodies.get(name) ?? []), body])
  const index = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) addBody(node.name.text, node.body)
    else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isFunctionLike(node.initializer)
    )
      addBody(node.name.text, node.initializer)
    ts.forEachChild(node, index)
  }
  index(file)
  const out: ts.CallExpression[] = []
  const entered = new Set<string>()
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      out.push(node)
      if (ts.isIdentifier(node.expression)) {
        const name = node.expression.text
        if (bodies.has(name) && !entered.has(name) && !stop.includes(name)) {
          entered.add(name)
          bodies.get(name)!.forEach(visit)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  roots.forEach(visit)
  return out
}

/**
 * The initializer of the `const` binding that the identifier `use` refers to, resolved in its LEXICAL scope: the nearest enclosing block /
 * file that declares the name wins (so two helpers that each declare their own `const seats` never see each other's), and a parameter, a
 * `let`/`var` or a loop variable of the same name shadows an outer const (null: the receiver is opaque, not followed).
 */
function localConstInitializer(use: ts.Identifier): ts.Expression | null {
  const name = use.text
  const declaredIn = (list: ts.VariableDeclarationList): ts.VariableDeclaration | undefined =>
    list.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === name)
  // An initialized `let` that is never reassigned inside its scope is as good as a const (`let seats = admin.from('players')`); a
  // reassigned one is opaque (its value at the call is not statically known), as is a `var`-less / uninitialized declaration.
  const reassignedIn = (scope: ts.Node): boolean => {
    let hit = false
    const walk = (x: ts.Node) => {
      if (hit) return
      if (
        ts.isBinaryExpression(x) &&
        x.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        x.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isIdentifier(x.left) &&
        x.left.text === name
      )
        hit = true
      if (
        (ts.isPrefixUnaryExpression(x) || ts.isPostfixUnaryExpression(x)) &&
        (x.operator === ts.SyntaxKind.PlusPlusToken || x.operator === ts.SyntaxKind.MinusMinusToken) &&
        ts.isIdentifier(x.operand) &&
        x.operand.text === name
      )
        hit = true
      ts.forEachChild(x, walk)
    }
    walk(scope)
    return hit
  }
  const resolve = (
    d: ts.VariableDeclaration | undefined,
    scope: ts.Node
  ): { found: boolean; init: ts.Expression | null } => {
    if (!d) return { found: false, init: null }
    const isConst = !!(d.parent.flags & ts.NodeFlags.Const)
    const isLet = !!(d.parent.flags & ts.NodeFlags.Let)
    const stable = isConst || (isLet && !reassignedIn(scope))
    return { found: true, init: stable && d.initializer ? d.initializer : null }
  }
  for (let n: ts.Node | undefined = use.parent; n; n = n.parent) {
    if (ts.isBlock(n) || ts.isSourceFile(n) || ts.isModuleBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n)) {
      for (const st of n.statements) {
        if (!ts.isVariableStatement(st)) continue
        const r = resolve(declaredIn(st.declarationList), n)
        if (r.found) return r.init
      }
    }
    if (
      (ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) &&
      n.initializer &&
      ts.isVariableDeclarationList(n.initializer)
    ) {
      const r = resolve(declaredIn(n.initializer), n)
      if (r.found) return r.init
    }
    if (ts.isFunctionLike(n) && n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)) return null
    if (ts.isCatchClause(n) && n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name)) {
      if (n.variableDeclaration.name.text === name) return null
    }
  }
  return null
}

/** Whether `c` is the `.delete()` of a chain that starts at `.from('players')` (a direct, unguarded seat delete). */
function isDirectPlayersDelete(c: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(c.expression) || c.expression.name.text !== 'delete') return false
  const seen = new Set<string>()
  let e: ts.Expression = c.expression.expression
  for (;;) {
    // `const seats = admin.from('players'); await seats.delete()`: a bare local receiver is followed to its initializer.
    if (ts.isIdentifier(e) && !seen.has(e.text)) {
      seen.add(e.text)
      const init = localConstInitializer(e)
      if (init) {
        e = init
        continue
      }
    }
    if (ts.isCallExpression(e)) {
      if (
        ts.isPropertyAccessExpression(e.expression) &&
        e.expression.name.text === 'from' &&
        e.arguments[0] &&
        ts.isStringLiteralLike(e.arguments[0]) &&
        e.arguments[0].text === 'players'
      )
        return true
      e = e.expression
    } else if (
      ts.isPropertyAccessExpression(e) ||
      ts.isParenthesizedExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isAsExpression(e)
    )
      // `(admin.from('players')).delete()` is the same direct delete as the plain chain.
      e = e.expression
    else return false
  }
}

/** Seat removals (engine, bare, unclassified removal names, direct players delete) among `calls`, by name. */
function seatRemovalsIn(calls: ts.CallExpression[], file: ts.SourceFile): string[] {
  return [
    ...calls.filter((c) => engineRemovalStarts([c], file).length > 0).map((c) => c.expression.getText(file)),
    ...calls
      .filter((c) => ts.isIdentifier(c.expression) && c.expression.text === KNOWN_BARE_REMOVAL)
      .map((c) => KNOWN_BARE_REMOVAL),
    ...calls
      .filter((c) => ts.isIdentifier(c.expression) && c.expression.text === GUARDED_GENERIC_REMOVAL)
      .map((c) => GUARDED_GENERIC_REMOVAL),
    ...unclassifiedRemovalNames(calls),
    ...calls.filter(isDirectPlayersDelete).map(() => "from('players').delete()"),
  ]
}

/**
 * The call expressions of the two functions that make up the leave (the `DELETE` handler and `removePlayer`), found with the TypeScript
 * parser, so a comment or a string that merely contains a call's text is not a call, the quote style of a literal does not matter, and a
 * helper declared elsewhere in the file (never called by the leave) does not count.
 */
const deleteCalls = (() => {
  const file = ts.createSourceFile('route.ts', ROUTE, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const declaration = (name: string) => {
    const found = file.statements.find(
      (st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && st.name?.text === name
    )
    expect(found?.body, `${name} declaration not found`).toBeDefined()
    return found!.body!
  }
  const bodies = { DELETE: declaration('DELETE'), removePlayer: declaration('removePlayer') }
  /**
   * `skipNestedFunctions`: the calls that the leave itself makes. A call inside a function declared in the body (an arrow function or a
   * local function) is not one of them unless that function is invoked, which this search cannot tell: it is left out, so a guarded
   * removal moved into an uncalled local function fails the positive assertions. The negative one (a direct seat delete) keeps every call.
   */
  const callsIn = (bodyNodes: ts.Node[], skipNestedFunctions = false) => {
    const calls: ts.CallExpression[] = []
    const visit = (node: ts.Node) => {
      if (skipNestedFunctions && ts.isFunctionLike(node)) return
      if (ts.isCallExpression(node)) calls.push(node)
      ts.forEachChild(node, visit)
    }
    bodyNodes.forEach((n) => ts.forEachChild(n, visit))
    return calls
  }
  const removePlayerCalls = callsIn([bodies.removePlayer], true)
  /** Every call the `DELETE` wrapper makes (nested functions included): it runs BEFORE `removePlayer`, so a seat removal here skips the finished guard. */
  const wrapperCalls = callsIn([bodies.DELETE])
  const allCalls = callsIn([bodies.DELETE, bodies.removePlayer])
  /** `<expr>.status === 'finished'` (any parentheses / casts around the receiver). */
  const isFinishedStatusCheck = (e: ts.Expression): boolean =>
    ts.isBinaryExpression(e) &&
    e.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    ts.isStringLiteralLike(e.right) &&
    e.right.text === 'finished' &&
    ts.isPropertyAccessExpression(e.left) &&
    e.left.name.text === 'status'
  // The statements of `removePlayer` itself (not of a nested function): the guard is the `if` whose condition is the finished check, and
  // the per-game branches are the `if (isXGame(gameType))` statements.
  const statements = bodies.removePlayer.statements
  const guard = statements.find(
    (st): st is ts.IfStatement => ts.isIfStatement(st) && isFinishedStatusCheck(st.expression)
  )
  const engineStarts = engineRemovalStarts(removePlayerCalls, file)
  return {
    /** Start offset (in the route file) of the finished-roster guard statement of `removePlayer`; -1 when there is none. */
    guardAt: guard ? guard.getStart(file) : -1,
    /** End offset of the guard statement: an engine removal must come after the WHOLE guard, not merely after its first token. */
    guardEnd: guard ? guard.getEnd() : -1,
    /** The guard statement's own source text. */
    guardText: guard ? guard.getText(file) : '',
    /** Whether the guard ends with an unconditional `return retainedLeaveResponse(...)` (AST, not text). */
    guardEndsWithRetainedReturn: guard ? endsWithUnconditionalRetainedReturn(guard) : false,
    /** Start offsets of the engine removal calls (`removeXxxPlayer(...)`) in the executable body of `removePlayer`. */
    engineStarts,
    /** Start offsets of calls to the plain function `name(...)` in the executable body of `removePlayer`. */
    named: (name: string) =>
      removePlayerCalls
        .filter((c) => ts.isIdentifier(c.expression) && c.expression.text === name)
        .map((c) => c.getStart(file)),
    /**
     * Seat removals reachable from the `DELETE` wrapper, which runs BEFORE `removePlayer` and so before the finished guard: written in it or in
     * any same-file helper it calls, transitively (a helper that delegates a Mahjong departure to an engine). The traversal stops at the
     * wrapper's normal `removePlayer` call, whose body is checked separately. None may exist.
     */
    wrapperRemovals: seatRemovalsIn(reachableCalls(file, [bodies.DELETE], ['removePlayer']), file).filter(
      (name) => name !== 'removePlayer'
    ),
    /** The names of `remove...`/`delete...` calls in `removePlayer` that no check here classifies (a new bare removal helper). */
    unclassifiedRemovals: unclassifiedRemovalNames(removePlayerCalls),
    /** Whether some chain `<...>.from('players')<...>.delete()` is called in `DELETE` or `removePlayer` (a direct, unguarded seat delete). */
    directPlayersDelete: () => allCalls.some(isDirectPlayersDelete),
    /**
     * Seat removals REACHABLE from the finished branch: written in it or in any same-file helper it calls, transitively (a local
     * `cleanupMahjongSeat` that calls the engine removal is found). `completePendingFinishedLeave` is the explicit exception.
     */
    finishedBranchRemovals: guard
      ? seatRemovalsIn(reachableCalls(file, [guard], ['completePendingFinishedLeave']), file)
      : ['(no guard)'],
    /**
     * Seat removals reachable from the code positioned BEFORE the guard (the statements of `removePlayer` above it): written there or in a
     * same-file helper they call, transitively. A dispatch moved above the guard that goes through a helper
     * (`finishMahjongDeparture` -> `removeMahjongPlayer`) never shows up in the engine-position check, which reads direct calls only.
     */
    preGuardRemovals: guard
      ? seatRemovalsIn(reachableCalls(file, statements.slice(0, statements.indexOf(guard))), file)
      : ['(no guard)'],
  }
})()

describe('removal from a finished game', () => {
  it('is a no-op rather than a delete', () => {
    // The guard, and the fact it returns the retained shape — not that they are adjacent.
    // There is an unsubscribe step between them (see below).
    expect(deleteCalls.guardAt, 'the finished-roster guard statement of removePlayer').toBeGreaterThan(-1)
    expect(deleteHandler).toMatch(/return NextResponse\.json\(\{ success: true, retained: true \}\)/)
    // ...and that the guard itself RETURNS it (the helper's declaration alone proves nothing: a finished seat would fall through to the
    // engine's bare delete if the guard stopped returning it).
    expect(
      deleteCalls.guardEndsWithRetainedReturn,
      'the finished branch ends with an unconditional retained response (a finished leave never reaches an engine seat delete)'
    ).toBe(true)
  })

  it('the retained-return matcher rejects a conditional, nested or bypassable return', () => {
    const guardOf = (src: string) => {
      const f = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      return f.statements[0] as ts.IfStatement
    }
    const finished = "game.status === 'finished'"
    expect(
      endsWithUnconditionalRetainedReturn(guardOf(`if (${finished}) { a(); return retainedLeaveResponse(id, p) }`))
    ).toBe(true)
    expect(
      endsWithUnconditionalRetainedReturn(guardOf(`if (${finished}) { return await retainedLeaveResponse(id, p) }`))
    ).toBe(true)
    // Nested in an extra condition that can exclude a game type.
    expect(
      endsWithUnconditionalRetainedReturn(
        guardOf(`if (${finished}) { if (!isMahjongGame(t)) { return retainedLeaveResponse(id, p) } }`)
      )
    ).toBe(false)
    // A conditional return followed by something else.
    expect(
      endsWithUnconditionalRetainedReturn(
        guardOf(`if (${finished}) { if (x) return retainedLeaveResponse(id, p); return NextResponse.json({}) }`)
      )
    ).toBe(false)
    // An else branch, or a different return.
    expect(
      endsWithUnconditionalRetainedReturn(
        guardOf(`if (${finished}) { return retainedLeaveResponse(id, p) } else { go() }`)
      )
    ).toBe(false)
    expect(endsWithUnconditionalRetainedReturn(guardOf(`if (${finished}) { go() }`))).toBe(false)
  })

  it('answers 200, because the client navigates away either way', () => {
    // An error here would surface a failure toast on a perfectly ordinary "back to home".
    const guard = /status === 'finished'\)[\s\S]{0,200}?NextResponse\.json\(([\s\S]{0,80}?)\)/.exec(deleteHandler)
    expect(guard?.[1] ?? '', 'must not return an error status').not.toMatch(/status:\s*4\d\d|error:/)
  })

  it('runs BEFORE every engine removal call, whatever predicate guards it', () => {
    // The load-bearing property. Every game type calls its own removal helper and returns, so a guard below even one of them
    // silently misses that game. The calls are checked, not the `if` around them: `gameType === 'mahjong'` is as good a branch as
    // `isMahjongGame(gameType)`.
    const guardEnd = deleteCalls.guardEnd
    expect(guardEnd).toBeGreaterThan(-1)

    const calls = deleteCalls.engineStarts
    expect(calls.length, 'expected the per-game engine removal calls').toBeGreaterThanOrEqual(10)
    // After the END of the guard: an engine removal inside the finished branch (a game-specific early return before the final
    // retained response) would delete a finished seat. `completePendingFinishedLeave` is the one deliberate call inside it.
    for (const at of calls) {
      expect(at, `guard must precede the engine removal call at offset ${at}`).toBeGreaterThan(guardEnd)
    }
  })

  it('the finished branch removes no seat, directly or through a same-file helper it calls (completePendingFinishedLeave excepted)', () => {
    // The positive checks read the calls written in `removePlayer` itself; a helper called from the finished branch that calls an
    // engine removal (or a bare / direct delete) would delete a finished seat and still report it retained.
    expect(deleteCalls.finishedBranchRemovals).toEqual([])
  })

  it('no seat removal is reachable from code before the guard, directly or through a same-file helper', () => {
    expect(deleteCalls.preGuardRemovals).toEqual([])
  })

  it('a hoisted LOCAL helper declared below its call site (inside removePlayer) is followed like a module-level one', () => {
    const calls = (src: string) => {
      const f = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const fn = f.statements.find(
        (st) => ts.isFunctionDeclaration(st) && st.name?.text === 'removePlayer'
      ) as ts.FunctionDeclaration
      const guard = fn.body!.statements.find(
        (st) => ts.isIfStatement(st) && st.getText(f).includes("'finished'")
      ) as ts.IfStatement
      const before = fn.body!.statements.slice(0, fn.body!.statements.indexOf(guard))
      return seatRemovalsIn(reachableCalls(f, before), f)
    }
    // Local helper hoisted below the guard, called above it: the removal runs before the guard.
    expect(
      calls(`async function removePlayer(a) {
        if (isMahjongGame(t)) { return leaveMahjong(a) }
        if (g.status === 'finished') { return retainedLeaveResponse(a) }
        async function leaveMahjong(b) { await removeMahjongPlayer(b) }
      }`)
    ).toEqual(['removeMahjongPlayer'])
    // Control: the same helper at module level.
    expect(
      calls(`async function leaveMahjong(b) { await removeMahjongPlayer(b) }
      async function removePlayer(a) {
        if (isMahjongGame(t)) { return leaveMahjong(a) }
        if (g.status === 'finished') { return retainedLeaveResponse(a) }
      }`)
    ).toEqual(['removeMahjongPlayer'])
  })

  it('the pre-guard walk sees a removal reached through a helper that the direct-call position check misses', () => {
    const f = ts.createSourceFile(
      'x.ts',
      `async function finishMahjongDeparture(a) { await removeMahjongPlayer(a) }
       async function removePlayer(a) {
         if (isMahjongGame(t)) { return finishMahjongDeparture(a) }
         if (g.status === 'finished') { return retainedLeaveResponse(a) }
         await removeChessPlayer(a)
       }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    )
    const fn = f.statements.find(
      (st) => ts.isFunctionDeclaration(st) && st.name?.text === 'removePlayer'
    ) as ts.FunctionDeclaration
    const sts = fn.body!.statements
    // (the first `if` is the mahjong dispatch; the guard is the status check)
    const g = sts.find((st) => ts.isIfStatement(st) && st.getText(f).includes("'finished'")) as ts.IfStatement
    const before = seatRemovalsIn(reachableCalls(f, sts.slice(0, sts.indexOf(g))), f)
    expect(before).toEqual(['removeMahjongPlayer'])
    // The shallow scan of removePlayer's own calls sees only the call AFTER the guard.
    const own: ts.CallExpression[] = []
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) own.push(n)
      ts.forEachChild(n, visit)
    }
    visit(fn.body!)
    expect(engineRemovalStarts(own, f).every((at) => at > g.getEnd())).toBe(true)
  })

  it('reachableCalls follows same-file helpers transitively and stops at the named exception', () => {
    const removals = (src: string, stop: string[] = []) => {
      const f = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const guard = f.statements.find((st) => ts.isIfStatement(st)) as ts.IfStatement
      return seatRemovalsIn(reachableCalls(f, [guard], stop), f)
    }
    const guard = "if (g.status === 'finished') { cleanupMahjongSeat(a); return retainedLeaveResponse(a) }"
    expect(removals(guard)).toEqual([])
    expect(removals(`async function cleanupMahjongSeat(a) { await removeMahjongPlayer(a) }\n${guard}`)).toEqual([
      'removeMahjongPlayer',
    ])
    // Two levels down, through a const arrow function.
    expect(
      removals(
        `async function inner(a) { await removeSeatUnguarded(a) }\nconst cleanupMahjongSeat = async (a) => { await inner(a) }\n${guard}`
      )
    ).toEqual([KNOWN_BARE_REMOVAL])
    expect(
      removals(`const cleanupMahjongSeat = async (a) => { await admin.from('players').delete().eq('id', a) }\n${guard}`)
    ).toEqual(["from('players').delete()"])
    // The named exception is not entered.
    expect(
      removals(
        `async function completePendingFinishedLeave(a) { await removeMahjongPlayer(a) }\nif (g.status === 'finished') { await completePendingFinishedLeave(a) }`,
        ['completePendingFinishedLeave']
      )
    ).toEqual([])
    // A recursive helper terminates.
    expect(removals(`function cleanupMahjongSeat(a) { cleanupMahjongSeat(a) }\n${guard}`)).toEqual([])
  })

  it('the DELETE wrapper removes no seat itself: an engine removal there (an early return) would run before the finished guard', () => {
    // `DELETE` resolves the leaver and then calls `removePlayer`, where the guard lives. An engine removal (or the bare Word Rush
    // delete) moved into the wrapper, e.g. as an early return for one game type, never meets the guard, and the engine-position
    // assertions above only read `removePlayer`. The one deliberate exception, the pending forfeit cleanup, is not a seat removal
    // (`completePendingFinishedLeave` is called from the finished guard in `removePlayer`).
    expect(
      deleteCalls.wrapperRemovals,
      'seat removals reachable from the DELETE wrapper, directly or through a same-file helper (names)'
    ).toEqual([])
  })

  it("the wrapper scan follows a same-file helper that delegates to an engine, and stops at the wrapper's normal removePlayer call", () => {
    const wrapperRemovals = (src: string) => {
      const f = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const fn = f.statements.find(
        (st) => ts.isFunctionDeclaration(st) && st.name?.text === 'DELETE'
      ) as ts.FunctionDeclaration
      return seatRemovalsIn(reachableCalls(f, [fn.body!], ['removePlayer']), f).filter(
        (name) => name !== 'removePlayer'
      )
    }
    // A fixture that delegates to an engine through a helper BEFORE the normal call: the guard is bypassed for that game type.
    expect(
      wrapperRemovals(`async function leaveMahjong(a) { await removeMahjongPlayer(a) }
        async function removePlayer(a) { await removeChessPlayer(a) }
        export async function DELETE(r) { if (isMahjongGame(t)) { return leaveMahjong(r) } return removePlayer(r) }`)
    ).toEqual(['removeMahjongPlayer'])
    // The normal call alone is fine: removePlayer's own engines are the guarded ones.
    expect(
      wrapperRemovals(`async function removePlayer(a) { await removeChessPlayer(a) }
        export async function DELETE(r) { return removePlayer(r) }`)
    ).toEqual([])
  })

  it('finds engine removal calls whatever the enclosing predicate looks like', () => {
    const calls = (src: string) => {
      const f = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const found: ts.CallExpression[] = []
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n)) found.push(n)
        ts.forEachChild(n, visit)
      }
      visit(f)
      return engineRemovalStarts(found, f)
    }
    expect(calls("if (gameType === 'mahjong') { await removeMahjongPlayer(a, b) }")).toHaveLength(1)
    expect(calls('if (isMahjongGame(gameType)) { await removeMahjongPlayer(a, b) }')).toHaveLength(1)
    expect(calls("switch (gameType) { case 'chess': await removeChessPlayer(a) }")).toHaveLength(1)
    // The generic guarded removal and unrelated helpers are not engine removals.
    expect(calls('await removePlayerIfGameOpen(a); await removeSeat(a)')).toHaveLength(0)
  })

  it('a direct seat delete is found through a local query-builder variable, not only an inline chain', () => {
    const deletes = (src: string) => {
      const f = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      let n = 0
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && isDirectPlayersDelete(node)) n++
        ts.forEachChild(node, visit)
      }
      visit(f)
      return n
    }
    expect(deletes("await admin.from('players').delete().eq('id', id)")).toBe(1)
    expect(deletes("const seats = admin.from('players'); await seats.delete().eq('id', id)")).toBe(1)
    expect(deletes("const a = admin.from('players'); const b = a; await b.delete()")).toBe(1)
    // An initialized `let` that is never reassigned is followed like a const (also inside a nested block, as a finished branch would use it).
    expect(deletes("let seats = admin.from('players'); await seats.delete().eq('id', id)")).toBe(1)
    expect(deletes("if (done) { let seats = admin.from('players'); await seats.delete() }")).toBe(1)
    expect(deletes("let seats = admin.from('messages'); await seats.delete()")).toBe(0)
    // A reassigned or uninitialized `let` is opaque (its value at the call is not statically known): not followed.
    expect(deletes("let seats = admin.from('players'); seats = other; await seats.delete()")).toBe(0)
    expect(deletes('let seats; await seats.delete()')).toBe(0)
    // Other tables, and receivers that are not local constants, are not seat deletes.
    expect(deletes("const m = admin.from('messages'); await m.delete()")).toBe(0)
    expect(deletes('await seats.delete()')).toBe(0)
  })

  it('a receiver is resolved in its own lexical scope: a same-named binding elsewhere in the file does not hide a players delete', () => {
    const deletes = (src: string) => {
      const f = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const hits: number[] = []
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && isDirectPlayersDelete(node)) hits.push(node.getStart(f))
        ts.forEachChild(node, visit)
      }
      visit(f)
      return hits.map((at) => src.slice(0, at).split('\n').length)
    }
    // An earlier helper binds `seats` to messages, a later finished-game branch binds its own `seats` to players: only the second is a seat delete.
    expect(
      deletes(
        [
          'async function cleanupChat() {',
          "  const seats = admin.from('messages')",
          '  await seats.delete()',
          '}',
          'async function finishedBranch() {',
          "  const seats = admin.from('players')",
          '  await seats.delete()',
          '}',
        ].join('\n')
      )
    ).toEqual([7])
    // The same names in the opposite order: the messages delete is not flagged.
    expect(
      deletes(
        [
          "function a() { const seats = admin.from('players'); return 1 }",
          "function b() { const seats = admin.from('messages'); return seats.delete() }",
        ].join('\n')
      )
    ).toEqual([])
    // A nested block's own binding shadows an outer players const; a parameter or a `let` shadows it as well (opaque, not followed).
    expect(
      deletes("const seats = admin.from('players'); { const seats = admin.from('messages'); seats.delete() }")
    ).toEqual([])
    expect(deletes("const seats = admin.from('players'); function f(seats) { seats.delete() }")).toEqual([])
    // An inner block without its own binding still sees the enclosing one.
    expect(deletes("const seats = admin.from('players'); if (x) { await seats.delete() }")).toEqual([1])
  })

  it('runs before the generic delete too', () => {
    const guardAt = deleteCalls.guardEnd
    expect(guardAt).toBeGreaterThan(-1)
    // The generic removal is the conditional `remove_player_if_game_open` (it re-checks the status under a lock): a real call, after
    // the finish check, and never a direct delete of the seat (whatever the quote style of the table name).
    const guarded = deleteCalls.named('removePlayerIfGameOpen')
    expect(guarded.length, 'expected a removePlayerIfGameOpen call in removePlayer').toBeGreaterThan(0)
    for (const at of guarded) expect(at).toBeGreaterThan(guardAt)
    expect(deleteCalls.directPlayersDelete()).toBe(false)
  })

  it('runs before the bare Word Rush seat delete, and no other unguarded removal helper exists', () => {
    // `removeSeatUnguarded` is not an engine removal (its name does not match) and its body is not inspected by the direct-delete
    // check, so moving the call above the finished guard would delete a finished Word Rush seat unnoticed.
    const guardAt = deleteCalls.guardEnd
    expect(guardAt).toBeGreaterThan(-1)
    const bare = deleteCalls.named(KNOWN_BARE_REMOVAL)
    expect(bare.length, 'expected the Word Rush removeSeatUnguarded call in removePlayer').toBeGreaterThan(0)
    for (const at of bare) expect(at, 'removeSeatUnguarded must come after the finished guard').toBeGreaterThan(guardAt)
    // A new removal helper (a `removeXxx` / `deleteXxx` call that is neither an engine removal nor classified above) fails here until
    // its position relative to the guard is checked too.
    expect(deleteCalls.unclassifiedRemovals).toEqual([])
  })

  it('classifies bare removal calls by name, wherever the enclosing predicate puts them', () => {
    const names = (src: string) => {
      const f = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const found: ts.CallExpression[] = []
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n)) found.push(n)
        ts.forEachChild(n, visit)
      }
      visit(f)
      return unclassifiedRemovalNames(found)
    }
    expect(names('removeSeatUnguarded(a); removePlayerIfGameOpen(a); removeMahjongPlayer(a)')).toEqual([])
    expect(names('removeSeatSomehow(a)')).toEqual(['removeSeatSomehow'])
    expect(names('deleteSeat(a)')).toEqual(['deleteSeat'])
  })

  it("unsubscribes the leaver from this game's pushes", () => {
    // Both push tables key on `players(id) ON DELETE CASCADE`, so before the guard existed a
    // leave unsubscribed the device as a side effect of the delete. Retaining the row retains
    // those too — which would leave someone who deliberately left a finished game still
    // getting "Play again? 🔁" when the host reopened the lobby. The score tables hang off the
    // player row, not these, so dropping them costs the standings nothing.
    expect(deleteHandler).toMatch(/from\('push_subscriptions'\)\.delete\(\)/)
    expect(deleteHandler).toMatch(/from\('mobile_push_tokens'\)\.delete\(\)/)
    const unsub = deleteHandler.search(/push_subscriptions'\)\.delete/)
    const retained = deleteHandler.search(/retained: true/)
    expect(unsub, 'must run before the early return').toBeLessThan(retained)
  })

  it('still deletes mid-game — a player who walks out forfeits rather than places', () => {
    // The guard must key on 'finished' alone. Widening it to 'active' would leave abandoned
    // seats blocking turn order for the rest of the game.
    expect(deleteHandler).not.toMatch(/status === 'active'[\s\S]{0,120}?retained: true/)
  })
})

describe('the rollback of a late join whose role / team assignment failed', () => {
  it('removes the new seat through the guarded database function (games row first), never a bare seat delete', () => {
    // A bare DELETE holds the seat and then asks for the games row (the activity trigger): it can cross with a host leave that holds the games row
    // and is locking this seat as the oldest eligible successor. The join handlers' own seat rollbacks therefore go through the helper.
    expect(ROUTE).not.toMatch(/getSupabaseAdmin\(\)\.from\('players'\)\.delete\(\)\.eq\('id', player\.id\)/)
    expect((ROUTE.match(/await rollbackLateJoinSeat\(/g) ?? []).length).toBeGreaterThanOrEqual(4)
    expect(ROUTE).toMatch(/async function rollbackLateJoinSeat[\s\S]{0,300}removePlayerIfGameOpen\(/)
  })

  it('no function that rolls a late join back deletes a seat directly, by any spelling (an aliased query builder included)', () => {
    // The guarded-call checks above are textual; this one reads the syntax: a `const seats = admin.from('players')` added before the
    // rollback call and deleted through `seats.delete()` would still pass them, yet run the games-row-last lock order they exist to prevent.
    const file = ts.createSourceFile('route.ts', ROUTE, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const enclosing = (n: ts.Node): ts.Node | undefined => {
      for (let p: ts.Node | undefined = n.parent; p; p = p.parent)
        if (
          (ts.isFunctionDeclaration(p) ||
            ts.isArrowFunction(p) ||
            ts.isFunctionExpression(p) ||
            ts.isMethodDeclaration(p)) &&
          p.body
        )
          return p
      return undefined
    }
    const rollbackCallers = new Set<ts.Node>()
    const directDeletes: ts.CallExpression[] = []
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        if (ts.isIdentifier(n.expression) && n.expression.text === 'rollbackLateJoinSeat') {
          const fn = enclosing(n)
          if (fn) rollbackCallers.add(fn)
        }
        if (isDirectPlayersDelete(n)) directDeletes.push(n)
      }
      ts.forEachChild(n, visit)
    }
    visit(file)
    expect(rollbackCallers.size).toBeGreaterThan(0)
    // The helper itself, and every same-file function it calls (transitively), is part of the rollback: an aliased `players` delete added
    // INSIDE it, next to its guarded call, must be seen too (the callers alone would not include it).
    const declarations = new Map<string, ts.FunctionDeclaration>()
    for (const st of file.statements)
      if (ts.isFunctionDeclaration(st) && st.name && st.body) declarations.set(st.name.text, st)
    const helper = declarations.get('rollbackLateJoinSeat')
    expect(helper, 'rollbackLateJoinSeat must stay a top-level function declaration').toBeDefined()
    const queue: ts.FunctionDeclaration[] = [helper!]
    for (let fn = queue.shift(); fn; fn = queue.shift()) {
      if (rollbackCallers.has(fn)) continue
      rollbackCallers.add(fn)
      const scan = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
          const callee = declarations.get(n.expression.text)
          if (callee) queue.push(callee)
        }
        ts.forEachChild(n, scan)
      }
      scan(fn.body!)
    }
    // (The join handler's LIFO eviction of a bot seat to make room is a deliberate direct delete of ANOTHER seat, not a rollback.)
    const isBotEviction = (d: ts.Node) => {
      let st: ts.Node = d
      while (st.parent && !ts.isExpressionStatement(st)) st = st.parent
      return st.getText(file).includes('newestBot')
    }
    const offending = directDeletes.filter(
      (d) => !isBotEviction(d) && [...rollbackCallers].some((fn) => d.pos >= fn.pos && d.end <= fn.end)
    )
    expect(offending.map((d) => file.getLineAndCharacterOfPosition(d.getStart(file)).line + 1)).toEqual([])
  })
})
