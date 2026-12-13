/**
 * Finds every per-test, per-suite and per-hook time limit in a test file and says whether it can
 * cut Windows' 60 s (see `testLimit.ts`). Used by `tests/testLimitGuard.test.ts`.
 *
 * It reads the file with TypeScript's parser, never by matching lines: `}, 30_000);` also closes
 * `setTimeout` calls and waits, and those are not limits.
 *
 * The test functions are the names the file imports from "vitest" (`it`, `test`, `describe`,
 * `suite`, the four hooks, `onTestFinished` and `onTestFailed`, under whatever local name), plus
 * any `const` made from one of them: `const onAPosixHost = it.skipIf(…)`,
 * `const run = cond ? it : it.skip`. A file's own function that happens to be called `test` is
 * not one.
 *
 * A limit is:
 * - a test's or suite's third argument, or the `timeout` of an options object given second or
 *   third, through any modifier chain (`it.skip`, `it.each(rows)`, `describe.skipIf(x)`, …);
 * - a hook's second argument (`onTestFinished` and `onTestFailed` count as hooks);
 * - `testTimeout` or `hookTimeout` in `vi.setConfig({ … })`.
 *
 * It passes if it is `testLimit(…)`; `exactLimit(…)` with a comment saying why; a number of
 * at least 60 000; or a `const` in the same file whose value is such a number. Anything else
 * fails, a named constant from another file included: its value can't be read here.
 *
 * What it can't see: a test function exported from another file (a helper that re-exports `it`,
 * or `import * as v from "vitest"`) isn't recognised in the file that imports it. None exist
 * (2026-12-13); a helper that wraps `it` should pass its limit through `testLimit` itself.
 * `exactLimit`'s reason is any comment above the test's statement or on the limit's line, so a
 * reviewer still checks that it gives the reason.
 */
import ts from "typescript";
import { WINDOWS_LIMIT_FLOOR_MS } from "./testLimit.ts";

type Role = "test" | "suite" | "hook";

const VITEST_ROLES: ReadonlyMap<string, Role> = new Map([
  ["it", "test"],
  ["test", "test"],
  ["describe", "suite"],
  ["suite", "suite"],
  ["beforeAll", "hook"],
  ["beforeEach", "hook"],
  ["afterAll", "hook"],
  ["afterEach", "hook"],
  ["onTestFinished", "hook"],
  ["onTestFailed", "hook"],
]);

export type LimitVerdict = "ok" | "cuts-windows" | "exact-without-reason";

export interface LimitPosition {
  /** 1-based line of the limit expression. */
  line: number;
  /** What the limit belongs to. */
  of: Role | "setConfig";
  /** The limit expression itself, as written. */
  node: ts.Expression;
  verdict: LimitVerdict;
}

/** Strips `( … )`, `… as T`, `…!` and `satisfies` from around an expression. */
function bare(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

/** The root of `it.skip`, `it.each(rows)`, a tagged `it.each`, `describe.skipIf(x)`, … */
function chainRoot(expr: ts.Expression): ts.Identifier | undefined {
  let e = bare(expr);
  for (;;) {
    if (ts.isPropertyAccessExpression(e) || ts.isCallExpression(e)) e = bare(e.expression);
    else if (ts.isTaggedTemplateExpression(e)) e = bare(e.tag);
    else break;
  }
  return ts.isIdentifier(e) ? e : undefined;
}

function visit(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node);
  node.forEachChild((child) => visit(child, fn));
}

/** Local names of vitest's test functions (with their role) and of `vi`. */
function testFunctionNames(sf: ts.SourceFile): { roles: Map<string, Role>; vi: Set<string> } {
  const roles = new Map<string, Role>();
  const vi = new Set<string>();
  for (const statement of sf.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "vitest"
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      const role = VITEST_ROLES.get(imported);
      if (role) roles.set(element.name.text, role);
      if (imported === "vi") vi.add(element.name.text);
    }
  }
  // `const onAPosixHost = it.skipIf(…)` and `const run = cond ? it : it.skip`, to any depth.
  const roleOf = (expr: ts.Expression): Role | undefined => {
    const e = bare(expr);
    if (ts.isConditionalExpression(e)) {
      const whenTrue = roleOf(e.whenTrue);
      return whenTrue === roleOf(e.whenFalse) ? whenTrue : undefined;
    }
    if (!ts.isIdentifier(e) && !ts.isPropertyAccessExpression(e) && !ts.isCallExpression(e)) {
      return undefined;
    }
    const root = chainRoot(e);
    return root ? roles.get(root.text) : undefined;
  };
  for (let grew = true; grew;) {
    grew = false;
    visit(sf, (n) => {
      if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !n.initializer) return;
      if (roles.has(n.name.text)) return;
      const role = roleOf(n.initializer);
      if (role) {
        roles.set(n.name.text, role);
        grew = true;
      }
    });
  }
  return { roles, vi };
}

/** Same-file `const NAME = <number>` values; a name declared twice keeps its smallest value. */
function numericConsts(sf: ts.SourceFile): Map<string, number> {
  const values = new Map<string, number>();
  visit(sf, (n) => {
    if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !n.initializer) return;
    const list = n.parent;
    if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return;
    const init = bare(n.initializer);
    const value = ts.isNumericLiteral(init) ? numberOf(init) : -Infinity;
    const before = values.get(n.name.text);
    values.set(n.name.text, before === undefined ? value : Math.min(before, value));
  });
  return values;
}

function numberOf(literal: ts.NumericLiteral): number {
  return Number(literal.text.replaceAll("_", ""));
}

/** The value of `key` in `{ key: … }`, `{ "key": … }` or `{ key }`, if there is one. */
function propertyValue(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const p of obj.properties) {
    if (
      ts.isPropertyAssignment(p) &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
      p.name.text === key
    ) {
      return p.initializer;
    }
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) return p.name;
  }
  return undefined;
}

/** True if the statement holding `call`, or the line `node` is on, carries a comment. */
function hasReasonComment(sf: ts.SourceFile, call: ts.Node, node: ts.Node): boolean {
  const text = sf.getFullText();
  let statement: ts.Node = call;
  while (statement.parent && !ts.isBlock(statement.parent) && !ts.isSourceFile(statement.parent)) {
    statement = statement.parent;
  }
  if ((ts.getLeadingCommentRanges(text, statement.getFullStart()) ?? []).length > 0) return true;
  const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const lineEnd = sf.getLineEndOfPosition(node.getStart(sf));
  const lineStart = sf.getPositionOfLineAndCharacter(line, 0);
  return text.slice(lineStart, lineEnd).includes("//");
}

/** Every time limit in one test file, with its verdict. */
export function limitPositions(fileName: string, source: string): LimitPosition[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const { roles, vi } = testFunctionNames(sf);
  if (roles.size === 0 && vi.size === 0) return [];
  const consts = numericConsts(sf);
  const found: LimitPosition[] = [];

  const judge = (call: ts.CallExpression, of: LimitPosition["of"], node: ts.Expression): void => {
    const e = bare(node);
    let verdict: LimitVerdict = "cuts-windows";
    if (ts.isNumericLiteral(e)) {
      verdict = numberOf(e) >= WINDOWS_LIMIT_FLOOR_MS ? "ok" : "cuts-windows";
    } else if (ts.isIdentifier(e)) {
      verdict = (consts.get(e.text) ?? -Infinity) >= WINDOWS_LIMIT_FLOOR_MS ? "ok" : "cuts-windows";
    } else if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
      if (e.expression.text === "testLimit") verdict = "ok";
      if (e.expression.text === "exactLimit") {
        verdict = hasReasonComment(sf, call, e) ? "ok" : "exact-without-reason";
      }
    }
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    found.push({ line, of, node, verdict });
  };
  const judgeOptions = (call: ts.CallExpression, of: Role, obj: ts.ObjectLiteralExpression) => {
    const value = propertyValue(obj, "timeout");
    if (value) judge(call, of, value);
  };

  visit(sf, (n) => {
    if (!ts.isCallExpression(n)) return;
    const args = n.arguments;
    const callee = bare(n.expression);
    if (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === "setConfig" &&
      ts.isIdentifier(bare(callee.expression)) &&
      vi.has((bare(callee.expression) as ts.Identifier).text)
    ) {
      const config = args[0] && bare(args[0]);
      if (config && ts.isObjectLiteralExpression(config)) {
        for (const key of ["testTimeout", "hookTimeout"]) {
          const value = propertyValue(config, key);
          if (value) judge(n, "setConfig", value);
        }
      }
      return;
    }
    const root = chainRoot(callee);
    const role = root && roles.get(root.text);
    const [, second, third] = args;
    if (!role || !second) return;
    // A hook's limit is its second argument; a test's or suite's is an options object second,
    // or a number or options object third.
    const limit = role === "hook" || ts.isObjectLiteralExpression(bare(second)) ? second : third;
    if (!limit) return;
    const bareLimit = bare(limit);
    if (ts.isObjectLiteralExpression(bareLimit)) judgeOptions(n, role, bareLimit);
    else judge(n, role, limit);
  });
  return found;
}
