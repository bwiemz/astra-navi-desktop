/** Reading TypeScript source for the fences and the swallowed-error check. */
import { createRequire } from "node:module";
import { join } from "node:path";
import type * as tsTypes from "typescript";

/** Type-only, so nothing is bundled: the compiler is loaded at run time from the checkout. */
export type TsApi = typeof tsTypes;

/** The checkout's own TypeScript, or null when it is not installed there. */
export function loadTypeScript(checkoutRoot: string): TsApi | null {
  try {
    return createRequire(join(checkoutRoot, "package.json"))("typescript") as TsApi;
  } catch {
    return null;
  }
}

function parse(ts: TsApi, source: string): tsTypes.SourceFile {
  return ts.createSourceFile("file.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

type FunctionLike =
  | tsTypes.FunctionDeclaration
  | tsTypes.FunctionExpression
  | tsTypes.ArrowFunction
  | tsTypes.MethodDeclaration
  | tsTypes.ConstructorDeclaration
  | tsTypes.AccessorDeclaration;

function isFunctionLike(ts: TsApi, node: tsTypes.Node): node is FunctionLike {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function nameOf(ts: TsApi, node: FunctionLike): string {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (node.name !== undefined) return node.name.getText();
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) {
    return parent.name.getText();
  }
  return "<anonymous>";
}

function functionContainingLine(
  ts: TsApi,
  sf: tsTypes.SourceFile,
  line: number,
): FunctionLike | null {
  let found: FunctionLike | null = null;
  const visit = (node: tsTypes.Node): void => {
    const first = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const last = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    if (line < first || line > last) return;
    if (isFunctionLike(ts, node)) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The innermost function holding the 1-based `line`, with its character range in `source`. */
export function enclosingFunctionText(
  ts: TsApi,
  source: string,
  line: number,
): { name: string; start: number; end: number; text: string } | null {
  const sf = parse(ts, source);
  const fn = functionContainingLine(ts, sf, line);
  if (fn === null) return null;
  const start = fn.getStart(sf);
  const end = fn.getEnd();
  return { name: nameOf(ts, fn), start, end, text: source.slice(start, end) };
}

/**
 * The text of every function, class, method or variable declaration called `name`, joined by a
 * newline (overloads and same-named methods all count); null when there is none.
 */
export function declarationText(ts: TsApi, source: string, name: string): string | null {
  const sf = parse(ts, source);
  const parts: string[] = [];
  const visit = (node: tsTypes.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isVariableDeclaration(node)) &&
      node.name !== undefined &&
      node.name.getText(sf) === name
    ) {
      parts.push(node.getText(sf));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return parts.length === 0 ? null : parts.join("\n");
}

/** Every import declaration, one per line. */
export function importsText(ts: TsApi, source: string): string {
  return parse(ts, source)
    .statements.filter((s) => ts.isImportDeclaration(s))
    .map((s) => s.getText())
    .join("\n");
}

/** Per function name: how many catch clauses swallow the error (empty, or only `return`s). */
function swallowingCatchCounts(
  ts: TsApi,
  source: string,
  only: ReadonlySet<string> | null,
): Map<string, number> {
  const sf = parse(ts, source);
  const counts = new Map<string, number>();
  const visit = (node: tsTypes.Node): void => {
    if (isFunctionLike(ts, node)) {
      const name = nameOf(ts, node);
      if (only === null || only.has(name)) {
        let n = 0;
        const inner = (child: tsTypes.Node): void => {
          if (isFunctionLike(ts, child)) return; // a nested function is counted under its own name
          if (
            ts.isCatchClause(child) &&
            child.block.statements.every((s) => ts.isReturnStatement(s))
          ) {
            n += 1;
          }
          ts.forEachChild(child, inner);
        };
        ts.forEachChild(node, inner);
        counts.set(name, (counts.get(name) ?? 0) + n);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return counts;
}

/**
 * How many swallowing catch clauses `after` has, beyond those in `before`, inside the functions
 * that enclose `lines` (1-based, in `before`, where the crash was seen). A catch swallows when its
 * block is empty or holds only `return` statements. Functions are matched by name.
 */
export function newSwallowingCatches(
  ts: TsApi,
  before: string,
  after: string,
  lines: readonly number[],
): number {
  const beforeSf = parse(ts, before);
  const names = new Set<string>();
  for (const line of lines) {
    const fn = functionContainingLine(ts, beforeSf, line);
    if (fn !== null) names.add(nameOf(ts, fn));
  }
  if (names.size === 0) return 0;
  const was = swallowingCatchCounts(ts, before, names);
  const now = swallowingCatchCounts(ts, after, names);
  let total = 0;
  for (const name of names) total += Math.max(0, (now.get(name) ?? 0) - (was.get(name) ?? 0));
  return total;
}

/**
 * The code an edit touching the 1-based lines `startLine`..`endLine` sits in: the innermost
 * function-like node that holds the whole span, else the smallest run of top-level statements
 * overlapping it; null when the span touches no code (blank lines, comments).
 */
export function enclosingCodeSpan(
  ts: TsApi,
  source: string,
  startLine: number,
  endLine: number,
): { start: number; end: number; text: string } | null {
  const sf = parse(ts, source);
  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const holder: { fn: FunctionLike | null } = { fn: null };
  const visit = (node: tsTypes.Node): void => {
    const first = lineOf(node.getStart(sf));
    const last = lineOf(node.getEnd());
    if (first > startLine || last < endLine) return;
    if (isFunctionLike(ts, node)) holder.fn = node;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const fn = holder.fn;
  if (fn !== null) {
    const start = fn.getStart(sf);
    return { start, end: fn.getEnd(), text: source.slice(start, fn.getEnd()) };
  }
  const touched = sf.statements.filter(
    (st) => lineOf(st.getStart(sf)) <= endLine && lineOf(st.getEnd()) >= startLine,
  );
  const [firstStatement] = touched;
  const lastStatement = touched[touched.length - 1];
  if (firstStatement === undefined || lastStatement === undefined) return null;
  const start = firstStatement.getStart(sf);
  return { start, end: lastStatement.getEnd(), text: source.slice(start, lastStatement.getEnd()) };
}
