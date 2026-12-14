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
 * The guarded word a token carries, or null: an identifier by its cooked (escape-decoded) text, a
 * private name by its text without the `#`, a string or template-literal part when its decoded
 * text holds one of the words as a whole word, and a regular expression when its pattern does,
 * once every backslash escape (the backslash and the character after it) is made a space.
 */
function guardWordOf(
  ts: TsApi,
  node: tsTypes.Node,
  words: ReadonlySet<string>,
  inText: RegExp,
): string | null {
  if (ts.isIdentifier(node)) return words.has(node.text) ? node.text : null;
  if (ts.isPrivateIdentifier(node)) {
    const name = node.text.startsWith("#") ? node.text.slice(1) : node.text;
    return words.has(name) ? name : null;
  }
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node)
  ) {
    return inText.exec(node.text)?.[0] ?? null;
  }
  if (ts.isRegularExpressionLiteral(node)) {
    // `.text` is the whole literal, `/pattern/flags`; flags never hold a slash.
    const close = node.text.lastIndexOf("/");
    const pattern = close > 0 ? node.text.slice(1, close) : node.text.slice(1);
    return inText.exec(pattern.replace(/\\[\s\S]/g, " "))?.[0] ?? null;
  }
  return null;
}

/** A guard token's unit node, and the headers (outermost first) its text is joined to. */
type Unit = { node: tsTypes.Node; headers: readonly string[] };

/**
 * The source from a declaration's first token (decorators, modifiers, name, type parameters and
 * heritage included) up to and including the `{` that opens its body, which ends at `bodyStart`.
 */
function headerText(sf: tsTypes.SourceFile, declaration: tsTypes.Node, bodyStart: number): string {
  return sf.text.slice(declaration.getStart(sf), bodyStart);
}

/**
 * The unit a guard token freezes. Its statement S is the ancestor that is a direct child of the
 * file, or of the block of a top-level `namespace` or `module`. When S is a class declaration and
 * the token sits in one of its members, the unit is that member (name and body or initializer);
 * otherwise it is S, so a function bound to a name, key or registering call freezes together with
 * that binding. A member is joined to its class's header, and a statement in a namespace or module
 * block to that declaration's header, so an edit to a header changes every guarded unit under it.
 * Null when the token sits in no statement.
 */
function unitOf(ts: TsApi, sf: tsTypes.SourceFile, token: tsTypes.Node): Unit | null {
  const chain: tsTypes.Node[] = []; // from the token up to, not including, the file
  let up: tsTypes.Node | undefined = token;
  while (up !== undefined && !ts.isSourceFile(up)) {
    chain.push(up);
    up = up.parent;
  }
  if (up === undefined || chain.length === 0) return null;
  const headers: string[] = [];
  let at = chain.length - 1;
  const top = chain[at] as tsTypes.Node;
  if (ts.isModuleDeclaration(top) && top.body !== undefined && ts.isModuleBlock(top.body)) {
    if (at >= 2 && chain[at - 1] === top.body) {
      headers.push(headerText(sf, top, top.body.statements.pos));
      at -= 2;
    }
  }
  const statement = chain[at] as tsTypes.Node;
  if (ts.isClassDeclaration(statement) && at >= 1) {
    const inner = chain[at - 1] as tsTypes.Node;
    if (statement.members.some((member) => member === inner)) {
      headers.push(headerText(sf, statement, statement.members.pos));
      return { node: inner, headers };
    }
  }
  return { node: statement, headers };
}

/**
 * Every guarded unit of `source` (see `unitOf`), for each token that carries one of `words` (see
 * `guardWordOf`). Units are counted by their exact text (headers joined to the node's text by a
 * newline), each node once, with one word found in it (for the reason shown to her owner). A
 * token in no statement makes the whole file one unit.
 */
export function guardedUnits(
  ts: TsApi,
  source: string,
  words: ReadonlySet<string>,
): Map<string, { count: number; word: string }> {
  const sf = parse(ts, source);
  const inText = new RegExp(
    `\\b(?:${[...words].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
  );
  const seen = new Set<tsTypes.Node>();
  const units = new Map<string, { count: number; word: string }>();
  const visit = (node: tsTypes.Node): void => {
    const word = words.size === 0 ? null : guardWordOf(ts, node, words, inText);
    if (word !== null) {
      const unit = unitOf(ts, sf, node);
      const key = unit?.node ?? sf;
      if (!seen.has(key)) {
        seen.add(key);
        const text = unit === null ? source : [...unit.headers, unit.node.getText(sf)].join("\n");
        const entry = units.get(text);
        if (entry === undefined) units.set(text, { count: 1, word });
        else entry.count += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return units;
}
