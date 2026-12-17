import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type ts from "typescript";
import { openNoFollow } from "./noFollowOpen.ts";
import { isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Phase v6.4 Track 1 — RepoGraph AST Symbol Graph (`arXiv:2410.14684`).
 *
 * Parses real workspace code symbols (functions, classes, methods, exports, interfaces,
 * types, structs, UCLASS/UFUNCTIONs) and directed call/import/inheritance edges across:
 * - TypeScript / JavaScript via TypeScript's real compiler AST (`typescript` lazy import)
 * - C++ / Unreal Engine 5 (`.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.inl`, `.cs`)
 * - Rust (`.rs`)
 * - Python (`.py`)
 *
 * Security invariants:
 * - Strict canonical workspace containment (`realpath` prefix check with path separator boundary)
 * - Immediate fail-closed symlink rejection (`lstat` + `openNoFollow`) at every directory & file hop
 * - Sensitive / credential files (`.env`, `.ssh`, private keys) and build/vendor dirs skipped & refused
 * - Bounded file count & file size ceilings so large repos never OOM or hang
 */

export type RepoAstLanguage = "typescript" | "javascript" | "cpp" | "rust" | "python";

export type RepoAstSymbolKind =
  | "function"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "enum"
  | "struct"
  | "trait"
  | "variable"
  | "uclass"
  | "ufunction";

export type RepoAstEdgeKind = "imports" | "calls" | "extends" | "implements";

export interface RepoAstSymbol {
  readonly id: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: RepoAstSymbolKind;
  readonly file: string;
  readonly line: number;
  readonly endLine: number;
  readonly exported: boolean;
  readonly language: RepoAstLanguage;
  readonly signature: string;
}

export interface RepoAstEdge {
  readonly fromSymbolId: string;
  readonly toSymbolId: string;
  readonly toName: string;
  readonly kind: RepoAstEdgeKind;
  readonly file: string;
  readonly line: number;
  readonly resolved: boolean;
}

export interface RepoAstRejectedPath {
  readonly path: string;
  readonly reason: "symlink_rejected" | "outside_workspace" | "sensitive_path" | "too_large" | "unreadable";
}

export interface RepoAstGraphSnapshot {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly rootDir: string;
  readonly indexedAt: string;
  readonly parserBackend: "typescript-ast" | "structured-fallback";
  readonly fileCount: number;
  readonly totalSourceBytes: number;
  readonly symbols: readonly RepoAstSymbol[];
  readonly edges: readonly RepoAstEdge[];
  readonly fileDigests: Readonly<Record<string, string>>;
  readonly rejectedPaths: readonly RepoAstRejectedPath[];
}

export interface IndexWorkspaceAstOptions {
  readonly projectId: string;
  readonly rootDir: string;
  /** Optional relative paths inside `rootDir` to inspect specifically (each checked for traversal/symlinks). */
  readonly targetPaths?: readonly string[];
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly nowIso?: string;
}

export interface RepoSymbolQueryInput {
  readonly symbolName?: string;
  readonly file?: string;
  readonly kind?: RepoAstSymbolKind;
  readonly direction?: "callers" | "callees" | "both";
  readonly depth?: number;
  readonly limit?: number;
}

export interface RepoSymbolQueryResult {
  readonly projectId: string;
  readonly matchedSymbols: readonly RepoAstSymbol[];
  readonly callers: readonly { edge: RepoAstEdge; symbol: RepoAstSymbol | null }[];
  readonly callees: readonly { edge: RepoAstEdge; symbol: RepoAstSymbol | null }[];
  readonly imports: readonly RepoAstEdge[];
  readonly importedBy: readonly RepoAstEdge[];
  readonly compactContext: string;
  readonly estimatedTokens: number;
  readonly fullRepoEstimatedTokens: number;
}

const DEFAULT_MAX_FILES = 400;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "out",
  "build",
  "target",
  "Intermediate",
  "Binaries",
  "DerivedDataCache",
  "Saved",
  ".next",
  ".vite",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
]);

const TS_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts"]);
const JS_EXTS: ReadonlySet<string> = new Set([".js", ".jsx", ".mjs", ".cjs"]);
const CPP_EXTS: ReadonlySet<string> = new Set([".cpp", ".cc", ".cxx", ".h", ".hpp", ".inl", ".cs"]);
const RUST_EXTS: ReadonlySet<string> = new Set([".rs"]);
const PY_EXTS: ReadonlySet<string> = new Set([".py"]);

const CALL_KEYWORDS_IGNORE: ReadonlySet<string> = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "sizeof",
  "typeof",
  "await",
  "super",
  "this",
  "new",
  "delete",
  "throw",
  "match",
  "print",
  "assert",
  "static_cast",
  "dynamic_cast",
  "reinterpret_cast",
  "const_cast",
]);

let cachedTsModule: typeof ts | null | undefined;

async function loadTypeScriptCompiler(): Promise<typeof ts | null> {
  if (cachedTsModule !== undefined) return cachedTsModule;
  try {
    const mod = (await import("typescript")) as unknown as { default?: typeof ts } & typeof ts;
    cachedTsModule = mod.default ?? mod;
  } catch {
    cachedTsModule = null;
  }
  return cachedTsModule;
}

function toPosix(relPath: string): string {
  return relPath.split("\\").join("/");
}

/** Strict lexical + canonical workspace containment check. */
export function isPathStrictlyInsideRoot(candidatePath: string, rootPath: string): boolean {
  const absCand = resolve(candidatePath);
  const absRoot = resolve(rootPath);
  if (absCand === absRoot) return true;
  const prefix = absRoot.endsWith(sep) ? absRoot : `${absRoot}${sep}`;
  if (process.platform === "win32") {
    return absCand.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return absCand.startsWith(prefix);
}

/**
 * Validates that `candidatePath` is strictly inside `rootReal`, contains NO symlinks along its
 * relative path components, and is not a sensitive/credential path.
 */
export async function validateContainedNonSymlinkPath(
  rootReal: string,
  candidatePath: string,
): Promise<
  | { ok: true; absPath: string; relPosix: string }
  | { ok: false; reason: RepoAstRejectedPath["reason"] }
> {
  const absRaw = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(rootReal, candidatePath);
  if (!isPathStrictlyInsideRoot(absRaw, rootReal)) {
    return { ok: false, reason: "outside_workspace" };
  }
  if (isSensitivePath(absRaw)) {
    return { ok: false, reason: "sensitive_path" };
  }

  // Walk every path segment below rootReal using lstat to reject any symlink hop.
  const relFromRoot = relative(rootReal, absRaw);
  const segments = relFromRoot ? relFromRoot.split(/[\\/]+/).filter(Boolean) : [];
  let cursor = rootReal;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) {
        return { ok: false, reason: "symlink_rejected" };
      }
    } catch {
      return { ok: false, reason: "unreadable" };
    }
  }

  let candReal: string;
  try {
    candReal = await realpath(absRaw);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (!isPathStrictlyInsideRoot(candReal, rootReal)) {
    return { ok: false, reason: "outside_workspace" };
  }
  return { ok: true, absPath: candReal, relPosix: toPosix(relative(rootReal, candReal)) };
}

function detectLanguage(filePath: string): RepoAstLanguage | null {
  const ext = extname(filePath).toLowerCase();
  if (TS_EXTS.has(ext)) return "typescript";
  if (JS_EXTS.has(ext)) return "javascript";
  if (CPP_EXTS.has(ext)) return "cpp";
  if (RUST_EXTS.has(ext)) return "rust";
  if (PY_EXTS.has(ext)) return "python";
  return null;
}

function makeSymbolId(file: string, qualifiedName: string, kind: RepoAstSymbolKind, line: number): string {
  return `${file}::${qualifiedName}#${kind}@${line}`;
}

function makeFileSymbolId(file: string): string {
  return `${file}::<module>`;
}

function cleanSignature(raw: string): string {
  return withoutSecrets(raw).replace(/\s+/g, " ").trim().slice(0, 220);
}

interface RawExtractedFile {
  readonly file: string;
  readonly language: RepoAstLanguage;
  readonly symbols: RepoAstSymbol[];
  readonly rawEdges: Array<{
    fromSymbolId: string;
    toName: string;
    kind: RepoAstEdgeKind;
    file: string;
    line: number;
  }>;
}

function hasExportModifier(tsLib: typeof ts, node: ts.Node): boolean {
  if (!tsLib.canHaveModifiers(node)) return false;
  const mods = tsLib.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === tsLib.SyntaxKind.ExportKeyword));
}

function parseTsJsWithCompilerAst(
  tsLib: typeof ts,
  file: string,
  sourceText: string,
  language: "typescript" | "javascript",
): RawExtractedFile {
  const sf = tsLib.createSourceFile(file, sourceText, tsLib.ScriptTarget.Latest, true);
  const symbols: RepoAstSymbol[] = [];
  const rawEdges: RawExtractedFile["rawEdges"] = [];
  const moduleId = makeFileSymbolId(file);

  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;

  function recordCallEdgesInBody(bodyNode: ts.Node, ownerSymbolId: string): void {
    const walkBody = (node: ts.Node): void => {
      // Do not descend into nested named declarations that own their own symbol ID.
      if (
        node !== bodyNode &&
        (tsLib.isFunctionDeclaration(node) ||
          tsLib.isClassDeclaration(node) ||
          tsLib.isMethodDeclaration(node))
      ) {
        return;
      }
      if (tsLib.isCallExpression(node) || tsLib.isNewExpression(node)) {
        const expr = node.expression;
        let calleeName = "";
        if (tsLib.isIdentifier(expr)) {
          calleeName = expr.text;
        } else if (tsLib.isPropertyAccessExpression(expr)) {
          calleeName = expr.name.text;
        }
        if (calleeName && !CALL_KEYWORDS_IGNORE.has(calleeName)) {
          rawEdges.push({
            fromSymbolId: ownerSymbolId,
            toName: calleeName,
            kind: "calls",
            file,
            line: lineOf(node.getStart(sf)),
          });
        }
      }
      tsLib.forEachChild(node, walkBody);
    };
    walkBody(bodyNode);
  }

  function visit(node: ts.Node, enclosingClass?: string): void {
    if (tsLib.isImportDeclaration(node) && tsLib.isStringLiteral(node.moduleSpecifier)) {
      rawEdges.push({
        fromSymbolId: moduleId,
        toName: node.moduleSpecifier.text,
        kind: "imports",
        file,
        line: lineOf(node.getStart(sf)),
      });
      return;
    }

    if (
      tsLib.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      tsLib.isStringLiteral(node.moduleSpecifier)
    ) {
      rawEdges.push({
        fromSymbolId: moduleId,
        toName: node.moduleSpecifier.text,
        kind: "imports",
        file,
        line: lineOf(node.getStart(sf)),
      });
      return;
    }

    if (tsLib.isFunctionDeclaration(node) && node.name) {
      const name = node.name.text;
      const startLine = lineOf(node.getStart(sf));
      const endLine = lineOf(node.getEnd());
      const qualifiedName = enclosingClass ? `${enclosingClass}.${name}` : name;
      const symId = makeSymbolId(file, qualifiedName, "function", startLine);
      const header = sourceText.slice(node.getStart(sf), node.body ? node.body.getStart(sf) : node.getEnd());
      symbols.push({
        id: symId,
        name,
        qualifiedName,
        kind: "function",
        file,
        line: startLine,
        endLine,
        exported: hasExportModifier(tsLib, node),
        language,
        signature: cleanSignature(header),
      });
      if (node.body) recordCallEdgesInBody(node.body, symId);
      return;
    }

    if (tsLib.isClassDeclaration(node) && node.name) {
      const className = node.name.text;
      const startLine = lineOf(node.getStart(sf));
      const endLine = lineOf(node.getEnd());
      const symId = makeSymbolId(file, className, "class", startLine);
      const openBraceIdx = sourceText.indexOf("{", node.getStart(sf));
      const header = sourceText.slice(
        node.getStart(sf),
        openBraceIdx > node.getStart(sf) ? openBraceIdx : node.getEnd(),
      );
      symbols.push({
        id: symId,
        name: className,
        qualifiedName: className,
        kind: "class",
        file,
        line: startLine,
        endLine,
        exported: hasExportModifier(tsLib, node),
        language,
        signature: cleanSignature(header),
      });
      for (const clause of node.heritageClauses ?? []) {
        const edgeKind: RepoAstEdgeKind =
          clause.token === tsLib.SyntaxKind.ExtendsKeyword ? "extends" : "implements";
        for (const exprType of clause.types) {
          const targetName = exprType.expression.getText(sf).trim();
          if (targetName) {
            rawEdges.push({
              fromSymbolId: symId,
              toName: targetName,
              kind: edgeKind,
              file,
              line: lineOf(exprType.getStart(sf)),
            });
          }
        }
      }
      for (const member of node.members) {
        if (tsLib.isMethodDeclaration(member) && member.name) {
          const methodName = member.name.getText(sf).replace(/^["']|["']$/g, "");
          const mStart = lineOf(member.getStart(sf));
          const mEnd = lineOf(member.getEnd());
          const qualifiedName = `${className}.${methodName}`;
          const mId = makeSymbolId(file, qualifiedName, "method", mStart);
          const mHeader = sourceText.slice(
            member.getStart(sf),
            member.body ? member.body.getStart(sf) : member.getEnd(),
          );
          symbols.push({
            id: mId,
            name: methodName,
            qualifiedName,
            kind: "method",
            file,
            line: mStart,
            endLine: mEnd,
            exported: hasExportModifier(tsLib, node),
            language,
            signature: cleanSignature(mHeader),
          });
          if (member.body) recordCallEdgesInBody(member.body, mId);
        }
      }
      return;
    }

    if (tsLib.isInterfaceDeclaration(node)) {
      const name = node.name.text;
      const startLine = lineOf(node.getStart(sf));
      const endLine = lineOf(node.getEnd());
      symbols.push({
        id: makeSymbolId(file, name, "interface", startLine),
        name,
        qualifiedName: name,
        kind: "interface",
        file,
        line: startLine,
        endLine,
        exported: hasExportModifier(tsLib, node),
        language,
        signature: cleanSignature(`interface ${name}`),
      });
      return;
    }

    if (tsLib.isTypeAliasDeclaration(node)) {
      const name = node.name.text;
      const startLine = lineOf(node.getStart(sf));
      const endLine = lineOf(node.getEnd());
      symbols.push({
        id: makeSymbolId(file, name, "type", startLine),
        name,
        qualifiedName: name,
        kind: "type",
        file,
        line: startLine,
        endLine,
        exported: hasExportModifier(tsLib, node),
        language,
        signature: cleanSignature(sourceText.slice(node.getStart(sf), Math.min(node.getEnd(), node.getStart(sf) + 160))),
      });
      return;
    }

    if (tsLib.isEnumDeclaration(node)) {
      const name = node.name.text;
      const startLine = lineOf(node.getStart(sf));
      const endLine = lineOf(node.getEnd());
      symbols.push({
        id: makeSymbolId(file, name, "enum", startLine),
        name,
        qualifiedName: name,
        kind: "enum",
        file,
        line: startLine,
        endLine,
        exported: hasExportModifier(tsLib, node),
        language,
        signature: cleanSignature(`enum ${name}`),
      });
      return;
    }

    if (tsLib.isVariableStatement(node)) {
      const exported = hasExportModifier(tsLib, node);
      for (const decl of node.declarationList.declarations) {
        if (!tsLib.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const init = decl.initializer;
        const isFnInit = Boolean(init && (tsLib.isArrowFunction(init) || tsLib.isFunctionExpression(init)));
        if (!exported && !isFnInit) continue;
        const startLine = lineOf(decl.getStart(sf));
        const endLine = lineOf(decl.getEnd());
        const kind: RepoAstSymbolKind = isFnInit ? "function" : "variable";
        const symId = makeSymbolId(file, name, kind, startLine);
        symbols.push({
          id: symId,
          name,
          qualifiedName: name,
          kind,
          file,
          line: startLine,
          endLine,
          exported,
          language,
          signature: cleanSignature(
            sourceText.slice(decl.getStart(sf), Math.min(decl.getEnd(), decl.getStart(sf) + 160)),
          ),
        });
        if (init && (tsLib.isArrowFunction(init) || tsLib.isFunctionExpression(init))) {
          recordCallEdgesInBody(init.body, symId);
        }
      }
      return;
    }

    tsLib.forEachChild(node, (child) => visit(child, enclosingClass));
  }

  visit(sf);
  return { file, language, symbols, rawEdges };
}

function scanCallIdentifiersInLines(
  lines: readonly string[],
  startLineIdx: number,
  endLineIdx: number,
  ownerSymbolId: string,
  file: string,
  outEdges: RawExtractedFile["rawEdges"],
): void {
  const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (let i = startLineIdx; i <= Math.min(endLineIdx, lines.length - 1); i += 1) {
    const line = lines[i] ?? "";
    const stripped = line.replace(/\/\/.*$/, "").replace(/#.*$/, "");
    for (const m of stripped.matchAll(callRe)) {
      const callee = m[1];
      if (!callee || CALL_KEYWORDS_IGNORE.has(callee)) continue;
      outEdges.push({
        fromSymbolId: ownerSymbolId,
        toName: callee,
        kind: "calls",
        file,
        line: i + 1,
      });
    }
  }
}

function findBraceBlockEndLine(lines: readonly string[], startIdx: number): number {
  let depth = 0;
  let opened = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    for (const ch of line) {
      if (ch === "{") {
        depth += 1;
        opened = true;
      } else if (ch === "}") {
        depth -= 1;
        if (opened && depth <= 0) return i;
      }
    }
    if (!opened && line.includes(";")) return i;
  }
  return Math.min(lines.length - 1, startIdx + 20);
}

function parseTsJsStructuredFallback(
  file: string,
  sourceText: string,
  language: "typescript" | "javascript",
): RawExtractedFile {
  const lines = sourceText.split(/\r?\n/);
  const symbols: RepoAstSymbol[] = [];
  const rawEdges: RawExtractedFile["rawEdges"] = [];
  const moduleId = makeFileSymbolId(file);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const line = raw.trim();
    const imp = /^(?:import|export)\b[^"']*from\s+["']([^"']+)["']/.exec(line);
    if (imp?.[1]) {
      rawEdges.push({ fromSymbolId: moduleId, toName: imp[1], kind: "imports", file, line: i + 1 });
      continue;
    }
    const fn = /^(export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(line);
    if (fn?.[2]) {
      const endIdx = findBraceBlockEndLine(lines, i);
      const symId = makeSymbolId(file, fn[2], "function", i + 1);
      symbols.push({
        id: symId,
        name: fn[2],
        qualifiedName: fn[2],
        kind: "function",
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: Boolean(fn[1]),
        language,
        signature: cleanSignature(line),
      });
      scanCallIdentifiersInLines(lines, i + 1, endIdx, symId, file, rawEdges);
      continue;
    }
    const cls = /^(export\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+extends\s+([A-Za-z_$][A-Za-z0-9_$]*))?/.exec(line);
    if (cls?.[2]) {
      const endIdx = findBraceBlockEndLine(lines, i);
      const symId = makeSymbolId(file, cls[2], "class", i + 1);
      symbols.push({
        id: symId,
        name: cls[2],
        qualifiedName: cls[2],
        kind: "class",
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: Boolean(cls[1]),
        language,
        signature: cleanSignature(line),
      });
      if (cls[3]) {
        rawEdges.push({ fromSymbolId: symId, toName: cls[3], kind: "extends", file, line: i + 1 });
      }
    }
  }
  return { file, language, symbols, rawEdges };
}

function parseCppUe5Structured(file: string, sourceText: string): RawExtractedFile {
  const lines = sourceText.split(/\r?\n/);
  const symbols: RepoAstSymbol[] = [];
  const rawEdges: RawExtractedFile["rawEdges"] = [];
  const moduleId = makeFileSymbolId(file);
  let pendingUClass = false;
  let pendingUFunction = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line || line.startsWith("//")) continue;

    const inc = /^#include\s+["<]([^">]+)[">]/.exec(line);
    if (inc?.[1]) {
      rawEdges.push({ fromSymbolId: moduleId, toName: inc[1], kind: "imports", file, line: i + 1 });
      continue;
    }

    if (/^UCLASS\s*\(/.test(line)) {
      pendingUClass = true;
      continue;
    }
    if (/^UFUNCTION\s*\(/.test(line)) {
      pendingUFunction = true;
      continue;
    }

    // Class / struct declaration (with optional UE API macro e.g. `class MYGAME_API APlayerCharacter : public ACharacter`)
    const cls =
      /^(?:class|struct)\s+(?:[A-Z0-9_]+_API\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*(?:public|protected|private)\s+([A-Za-z_][A-Za-z0-9_:]*))?\s*(?:\{|$)/.exec(
        line,
      );
    if (cls?.[1]) {
      const kind: RepoAstSymbolKind = pendingUClass
        ? "uclass"
        : line.startsWith("struct")
          ? "struct"
          : "class";
      pendingUClass = false;
      const endIdx = findBraceBlockEndLine(lines, i);
      const symId = makeSymbolId(file, cls[1], kind, i + 1);
      symbols.push({
        id: symId,
        name: cls[1],
        qualifiedName: cls[1],
        kind,
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: line.includes("_API") || file.endsWith(".h") || file.endsWith(".hpp"),
        language: "cpp",
        signature: cleanSignature(line),
      });
      if (cls[2]) {
        const baseName = cls[2].split("::").at(-1) ?? cls[2];
        rawEdges.push({ fromSymbolId: symId, toName: baseName, kind: "extends", file, line: i + 1 });
      }
      continue;
    }

    // Out-of-line C++ method definition: `void APlayerCharacter::TakeDamage(float Amount)`
    const methodDef =
      /^(?:virtual\s+|inline\s+|static\s+|const\s+)*[A-Za-z_][A-Za-z0-9_:<>*&\s]{0,60}\s+([A-Za-z_][A-Za-z0-9_]*)::([A-Za-z_~][A-Za-z0-9_]*)\s*\([^;]*\)\s*(?:const\s*)?(?:override\s*)?\{?/.exec(
        line,
      );
    if (methodDef?.[1] && methodDef[2]) {
      const qual = `${methodDef[1]}::${methodDef[2]}`;
      const kind: RepoAstSymbolKind = pendingUFunction ? "ufunction" : "method";
      pendingUFunction = false;
      const endIdx = findBraceBlockEndLine(lines, i);
      const symId = makeSymbolId(file, qual, kind, i + 1);
      symbols.push({
        id: symId,
        name: methodDef[2],
        qualifiedName: qual,
        kind,
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: true,
        language: "cpp",
        signature: cleanSignature(line),
      });
      scanCallIdentifiersInLines(lines, i + 1, endIdx, symId, file, rawEdges);
      continue;
    }

    // Free function or UFUNCTION declaration/definition
    const fnDef =
      /^(?:virtual\s+|inline\s+|static\s+|FORCEINLINE\s+)?(?:void|bool|int\w*|float|double|FString|FName|FVector|auto|[A-Z][A-Za-z0-9_<>:*&]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?:const\s*)?(?:override\s*)?(?:\{|;)/.exec(
        line,
      );
    if (fnDef?.[1] && !CALL_KEYWORDS_IGNORE.has(fnDef[1])) {
      const kind: RepoAstSymbolKind = pendingUFunction ? "ufunction" : "function";
      pendingUFunction = false;
      const endIdx = line.endsWith(";") ? i : findBraceBlockEndLine(lines, i);
      const symId = makeSymbolId(file, fnDef[1], kind, i + 1);
      symbols.push({
        id: symId,
        name: fnDef[1],
        qualifiedName: fnDef[1],
        kind,
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: file.endsWith(".h") || file.endsWith(".hpp") || kind === "ufunction",
        language: "cpp",
        signature: cleanSignature(line),
      });
      if (endIdx > i) {
        scanCallIdentifiersInLines(lines, i + 1, endIdx, symId, file, rawEdges);
      }
      continue;
    }

    if (pendingUFunction && !line.startsWith("UPROPERTY")) {
      pendingUFunction = false;
    }
  }

  return { file, language: "cpp", symbols, rawEdges };
}

function parseRustStructured(file: string, sourceText: string): RawExtractedFile {
  const lines = sourceText.split(/\r?\n/);
  const symbols: RepoAstSymbol[] = [];
  const rawEdges: RawExtractedFile["rawEdges"] = [];
  const moduleId = makeFileSymbolId(file);
  let currentImpl: string | null = null;
  let currentImplEnd = -1;

  for (let i = 0; i < lines.length; i += 1) {
    if (i > currentImplEnd) currentImpl = null;
    const line = (lines[i] ?? "").trim();
    if (!line || line.startsWith("//")) continue;

    const useMatch = /^(?:pub\s+)?(?:use|mod)\s+([A-Za-z0-9_:]+)/.exec(line);
    if (useMatch?.[1]) {
      rawEdges.push({ fromSymbolId: moduleId, toName: useMatch[1], kind: "imports", file, line: i + 1 });
      continue;
    }

    const implMatch = /^impl(?:<[^>]*>)?\s+(?:([A-Za-z_][A-Za-z0-9_]*)\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
    if (implMatch?.[2]) {
      currentImpl = implMatch[2];
      currentImplEnd = findBraceBlockEndLine(lines, i);
      continue;
    }

    const structOrTrait = /^(pub\s+)?(struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
    if (structOrTrait?.[2] && structOrTrait[3]) {
      const kind = structOrTrait[2] as "struct" | "enum" | "trait";
      const endIdx = findBraceBlockEndLine(lines, i);
      symbols.push({
        id: makeSymbolId(file, structOrTrait[3], kind, i + 1),
        name: structOrTrait[3],
        qualifiedName: structOrTrait[3],
        kind,
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: Boolean(structOrTrait[1]),
        language: "rust",
        signature: cleanSignature(line),
      });
      continue;
    }

    const fnMatch = /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*/.exec(line);
    if (fnMatch?.[2]) {
      const endIdx = findBraceBlockEndLine(lines, i);
      const kind: RepoAstSymbolKind = currentImpl ? "method" : "function";
      const qual = currentImpl ? `${currentImpl}::${fnMatch[2]}` : fnMatch[2];
      const symId = makeSymbolId(file, qual, kind, i + 1);
      symbols.push({
        id: symId,
        name: fnMatch[2],
        qualifiedName: qual,
        kind,
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: Boolean(fnMatch[1]),
        language: "rust",
        signature: cleanSignature(line),
      });
      scanCallIdentifiersInLines(lines, i + 1, endIdx, symId, file, rawEdges);
    }
  }

  return { file, language: "rust", symbols, rawEdges };
}

function parsePythonStructured(file: string, sourceText: string): RawExtractedFile {
  const lines = sourceText.split(/\r?\n/);
  const symbols: RepoAstSymbol[] = [];
  const rawEdges: RawExtractedFile["rawEdges"] = [];
  const moduleId = makeFileSymbolId(file);
  let currentClass: { name: string; indent: number } | null = null;

  const findPyBlockEnd = (startIdx: number, baseIndent: number): number => {
    let last = startIdx;
    for (let j = startIdx + 1; j < lines.length; j += 1) {
      const raw = lines[j] ?? "";
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = raw.length - raw.trimStart().length;
      if (indent <= baseIndent) break;
      last = j;
    }
    return last;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (currentClass && indent <= currentClass.indent) {
      currentClass = null;
    }

    const impFrom = /^from\s+([A-Za-z0-9_.]+)\s+import\b/.exec(trimmed);
    if (impFrom?.[1]) {
      rawEdges.push({ fromSymbolId: moduleId, toName: impFrom[1], kind: "imports", file, line: i + 1 });
      continue;
    }
    const impDirect = /^import\s+([A-Za-z0-9_.]+)/.exec(trimmed);
    if (impDirect?.[1]) {
      rawEdges.push({ fromSymbolId: moduleId, toName: impDirect[1], kind: "imports", file, line: i + 1 });
      continue;
    }

    const cls = /^class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?\s*:/.exec(trimmed);
    if (cls?.[1]) {
      const endIdx = findPyBlockEnd(i, indent);
      const symId = makeSymbolId(file, cls[1], "class", i + 1);
      symbols.push({
        id: symId,
        name: cls[1],
        qualifiedName: cls[1],
        kind: "class",
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: !cls[1].startsWith("_"),
        language: "python",
        signature: cleanSignature(trimmed),
      });
      if (cls[2]) {
        for (const base of cls[2].split(",").map((b) => b.trim()).filter(Boolean)) {
          rawEdges.push({ fromSymbolId: symId, toName: base, kind: "extends", file, line: i + 1 });
        }
      }
      currentClass = { name: cls[1], indent };
      continue;
    }

    const fn = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (fn?.[1]) {
      const endIdx = findPyBlockEnd(i, indent);
      const inClass = currentClass !== null && indent > currentClass.indent;
      const kind: RepoAstSymbolKind = inClass ? "method" : "function";
      const qual = inClass && currentClass ? `${currentClass.name}.${fn[1]}` : fn[1];
      const symId = makeSymbolId(file, qual, kind, i + 1);
      symbols.push({
        id: symId,
        name: fn[1],
        qualifiedName: qual,
        kind,
        file,
        line: i + 1,
        endLine: endIdx + 1,
        exported: !fn[1].startsWith("_"),
        language: "python",
        signature: cleanSignature(trimmed),
      });
      scanCallIdentifiersInLines(lines, i + 1, endIdx, symId, file, rawEdges);
    }
  }

  return { file, language: "python", symbols, rawEdges };
}

function resolveImportTargetFile(
  fromFilePosix: string,
  specifier: string,
  indexedFiles: ReadonlySet<string>,
): string | null {
  const cleanSpec = specifier.trim();
  if (!cleanSpec) return null;
  if (cleanSpec.startsWith(".")) {
    const base = toPosix(join(dirname(fromFilePosix), cleanSpec));
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      `${base}.js`,
      `${base}.mjs`,
      `${base}/index.ts`,
      `${base}/index.js`,
      base.replace(/\.js$/, ".ts"),
    ];
    for (const c of candidates) {
      if (indexedFiles.has(c)) return c;
    }
  }
  // C++ / UE5 header include match by basename or relative suffix
  for (const indexed of indexedFiles) {
    if (indexed === cleanSpec || indexed.endsWith(`/${cleanSpec}`) || basename(indexed) === cleanSpec) {
      return indexed;
    }
  }
  return null;
}

/**
 * Indexes a workspace directory into a real RepoGraph AST symbol & call/import graph,
 * strictly enforcing canonical path containment and fail-closed symlink rejection.
 */
export async function indexWorkspaceAst(
  options: IndexWorkspaceAstOptions,
): Promise<RepoAstGraphSnapshot> {
  const maxFiles = Math.max(1, Math.min(2_000, Math.trunc(options.maxFiles ?? DEFAULT_MAX_FILES)));
  const maxFileBytes = Math.max(
    1_024,
    Math.min(4 * 1024 * 1024, Math.trunc(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES)),
  );

  // Validate rootDir itself exists and is not a symlink
  const rootStat = await lstat(options.rootDir);
  if (rootStat.isSymbolicLink()) {
    throw new Error("Refused indexing workspace root: root directory is a symbolic link.");
  }
  if (!rootStat.isDirectory()) {
    throw new Error("Refused indexing workspace root: path is not a directory.");
  }
  const rootReal = await realpath(options.rootDir);

  const rejectedPaths: RepoAstRejectedPath[] = [];
  const discoveredFiles: Array<{ absPath: string; relPosix: string; language: RepoAstLanguage }> = [];

  if (options.targetPaths && options.targetPaths.length > 0) {
    for (const rawTarget of options.targetPaths) {
      const checked = await validateContainedNonSymlinkPath(rootReal, rawTarget);
      if (!checked.ok) {
        rejectedPaths.push({ path: withoutSecrets(rawTarget).slice(0, 260), reason: checked.reason });
        continue;
      }
      const lang = detectLanguage(checked.absPath);
      if (lang) {
        discoveredFiles.push({ absPath: checked.absPath, relPosix: checked.relPosix, language: lang });
      }
    }
  } else {
    const walk = async (dirAbs: string): Promise<void> => {
      if (discoveredFiles.length >= maxFiles) return;
      let entries;
      try {
        entries = await readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (discoveredFiles.length >= maxFiles) break;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = join(dirAbs, entry.name);
        const relPosix = toPosix(relative(rootReal, full));
        if (entry.isSymbolicLink()) {
          rejectedPaths.push({ path: relPosix, reason: "symlink_rejected" });
          continue;
        }
        if (isSensitivePath(full)) {
          rejectedPaths.push({ path: relPosix, reason: "sensitive_path" });
          continue;
        }
        if (entry.isDirectory()) {
          // Verify directory via lstat + realpath containment before descending
          const checked = await validateContainedNonSymlinkPath(rootReal, full);
          if (!checked.ok) {
            rejectedPaths.push({ path: relPosix, reason: checked.reason });
            continue;
          }
          await walk(checked.absPath);
        } else if (entry.isFile()) {
          const lang = detectLanguage(full);
          if (!lang) continue;
          const checked = await validateContainedNonSymlinkPath(rootReal, full);
          if (!checked.ok) {
            rejectedPaths.push({ path: relPosix, reason: checked.reason });
            continue;
          }
          discoveredFiles.push({ absPath: checked.absPath, relPosix: checked.relPosix, language: lang });
        }
      }
    };
    await walk(rootReal);
  }

  const tsLib = await loadTypeScriptCompiler();
  const parserBackend: RepoAstGraphSnapshot["parserBackend"] = tsLib
    ? "typescript-ast"
    : "structured-fallback";

  const extracted: RawExtractedFile[] = [];
  const fileDigests: Record<string, string> = {};
  let totalSourceBytes = 0;

  for (const item of discoveredFiles) {
    let buf: Buffer;
    try {
      const handle = await openNoFollow(item.absPath, fsConstants.O_RDONLY);
      try {
        const fdStat = await handle.stat();
        if (!fdStat.isFile()) {
          rejectedPaths.push({ path: item.relPosix, reason: "unreadable" });
          continue;
        }
        if (fdStat.size > maxFileBytes) {
          rejectedPaths.push({ path: item.relPosix, reason: "too_large" });
          continue;
        }
        buf = await handle.readFile();
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      rejectedPaths.push({ path: item.relPosix, reason: "unreadable" });
      continue;
    }

    totalSourceBytes += buf.byteLength;
    fileDigests[item.relPosix] = createHash("sha256").update(buf).digest("hex").slice(0, 16);
    const sourceText = buf.toString("utf8");

    if (item.language === "typescript" || item.language === "javascript") {
      extracted.push(
        tsLib
          ? parseTsJsWithCompilerAst(tsLib, item.relPosix, sourceText, item.language)
          : parseTsJsStructuredFallback(item.relPosix, sourceText, item.language),
      );
    } else if (item.language === "cpp") {
      extracted.push(parseCppUe5Structured(item.relPosix, sourceText));
    } else if (item.language === "rust") {
      extracted.push(parseRustStructured(item.relPosix, sourceText));
    } else if (item.language === "python") {
      extracted.push(parsePythonStructured(item.relPosix, sourceText));
    }
  }

  const symbols: RepoAstSymbol[] = [];
  const bySimpleName = new Map<string, RepoAstSymbol[]>();
  const byQualifiedName = new Map<string, RepoAstSymbol[]>();
  const indexedFileSet = new Set<string>(Object.keys(fileDigests));

  for (const ex of extracted) {
    for (const sym of ex.symbols) {
      symbols.push(sym);
      const list = bySimpleName.get(sym.name) ?? [];
      list.push(sym);
      bySimpleName.set(sym.name, list);
      const qList = byQualifiedName.get(sym.qualifiedName) ?? [];
      qList.push(sym);
      byQualifiedName.set(sym.qualifiedName, qList);
    }
  }

  const edges: RepoAstEdge[] = [];
  for (const ex of extracted) {
    for (const rawEdge of ex.rawEdges) {
      if (rawEdge.kind === "imports") {
        const resolvedFile = resolveImportTargetFile(ex.file, rawEdge.toName, indexedFileSet);
        edges.push({
          fromSymbolId: rawEdge.fromSymbolId,
          toSymbolId: resolvedFile ? makeFileSymbolId(resolvedFile) : `external::${rawEdge.toName}`,
          toName: resolvedFile ?? rawEdge.toName,
          kind: "imports",
          file: rawEdge.file,
          line: rawEdge.line,
          resolved: resolvedFile !== null,
        });
        continue;
      }

      const candidates =
        byQualifiedName.get(rawEdge.toName) ?? bySimpleName.get(rawEdge.toName) ?? [];
      // Prefer same-file or exported target symbol
      const chosen =
        candidates.find((c) => c.file === rawEdge.file && c.id !== rawEdge.fromSymbolId) ??
        candidates.find((c) => c.exported && c.id !== rawEdge.fromSymbolId) ??
        candidates.find((c) => c.id !== rawEdge.fromSymbolId) ??
        null;

      edges.push({
        fromSymbolId: rawEdge.fromSymbolId,
        toSymbolId: chosen ? chosen.id : `unresolved::${rawEdge.toName}`,
        toName: rawEdge.toName,
        kind: rawEdge.kind,
        file: rawEdge.file,
        line: rawEdge.line,
        resolved: chosen !== null,
      });
    }
  }

  return {
    schemaVersion: 1,
    projectId: options.projectId,
    rootDir: rootReal,
    indexedAt: options.nowIso ?? new Date().toISOString(),
    parserBackend,
    fileCount: indexedFileSet.size,
    totalSourceBytes,
    symbols,
    edges,
    fileDigests,
    rejectedPaths,
  };
}

/**
 * Queries a `RepoAstGraphSnapshot` for symbol definitions, callers, callees, and import edges,
 * returning a token-compact ego-subgraph summary suitable for low-token LLM/agent grounding.
 */
export function queryRepoAstGraph(
  snapshot: RepoAstGraphSnapshot,
  query: RepoSymbolQueryInput = {},
): RepoSymbolQueryResult {
  const limit = Math.max(1, Math.min(200, Math.trunc(query.limit ?? 30)));
  const direction = query.direction ?? "both";
  const depth = Math.max(1, Math.min(3, Math.trunc(query.depth ?? 1)));
  const needle = query.symbolName?.trim().toLowerCase() ?? "";
  const fileFilter = query.file?.trim().toLowerCase() ?? "";

  const symbolById = new Map<string, RepoAstSymbol>(snapshot.symbols.map((s) => [s.id, s]));

  const matchedSymbols = snapshot.symbols
    .filter((s) => {
      if (query.kind && s.kind !== query.kind) return false;
      if (fileFilter && !s.file.toLowerCase().includes(fileFilter)) return false;
      if (!needle) return true;
      return (
        s.name.toLowerCase() === needle ||
        s.qualifiedName.toLowerCase() === needle ||
        s.name.toLowerCase().includes(needle) ||
        s.qualifiedName.toLowerCase().includes(needle)
      );
    })
    .sort((a, b) => {
      const aExact = needle && a.name.toLowerCase() === needle ? 0 : 1;
      const bExact = needle && b.name.toLowerCase() === needle ? 0 : 1;
      return aExact - bExact || a.file.localeCompare(b.file) || a.line - b.line;
    })
    .slice(0, limit);

  const matchedIds = new Set<string>(matchedSymbols.map((s) => s.id));
  const matchedNames = new Set<string>(matchedSymbols.map((s) => s.name.toLowerCase()));
  const matchedFiles = new Set<string>(matchedSymbols.map((s) => s.file));
  if (fileFilter) {
    for (const f of Object.keys(snapshot.fileDigests)) {
      if (f.toLowerCase().includes(fileFilter)) matchedFiles.add(f);
    }
  }

  const callers: Array<{ edge: RepoAstEdge; symbol: RepoAstSymbol | null }> = [];
  const callees: Array<{ edge: RepoAstEdge; symbol: RepoAstSymbol | null }> = [];
  const seenCallerKeys = new Set<string>();
  const seenCalleeKeys = new Set<string>();

  if (direction === "callers" || direction === "both") {
    let frontier = new Set<string>(matchedIds);
    for (let hop = 0; hop < depth && frontier.size > 0; hop += 1) {
      const nextFrontier = new Set<string>();
      for (const edge of snapshot.edges) {
        if (edge.kind === "imports") continue;
        const hitsTarget =
          frontier.has(edge.toSymbolId) ||
          (hop === 0 && !edge.resolved && matchedNames.has(edge.toName.toLowerCase()));
        if (!hitsTarget) continue;
        const key = `${edge.fromSymbolId}->${edge.toSymbolId}@${edge.line}`;
        if (seenCallerKeys.has(key)) continue;
        seenCallerKeys.add(key);
        const callerSym = symbolById.get(edge.fromSymbolId) ?? null;
        callers.push({ edge, symbol: callerSym });
        if (callerSym) nextFrontier.add(callerSym.id);
      }
      frontier = nextFrontier;
    }
  }

  if (direction === "callees" || direction === "both") {
    let frontier = new Set<string>(matchedIds);
    for (let hop = 0; hop < depth && frontier.size > 0; hop += 1) {
      const nextFrontier = new Set<string>();
      for (const edge of snapshot.edges) {
        if (edge.kind === "imports") continue;
        if (!frontier.has(edge.fromSymbolId)) continue;
        const key = `${edge.fromSymbolId}->${edge.toSymbolId}@${edge.line}`;
        if (seenCalleeKeys.has(key)) continue;
        seenCalleeKeys.add(key);
        const calleeSym = symbolById.get(edge.toSymbolId) ?? null;
        callees.push({ edge, symbol: calleeSym });
        if (calleeSym) nextFrontier.add(calleeSym.id);
      }
      frontier = nextFrontier;
    }
  }

  const imports = snapshot.edges.filter(
    (e) => e.kind === "imports" && matchedFiles.has(e.file),
  );
  const importedBy = snapshot.edges.filter(
    (e) => e.kind === "imports" && e.resolved && matchedFiles.has(e.toName),
  );

  const lines: string[] = [];
  for (const sym of matchedSymbols.slice(0, 12)) {
    lines.push(`DEF ${sym.kind} ${sym.qualifiedName} (${sym.file}:${sym.line}-${sym.endLine}) :: ${sym.signature}`);
  }
  for (const c of callers.slice(0, 12)) {
    const fromLabel = c.symbol ? `${c.symbol.qualifiedName} (${c.symbol.file}:${c.edge.line})` : `${c.edge.file}:${c.edge.line}`;
    lines.push(`CALLER ${fromLabel} -${c.edge.kind}-> ${c.edge.toName}`);
  }
  for (const c of callees.slice(0, 12)) {
    const toLabel = c.symbol ? `${c.symbol.qualifiedName} (${c.symbol.file}:${c.symbol.line})` : c.edge.toName;
    lines.push(`CALLEE ${c.edge.file}:${c.edge.line} -${c.edge.kind}-> ${toLabel}`);
  }
  const compactContext = lines.join("\n");
  const estimatedTokens = Math.max(1, Math.ceil(compactContext.length / 4));
  const fullRepoEstimatedTokens = Math.max(1, Math.ceil(snapshot.totalSourceBytes / 4));

  return {
    projectId: snapshot.projectId,
    matchedSymbols,
    callers: callers.slice(0, limit),
    callees: callees.slice(0, limit),
    imports: imports.slice(0, limit),
    importedBy: importedBy.slice(0, limit),
    compactContext,
    estimatedTokens,
    fullRepoEstimatedTokens,
  };
}
