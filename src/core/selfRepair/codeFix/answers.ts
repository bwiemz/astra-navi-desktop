/** The brain's two answers, their JSON schemas, and the check on the test text it writes. */
import { posix } from "node:path";
import type * as tsTypes from "typescript";
import { z } from "zod";
import { SUPPRESSION_MARKERS, suppressionCount } from "./fences.ts";
import type { TsApi } from "./tsParser.ts";

export const TestAnswer = z.object({ test: z.string().min(1).max(12_000) });
export const TEST_ANSWER_SCHEMA = z.toJSONSchema(TestAnswer);

export const EditsAnswer = z.object({
  edits: z
    .array(z.object({ path: z.string(), search: z.string().min(1), replace: z.string() }))
    .min(1)
    .max(6),
  why: z.string().min(1).max(600),
});
export const EDITS_ANSWER_SCHEMA = z.toJSONSchema(EditsAnswer);

const MAX_TEST_LINES = 200;
/** Her test lives here, so relative imports resolve from this folder. */
const TEST_DIR = "tests/selfRepairCodeFix";

/** Her test is committed into the owner's repo and runs in his CI, so only inert node modules. */
const NODE_ALLOWED: ReadonlySet<string> = new Set([
  "node:assert",
  "node:assert/strict",
  "node:buffer",
  "node:events",
  "node:fs",
  "node:fs/promises",
  "node:os",
  "node:path",
  "node:stream",
  "node:timers",
  "node:timers/promises",
  "node:url",
  "node:util",
]);
const BANNED_WORDS: ReadonlySet<string> = new Set([
  "only",
  "skip",
  "todo",
  "skipIf",
  "runIf",
  "fails",
]);
const BANNED_IDENTIFIERS: ReadonlySet<string> = new Set([
  "require",
  "eval",
  "Function",
  "createRequire",
  "process",
  "globalThis",
  "global",
  "Reflect",
  "constructor",
  "getBuiltinModule",
  "binding",
  "dlopen",
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
  "EventSource",
]);
/** vitest calls that take a module specifier as their first argument. */
const VI_MODULE_FNS: ReadonlySet<string> = new Set([
  "mock",
  "doMock",
  "importActual",
  "importMock",
  "unmock",
  "doUnmock",
]);
const TEST_OBJECTS: ReadonlySet<string> = new Set(["it", "test", "describe", "suite", "vi"]);

function importAllowed(spec: string): boolean {
  if (spec === "vitest" || NODE_ALLOWED.has(spec)) return true;
  if (!spec.startsWith("./") && !spec.startsWith("../")) return false;
  const resolved = posix.normalize(posix.join(TEST_DIR, spec));
  return resolved.startsWith("src/") || resolved.startsWith("tests/helpers/");
}

function clip(text: string): string {
  return text.slice(0, 80);
}

/** Why the test text is not acceptable; an empty list means it is. */
export function checkTestText(text: string, ts: TsApi): string[] {
  const reasons = new Set<string>();
  if (text.split("\n").length > MAX_TEST_LINES) {
    reasons.add(`The test is longer than ${MAX_TEST_LINES} lines.`);
  }
  // Her test is a new file, so any such comment in it is one more (I3).
  for (const { name, pattern } of SUPPRESSION_MARKERS) {
    if (suppressionCount(text, pattern) > 0)
      reasons.add(`The test turns a check off with ${name}.`);
  }
  const sf = ts.createSourceFile("test.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const checkSpec = (arg: tsTypes.Node | undefined, what: string): void => {
    if (arg === undefined || !ts.isStringLiteral(arg)) {
      reasons.add(`The test has ${what} whose module is not a plain string.`);
    } else if (!importAllowed(arg.text)) {
      reasons.add(
        `The test imports "${clip(arg.text)}", which is not vitest, an allowed node module, src/ or tests/helpers/.`,
      );
    }
  };
  let hasTest = false;
  const isViMember = (n: tsTypes.Node): n is tsTypes.PropertyAccessExpression =>
    ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "vi";

  const visit = (node: tsTypes.Node): void => {
    if (ts.isImportDeclaration(node)) {
      checkSpec(node.moduleSpecifier, "an import");
      const clause = node.importClause;
      if (ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "vitest") {
        const bindings = clause?.namedBindings;
        if (
          clause?.name !== undefined ||
          (bindings !== undefined && ts.isNamespaceImport(bindings)) ||
          (bindings !== undefined &&
            ts.isNamedImports(bindings) &&
            bindings.elements.some((e) => e.propertyName !== undefined || e.name.text === "vitest"))
        ) {
          reasons.add("The test imports vitest as a default, a namespace or under another name.");
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      checkSpec(node.moduleSpecifier, "a re-export");
    } else if (ts.isImportEqualsDeclaration(node)) {
      reasons.add("The test uses import = require.");
    } else if (ts.isImportTypeNode(node)) {
      const arg = ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
      checkSpec(arg, "an import type");
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        checkSpec(node.arguments[0], "a dynamic import");
        const first = node.arguments[0];
        if (first !== undefined && ts.isStringLiteral(first) && first.text === "vitest") {
          reasons.add("The test imports vitest dynamically.");
        }
      } else if (ts.isIdentifier(callee) && (callee.text === "it" || callee.text === "test"))
        hasTest = true;
      else if (ts.isPropertyAccessExpression(callee) && VI_MODULE_FNS.has(callee.name.text)) {
        checkSpec(node.arguments[0], `a call to ${callee.name.text}`);
      }
    } else if (ts.isMetaProperty(node)) {
      const parent = node.parent;
      if (!(ts.isPropertyAccessExpression(parent) && parent.name.text === "url")) {
        reasons.add("The test uses import.meta other than import.meta.url.");
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      TEST_OBJECTS.has(node.expression.text) &&
      !ts.isStringLiteral(node.argumentExpression)
    ) {
      reasons.add("The test reaches a vitest member by a computed name.");
    }

    if (ts.isIdentifier(node)) {
      if (BANNED_IDENTIFIERS.has(node.text)) reasons.add(`The test uses ${node.text}.`);
      const parent = node.parent;
      if (node.text === "vi") {
        const isImportName = ts.isImportSpecifier(parent);
        const isObject = ts.isPropertyAccessExpression(parent) && parent.expression === node;
        const isMemberName = ts.isPropertyAccessExpression(parent) && parent.name === node;
        if (!isImportName && !isObject && !isMemberName) {
          reasons.add("The test uses vi other than as vi.name.");
        }
      }
      if (
        ts.isPropertyAccessExpression(parent) &&
        parent.name === node &&
        VI_MODULE_FNS.has(node.text) &&
        (node.text !== "mock" || isViMember(parent))
      ) {
        const direct = ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
        if (!direct) reasons.add(`The test uses vi.${node.text} other than as a direct call.`);
      }
    }
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      (VI_MODULE_FNS.has(node.text) || BANNED_IDENTIFIERS.has(node.text))
    ) {
      reasons.add(`The test has the text "${node.text}" in a string.`);
    }
    if (
      (ts.isIdentifier(node) ||
        ts.isPrivateIdentifier(node) ||
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      BANNED_WORDS.has(node.text)
    ) {
      reasons.add("The test uses only, skip, todo, skipIf, runIf or fails.");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!hasTest) reasons.add("The test has no it() or test() call.");
  return [...reasons];
}
