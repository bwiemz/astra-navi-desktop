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

/** A catch swallows the error when its block holds nothing but empty statements, `return`s and such blocks. */
function isSwallowingCatch(ts: TsApi, clause: tsTypes.CatchClause): boolean {
  const quiet = (st: tsTypes.Statement): boolean =>
    ts.isEmptyStatement(st) ||
    ts.isReturnStatement(st) ||
    (ts.isBlock(st) && st.statements.every(quiet));
  return clause.block.statements.every(quiet);
}

type Span = { start: number; end: number };

/** How many swallowing catch clauses lie wholly inside `span`, nested functions and callbacks included. */
function swallowingCatchesIn(ts: TsApi, sf: tsTypes.SourceFile, span: Span): number {
  let n = 0;
  const visit = (node: tsTypes.Node): void => {
    if (node.getEnd() <= span.start || node.getStart(sf) >= span.end) return;
    if (
      ts.isCatchClause(node) &&
      node.getStart(sf) >= span.start &&
      node.getEnd() <= span.end &&
      isSwallowingCatch(ts, node)
    ) {
      n += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

/** A function's text from its first token up to its body: what names it, unchanged by edits inside it. */
function headerOf(sf: tsTypes.SourceFile, fn: FunctionLike): string | null {
  return fn.body === undefined ? null : sf.text.slice(fn.getStart(sf), fn.body.getStart(sf));
}

/** Every function with a body, in source order. */
function functionsOf(ts: TsApi, sf: tsTypes.SourceFile): FunctionLike[] {
  const all: FunctionLike[] = [];
  const visit = (node: tsTypes.Node): void => {
    if (isFunctionLike(ts, node) && node.body !== undefined) all.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return all;
}

/**
 * The span in `after` of the function `fn` of `before`, or null when it cannot be told: the one
 * of the same kind starting at the same place when the text up to there is unchanged, else the
 * one with the same kind and header in the same place among those that share it. That place is
 * trusted only when `fn` is the one such twin the edits touch, on each side: with two or more in
 * the changed text, one may have gone and another come, and the places no longer line up
 * (close round, T3-66).
 */
function spanInAfter(
  ts: TsApi,
  beforeSf: tsTypes.SourceFile,
  afterSf: tsTypes.SourceFile,
  fn: FunctionLike,
  changed: { prefix: number; endBefore: number; endAfter: number },
): Span | null {
  const { prefix } = changed;
  const start = fn.getStart(beforeSf);
  const afterFns = functionsOf(ts, afterSf);
  if (start < prefix) {
    const same = afterFns.filter((f) => f.kind === fn.kind && f.getStart(afterSf) === start);
    const inner = same[same.length - 1];
    if (inner !== undefined) return { start, end: inner.getEnd() };
  }
  const header = headerOf(beforeSf, fn);
  if (header === null) return null;
  const twinsBefore = functionsOf(ts, beforeSf).filter(
    (f) => f.kind === fn.kind && headerOf(beforeSf, f) === header,
  );
  const twinsAfter = afterFns.filter((f) => f.kind === fn.kind && headerOf(afterSf, f) === header);
  if (twinsBefore.length !== twinsAfter.length) return null;
  // Touching the changed text, its ends included: the safe side.
  const touched = (twins: FunctionLike[], sf: tsTypes.SourceFile, end: number): number =>
    twins.filter((f) => f.getStart(sf) <= end && f.getEnd() >= prefix).length;
  if (
    touched(twinsBefore, beforeSf, changed.endBefore) !== 1 ||
    touched(twinsAfter, afterSf, changed.endAfter) !== 1
  ) {
    return null;
  }
  const twin = twinsAfter[twinsBefore.indexOf(fn)];
  return twin === undefined ? null : { start: twin.getStart(afterSf), end: twin.getEnd() };
}

/**
 * How many swallowing catch clauses `after` has, beyond those in `before`, inside the functions
 * that enclose `lines` (1-based, in `before`, where the crash was seen). A catch swallows when its
 * block holds nothing but empty statements and `return`s. Each function is counted by its own
 * source range, so a catch in a callback inside it counts and two anonymous functions never share
 * a count (T3-66). A function whose place in `after` cannot be told is widened to the whole span
 * the edits changed, which can only count more.
 */
export function newSwallowingCatches(
  ts: TsApi,
  before: string,
  after: string,
  lines: readonly number[],
): number {
  const beforeSf = parse(ts, before);
  const afterSf = parse(ts, after);
  const most = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < most && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix += 1;
  let suffix = 0;
  while (
    suffix < most - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  const changedEndBefore = before.length - suffix;
  const changedEndAfter = after.length - suffix;

  const pairs: { before: Span; after: Span }[] = [];
  for (const line of lines) {
    const fn = functionContainingLine(ts, beforeSf, line);
    if (fn === null) continue;
    const span = { start: fn.getStart(beforeSf), end: fn.getEnd() };
    // Wholly before or after what the edits changed: the same text, so the same catches.
    if (span.end <= prefix || span.start >= changedEndBefore) continue;
    const mapped = spanInAfter(ts, beforeSf, afterSf, fn, {
      prefix,
      endBefore: changedEndBefore,
      endAfter: changedEndAfter,
    });
    if (mapped !== null) {
      pairs.push({ before: span, after: mapped });
      continue;
    }
    const start = Math.min(span.start, prefix);
    pairs.push({
      before: { start, end: Math.max(span.end, changedEndBefore) },
      after: {
        start,
        end:
          span.end >= changedEndBefore ? span.end - before.length + after.length : changedEndAfter,
      },
    });
  }
  // A function inside another one counted is already in its count.
  pairs.sort((a, b) => b.before.end - b.before.start - (a.before.end - a.before.start));
  const kept: typeof pairs = [];
  for (const pair of pairs) {
    const inside = kept.some(
      (k) => k.before.start <= pair.before.start && pair.before.end <= k.before.end,
    );
    if (!inside) kept.push(pair);
  }
  let total = 0;
  for (const pair of kept) {
    const was = swallowingCatchesIn(ts, beforeSf, pair.before);
    const now = swallowingCatchesIn(ts, afterSf, pair.after);
    total += Math.max(0, now - was);
  }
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

/** What the fences need of one class: its text, its guarded members and its constructor's value returns. */
export type ClassFacts = {
  name: string;
  text: string;
  /** Members holding a guard token, by name (a private name without its `#`); computed keys are left out. */
  guardedMembers: readonly string[];
  /** `return <value>` statements in its constructors, nested functions and classes left out. */
  constructorReturns: number;
};

function memberName(ts: TsApi, member: tsTypes.ClassElement): string | null {
  const name = member.name;
  if (name === undefined) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isPrivateIdentifier(name)) return name.text.replace(/^#/, "");
  return null;
}

function constructorValueReturns(ts: TsApi, ctor: tsTypes.ConstructorDeclaration): number {
  let n = 0;
  const visit = (node: tsTypes.Node): void => {
    if (isFunctionLike(ts, node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression !== undefined) n += 1;
    ts.forEachChild(node, visit);
  };
  if (ctor.body !== undefined) ts.forEachChild(ctor.body, visit);
  return n;
}

/**
 * Every named class in `source`, keyed by its name and its place among classes of that name
 * (`Gate#0`), with the members that hold a token carrying one of `words` (see `guardWordOf`).
 */
export function classFacts(
  ts: TsApi,
  source: string,
  words: ReadonlySet<string>,
): Map<string, ClassFacts> {
  const sf = parse(ts, source);
  const inText = new RegExp(
    `\\b(?:${[...words].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
  );
  const holdsGuard = (node: tsTypes.Node): boolean => {
    if (guardWordOf(ts, node, words, inText) !== null) return true;
    return ts.forEachChild(node, (child) => (holdsGuard(child) ? true : undefined)) === true;
  };
  const facts = new Map<string, ClassFacts>();
  const seen = new Map<string, number>();
  const visit = (node: tsTypes.Node): void => {
    if (ts.isClassLike(node) && node.name !== undefined) {
      const name = node.name.text;
      const place = seen.get(name) ?? 0;
      seen.set(name, place + 1);
      const guardedMembers: string[] = [];
      let constructorReturns = 0;
      for (const member of node.members) {
        if (ts.isConstructorDeclaration(member)) {
          constructorReturns += constructorValueReturns(ts, member);
        }
        const memberKey = memberName(ts, member);
        if (memberKey !== null && words.size > 0 && holdsGuard(member)) {
          guardedMembers.push(memberKey);
        }
      }
      facts.set(`${name}#${place}`, {
        name,
        text: node.getText(sf),
        guardedMembers,
        constructorReturns,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return facts;
}
