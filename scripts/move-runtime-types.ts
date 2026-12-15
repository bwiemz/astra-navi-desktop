import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as prettier from "prettier";
import ts from "typescript";

/**
 * Moves the daemon's context, subsystem-hook, UI-bridge and option types out of
 * `src/daemon/runtime.ts` into `src/daemon/runtimeTypes.ts`, so runtime.ts stays under its size
 * ceiling (`RUNTIME_MAX_LOC` in tests/p3ArchitectureBoundaries.test.ts). Types only: nothing runs
 * differently.
 *
 * Each declaration is found by name and moves byte for byte, so the same run serves main and next,
 * and serves again on a base that has changed them since: put both files back as the base has
 * them and run it once more. runtime.ts imports the four types back and re-exports them, so
 * nothing that imports them from runtime.ts changes. The imports only the moved types used go
 * with them. The script checks its own work and prints, for each type, the SHA-256 of its text
 * before and after, and the line counts.
 *
 * Run from the checkout root: `node scripts/move-runtime-types.ts`.
 */

const RUNTIME = "src/daemon/runtime.ts";
const TYPES = "src/daemon/runtimeTypes.ts";
const MOVED = [
  "DaemonSubsystemContext",
  "SubsystemLifecycleHooks",
  "DaemonUiBridge",
  "AstraDaemonOptions",
] as const;

const TYPES_HEADER = `/**
 * The daemon's context, subsystem-hook, UI-bridge and option types, moved here unchanged from
 * runtime.ts (scripts/move-runtime-types.ts) to keep that file under its size ceiling. runtime.ts
 * re-exports them, so they can be imported from either.
 */
`;

interface Edit {
  start: number;
  end: number;
  text: string;
}

interface ImportedName {
  declaration: ts.ImportDeclaration;
  /** `default`, `*`, or the exported name. */
  imported: string;
  local: string;
  specifier?: ts.ImportSpecifier;
}

function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function lineStart(text: string, pos: number): number {
  return text.lastIndexOf("\n", pos - 1) + 1;
}

/** A declaration's text with its doc comment and any comment directly above it (no blank line). */
function declarationRange(sf: ts.SourceFile, node: ts.Node): { start: number; end: number } {
  let start = node.getStart(sf, true);
  const comments = ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? [];
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (comment === undefined || comment.pos >= start) continue;
    if (/\n[ \t]*\r?\n/.test(sf.text.slice(comment.end, start))) break;
    start = comment.pos;
  }
  const from = lineStart(sf.text, start);
  if (sf.text.slice(from, start).trim() !== "") {
    throw new Error(`${RUNTIME}: something shares a line with the start of a moved declaration`);
  }
  return { start: from, end: node.getEnd() };
}

function topLevelInterface(sf: ts.SourceFile, name: string): ts.InterfaceDeclaration | undefined {
  return sf.statements.find(
    (st): st is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(st) && st.name.text === name,
  );
}

function leftmost(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isQualifiedName(node)) return leftmost(node.left);
  if (ts.isPropertyAccessExpression(node)) return leftmost(node.expression);
  return undefined;
}

/** The names a type declaration refers to from outside itself. */
function typeNamesIn(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (child: ts.Node): void => {
    if (ts.isComputedPropertyName(child)) {
      throw new Error(`${RUNTIME}: a moved type has a computed key; move it by hand`);
    }
    const name = ts.isTypeReferenceNode(child)
      ? leftmost(child.typeName)
      : ts.isTypeQueryNode(child)
        ? leftmost(child.exprName)
        : ts.isExpressionWithTypeArguments(child)
          ? leftmost(child.expression)
          : undefined;
    if (name !== undefined) names.add(name);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return names;
}

/** An identifier that only names a member, never a binding. */
function namesAMember(id: ts.Identifier): boolean {
  const parent = id.parent;
  return (
    ((ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) &&
      (ts.isPropertyAccessExpression(parent) ? parent.name : parent.right) === id) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
      parent.name === id) ||
    (ts.isBindingElement(parent) && parent.propertyName === id)
  );
}

function namesUsedIn(nodes: readonly ts.Node[]): Set<string> {
  const names = new Set<string>();
  const visit = (child: ts.Node): void => {
    if (ts.isIdentifier(child) && !namesAMember(child)) names.add(child.text);
    ts.forEachChild(child, visit);
  };
  for (const node of nodes) visit(node);
  return names;
}

function importedNames(sf: ts.SourceFile): Map<string, ImportedName> {
  const names = new Map<string, ImportedName>();
  for (const declaration of sf.statements) {
    if (!ts.isImportDeclaration(declaration) || !declaration.importClause) continue;
    const clause = declaration.importClause;
    if (clause.name) {
      names.set(clause.name.text, { declaration, imported: "default", local: clause.name.text });
    }
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      names.set(bindings.name.text, { declaration, imported: "*", local: bindings.name.text });
    }
    if (bindings && ts.isNamedImports(bindings)) {
      for (const specifier of bindings.elements) {
        const imported = (specifier.propertyName ?? specifier.name).text;
        names.set(specifier.name.text, {
          declaration,
          imported,
          local: specifier.name.text,
          specifier,
        });
      }
    }
  }
  return names;
}

function isExported(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function localDeclarations(sf: ts.SourceFile): Map<string, ts.Statement> {
  const declared = new Map<string, ts.Statement>();
  for (const st of sf.statements) {
    if (
      (ts.isInterfaceDeclaration(st) ||
        ts.isTypeAliasDeclaration(st) ||
        ts.isClassDeclaration(st) ||
        ts.isFunctionDeclaration(st) ||
        ts.isEnumDeclaration(st)) &&
      st.name
    ) {
      declared.set(st.name.text, st);
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) declared.set(d.name.text, st);
      }
    }
  }
  return declared;
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Lines as the size ceiling counts them. */
function countLines(text: string): number {
  return text.split("\n").length;
}

async function format(text: string, path: string): Promise<string> {
  const options = (await prettier.resolveConfig(path)) ?? {};
  return prettier.format(text, { ...options, filepath: path });
}

async function main(root: string): Promise<void> {
  const runtimePath = join(root, RUNTIME);
  const typesPath = join(root, TYPES);
  if (existsSync(typesPath)) {
    throw new Error(`${TYPES} is there already: put runtime.ts and it back as the base has them`);
  }
  const before = readFileSync(runtimePath, "utf8");
  const sf = parse(runtimePath, before);

  const moved = MOVED.map((name) => {
    const node = topLevelInterface(sf, name);
    if (!node) throw new Error(`${RUNTIME}: no top-level interface ${name}`);
    if (!isExported(node)) throw new Error(`${RUNTIME}: ${name} is not exported`);
    const range = declarationRange(sf, node);
    return { name, node, range, text: before.slice(range.start, range.end) };
  }).sort((a, b) => a.range.start - b.range.start);

  // What the moved types need: runtime.ts's own imports, and its exported declarations.
  const imports = importedNames(sf);
  const local = localDeclarations(sf);
  const needed = new Set<string>();
  for (const { node } of moved) for (const name of typeNamesIn(node)) needed.add(name);
  for (const { name } of moved) needed.delete(name);

  // In runtime.ts's own import order, so main and next get the same import lines.
  const position = (name: string): number => {
    const imported = imports.get(name);
    return imported ? (imported.specifier ?? imported.declaration).getStart(sf) : Infinity;
  };
  const bySpecifier = new Map<string, string[]>();
  const fromRuntime: string[] = [];
  for (const name of [...needed].sort((a, b) => position(a) - position(b))) {
    const imported = imports.get(name);
    if (imported) {
      const specifier = (imported.declaration.moduleSpecifier as ts.StringLiteral).text;
      const clause =
        imported.imported === "*"
          ? `* as ${name}`
          : imported.imported === "default"
            ? name
            : imported.imported === name
              ? `{ ${name} }`
              : `{ ${imported.imported} as ${name} }`;
      bySpecifier.set(specifier, [...(bySpecifier.get(specifier) ?? []), clause]);
      continue;
    }
    const declaration = local.get(name);
    if (!declaration) continue; // a global type (Promise, Record, AbortSignal, ...)
    if (!isExported(declaration)) {
      throw new Error(`${RUNTIME}: a moved type uses ${name}, which runtime.ts does not export`);
    }
    fromRuntime.push(name);
  }
  const importLines: string[] = [];
  for (const [specifier, clauses] of bySpecifier) {
    const named = clauses.filter((c) => c.startsWith("{")).map((c) => c.slice(2, -2));
    for (const c of clauses.filter((c) => !c.startsWith("{"))) {
      importLines.push(`import type ${c} from "${specifier}";`);
    }
    if (named.length > 0) {
      importLines.push(`import type { ${named.join(", ")} } from "${specifier}";`);
    }
  }
  if (fromRuntime.length > 0) {
    importLines.push(`import type { ${fromRuntime.join(", ")} } from "./runtime.ts";`);
  }
  const head = await format(`${TYPES_HEADER}${importLines.join("\n")}\n`, typesPath);
  const typesText = `${head}\n${moved.map((m) => m.text).join("\n\n")}\n`;

  // runtime.ts: the moved types out, imports nothing else uses out, the four imported back.
  const kept = sf.statements.filter(
    (st) => !ts.isImportDeclaration(st) && !moved.some((m) => m.node === st),
  );
  const stillUsed = namesUsedIn(kept);
  const edits: Edit[] = [];
  for (const { range } of moved) {
    let end = range.end;
    if (before[end] === "\n") end += 1;
    const blank = /^[ \t]*\n/.exec(before.slice(end));
    if (blank) end += blank[0].length;
    edits.push({ start: range.start, end, text: "" });
  }
  const unused = new Map<ts.ImportDeclaration, Set<string>>();
  for (const name of needed) {
    const imported = imports.get(name);
    if (!imported || stillUsed.has(name)) continue;
    // A value import is loaded at run time (verbatimModuleSyntax): taking it away could change
    // what runtime.ts loads, and in what order. That is a person's call, not this script's.
    if (!imported.declaration.importClause?.isTypeOnly && !imported.specifier?.isTypeOnly) {
      throw new Error(
        `${RUNTIME}: only the moved types use ${name}, a value import; make it \`type\` by hand ` +
          `if loading its module has no side effects, then run this again`,
      );
    }
    unused.set(imported.declaration, (unused.get(imported.declaration) ?? new Set()).add(name));
  }
  for (const [declaration, gone] of unused) {
    // A comment on or in an import this changes would be left behind or lost.
    const specifierText = declaration.moduleSpecifier.getText(sf);
    const inside = declaration.getText(sf).replace(specifierText, "");
    if (
      (ts.getLeadingCommentRanges(before, declaration.getFullStart()) ?? []).length > 0 ||
      (ts.getTrailingCommentRanges(before, declaration.getEnd()) ?? []).length > 0 ||
      inside.includes("//") ||
      inside.includes("/*")
    ) {
      throw new Error(
        `${RUNTIME}: the import from ${specifierText} has a comment; take out its unused names by hand`,
      );
    }
    const clause = declaration.importClause as ts.ImportClause;
    const keepDefault = clause.name !== undefined && !gone.has(clause.name.text);
    const bindings = clause.namedBindings;
    const keptNamed =
      bindings && ts.isNamedImports(bindings)
        ? bindings.elements.filter((e) => !gone.has(e.name.text))
        : [];
    const keepNamespace =
      bindings !== undefined && ts.isNamespaceImport(bindings) && !gone.has(bindings.name.text);
    const start = lineStart(before, declaration.getStart(sf));
    let end = declaration.getEnd();
    if (!keepDefault && keptNamed.length === 0 && !keepNamespace) {
      if (before[end] === "\n") end += 1;
      edits.push({ start, end, text: "" });
      continue;
    }
    const braces = `{ ${keptNamed.map((e) => e.getText(sf)).join(", ")} }`;
    if (
      !declaration.getText(sf).includes("\n") &&
      bindings &&
      ts.isNamedImports(bindings) &&
      keptNamed.length > 0 &&
      (keepDefault || !clause.name)
    ) {
      // A one-line import stays one line, however long: only the names nothing uses go.
      edits.push({ start: bindings.getStart(sf), end: bindings.getEnd(), text: braces });
      continue;
    }
    const parts: string[] = [];
    if (keepDefault && clause.name) parts.push(clause.name.text);
    if (keepNamespace && bindings && ts.isNamespaceImport(bindings)) {
      parts.push(`* as ${bindings.name.text}`);
    }
    if (keptNamed.length > 0) parts.push(braces);
    const text = `import ${clause.isTypeOnly ? "type " : ""}${parts.join(", ")} from ${declaration.moduleSpecifier.getText(sf)};`;
    edits.push({ start, end, text: (await format(text, runtimePath)).trimEnd() });
  }
  const lastImport = sf.statements.filter(ts.isImportDeclaration).at(-1);
  if (!lastImport) throw new Error(`${RUNTIME}: no imports to put the moved types' import after`);
  const names = MOVED.join(", ");
  const bringBack = await format(
    `import type { ${names} } from "./runtimeTypes.ts";\nexport type { ${names} };\n`,
    runtimePath,
  );
  edits.push({
    start: lastImport.getEnd(),
    end: lastImport.getEnd(),
    text: `\n${bringBack.trimEnd()}`,
  });

  edits.sort((a, b) => b.start - a.start);
  for (let i = 1; i < edits.length; i += 1) {
    const later = edits[i - 1];
    const earlier = edits[i];
    if (later && earlier && earlier.end > later.start) {
      throw new Error(`${RUNTIME}: two changes overlap; move by hand`);
    }
  }
  let after = before;
  for (const edit of edits) after = after.slice(0, edit.start) + edit.text + after.slice(edit.end);

  // Check the work before writing anything: every type is in the new file byte for byte, and none
  // is left in runtime.ts.
  const typesSf = parse(typesPath, typesText);
  const runtimeSf = parse(runtimePath, after);
  const report: string[] = [];
  for (const m of moved) {
    const there = topLevelInterface(typesSf, m.name);
    if (!there) throw new Error(`${TYPES}: ${m.name} did not arrive`);
    const range = declarationRange(typesSf, there);
    const text = typesText.slice(range.start, range.end);
    if (text !== m.text) throw new Error(`${TYPES}: ${m.name} changed on the way`);
    if (topLevelInterface(runtimeSf, m.name))
      throw new Error(`${RUNTIME}: ${m.name} is still there`);
    report.push(
      `${m.name}: ${countLines(m.text)} lines, sha256 ${sha(m.text)} in ${RUNTIME} = ${sha(text)} in ${TYPES}`,
    );
  }

  writeFileSync(typesPath, typesText);
  writeFileSync(runtimePath, after);
  console.log(report.join("\n"));
  console.log(
    `${RUNTIME}: ${countLines(before)} -> ${countLines(after)} lines; ${TYPES}: ${countLines(typesText)} lines`,
  );
}

await main(process.cwd());
