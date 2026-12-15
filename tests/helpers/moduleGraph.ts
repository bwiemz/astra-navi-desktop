import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

/**
 * Production module reachability over `src/`.
 *
 * Walks every static `import`/`export ... from`, every `import type`, every dynamic
 * `import("...")`, every `require("...")`, and every `new URL("./x.ts", import.meta.url)`
 * (Vite worker) edge, starting from the real production entrypoints: the Electron main and CLI
 * bundles and the sandboxed preloads in `electron.vite.config.ts`, the renderer pages' module
 * `<script src>`s, and every `scripts/*` file that `package.json` runs (plus whatever those
 * scripts reach in turn). Tests are never entrypoints, so a module only a test imports is dead.
 */

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

export interface ModuleEdge {
  from: string;
  to: string;
  typeOnly: boolean;
  /** `import("...")`, `require("...")`, or a Vite worker URL: loaded lazily, not at module init. */
  lazy: boolean;
}

export interface ReachabilityReport {
  entrypoints: string[];
  /** Every `src/**` TypeScript module (repo-relative, forward slashes). */
  srcModules: string[];
  /** Reachable through any edge (value or type). */
  reachable: Set<string>;
  /** Reachable through value (runtime) edges only. */
  valueReachable: Set<string>;
  /** `src/` modules not reachable at all. */
  unreachable: string[];
  /** `src/` modules reachable only through `import type` edges. */
  typeOnlyReachable: string[];
}

const TS_EXT = [".ts", ".tsx", ".mts", ".cts"];

function rel(abs: string): string {
  return relative(REPO_ROOT, abs).split("\\").join("/");
}

export function listTsFiles(dirRel: string): string[] {
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const full = join(abs, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (TS_EXT.some((e) => entry.name.endsWith(e)) && !entry.name.endsWith(".d.ts")) {
        out.push(rel(full));
      }
    }
  };
  const root = join(REPO_ROOT, dirRel);
  if (existsSync(root)) walk(root);
  return out.sort();
}

function resolveSpecifier(fromAbs: string, specifier: string): string | null {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) return null;
  const clean = specifier.replace(/[?#].*$/, "");
  const base = resolve(dirname(fromAbs), clean);
  const candidates = [base];
  if (/\.(m|c)?js$/.test(base)) {
    const stem = base.replace(/\.(m|c)?js$/, "");
    candidates.push(...TS_EXT.map((e) => stem + e));
  }
  candidates.push(...TS_EXT.map((e) => base + e), ...TS_EXT.map((e) => join(base, "index" + e)));
  candidates.push(base + ".mjs", base + ".js");
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

const SCANNABLE = /\.(m|c)?(t|j)sx?$/;

export function extractEdges(
  fileAbs: string,
): { specifier: string; typeOnly: boolean; lazy: boolean }[] {
  const text = readFileSync(fileAbs, "utf8");
  const sf = ts.createSourceFile(fileAbs, text, ts.ScriptTarget.Latest, true);
  const edges: { specifier: string; typeOnly: boolean; lazy: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const ic = node.importClause;
      let typeOnly = false;
      if (ic?.isTypeOnly) typeOnly = true;
      else if (
        ic &&
        !ic.name &&
        ic.namedBindings &&
        ts.isNamedImports(ic.namedBindings) &&
        ic.namedBindings.elements.length > 0 &&
        ic.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        typeOnly = true;
      }
      edges.push({ specifier: node.moduleSpecifier.text, typeOnly, lazy: false });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const allTypeElements =
        !!node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly);
      edges.push({
        specifier: node.moduleSpecifier.text,
        typeOnly: node.isTypeOnly || allTypeElements,
        lazy: false,
      });
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal)) {
        edges.push({ specifier: arg.literal.text, typeOnly: true, lazy: false });
      }
    } else if (ts.isCallExpression(node)) {
      const first = node.arguments[0];
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDynImport || isRequire) && first && ts.isStringLiteralLike(first)) {
        edges.push({ specifier: first.text, typeOnly: false, lazy: true });
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments?.length === 2
    ) {
      const [a, b] = node.arguments;
      if (
        a &&
        b &&
        ts.isStringLiteralLike(a) &&
        a.text.startsWith(".") &&
        ts.isPropertyAccessExpression(b) &&
        b.getText(sf) === "import.meta.url"
      ) {
        edges.push({ specifier: a.text, typeOnly: false, lazy: true });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return edges;
}

/** The production entrypoints, repo-relative. */
export function productionEntrypoints(): string[] {
  const entries = new Set<string>();
  // electron-vite: main + cli bundles, preloads, renderer html inputs.
  const viteCfg = readFileSync(join(REPO_ROOT, "electron.vite.config.ts"), "utf8");
  entries.add("electron.vite.config.ts");
  const htmlPages: string[] = [];
  for (const m of viteCfg.matchAll(/resolve\(import\.meta\.dirname,\s*"([^"]+)"\)/g)) {
    const p = m[1] ?? "";
    if (p.endsWith(".html")) htmlPages.push(p);
    else if (SCANNABLE.test(p)) entries.add(p);
  }
  for (const page of htmlPages) {
    const html = readFileSync(join(REPO_ROOT, page), "utf8");
    for (const m of html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)) {
      const src = m[1] ?? "";
      const abs = resolveSpecifier(join(REPO_ROOT, page), src.startsWith(".") ? src : "./" + src);
      if (abs) entries.add(rel(abs));
    }
  }
  // The CLI bin.
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    bin?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  for (const b of Object.values(pkg.bin ?? {})) entries.add(rel(resolve(REPO_ROOT, b)));
  // Every scripts/* file package.json runs.
  for (const cmd of Object.values(pkg.scripts ?? {})) {
    for (const m of cmd.matchAll(/scripts\/[\w.-]+\.(?:ts|mjs|js)/g)) entries.add(m[0]);
  }
  // Child processes she spawns by path and runs from source, never bundled: each names its entry in
  // one exported constant that its host spawns, so this follows that constant and cannot rot.
  const hostSource = readFileSync(
    join(REPO_ROOT, "src/core/selfRepair/codeFix/brainHost.ts"),
    "utf8",
  );
  const childEntry = /export const BRAIN_CHILD_ENTRY\s*=\s*"([^"]+)"/.exec(hostSource)?.[1];
  if (childEntry) entries.add(childEntry);
  return [...entries].filter((e) => existsSync(join(REPO_ROOT, e))).sort();
}

/** Every resolved edge out of `file` (repo-relative) to another scannable file. */
export function moduleEdges(file: string): ModuleEdge[] {
  const abs = join(REPO_ROOT, file);
  const out: ModuleEdge[] = [];
  if (!SCANNABLE.test(file)) return out;
  for (const e of extractEdges(abs)) {
    const target = resolveSpecifier(abs, e.specifier);
    if (target && SCANNABLE.test(target)) {
      out.push({ from: file, to: rel(target), typeOnly: e.typeOnly, lazy: e.lazy });
    }
  }
  return out;
}

/**
 * Strongly connected components (size > 1, or self-loops) of the eager value-import graph over
 * `files` (type-only and lazy `import()` edges excluded, as they create no init-order cycle).
 */
export function valueImportCycles(files: readonly string[]): string[][] {
  const nodes = new Set(files);
  const adj = new Map<string, string[]>();
  for (const f of files) {
    adj.set(
      f,
      moduleEdges(f)
        .filter((e) => !e.typeOnly && !e.lazy && nodes.has(e.to))
        .map((e) => e.to),
    );
  }
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  const strong = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? 0, idx.get(w) ?? 0));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string | undefined;
      do {
        w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || (adj.get(v) ?? []).includes(v)) sccs.push(comp.sort());
    }
  };
  for (const f of files) if (!idx.has(f)) strong(f);
  return sccs;
}

export function computeReachability(extraEntrypoints: string[] = []): ReachabilityReport {
  const entrypoints = [...new Set([...productionEntrypoints(), ...extraEntrypoints])].sort();
  const adjacency = new Map<string, ModuleEdge[]>();
  const edgesOf = (file: string): ModuleEdge[] => {
    let cached = adjacency.get(file);
    if (cached) return cached;
    cached = moduleEdges(file);
    adjacency.set(file, cached);
    return cached;
  };
  const walk = (valueOnly: boolean): Set<string> => {
    const seen = new Set<string>(entrypoints);
    const stack = [...entrypoints];
    for (let f = stack.pop(); f !== undefined; f = stack.pop()) {
      for (const e of edgesOf(f)) {
        if (valueOnly && e.typeOnly) continue;
        if (!seen.has(e.to)) {
          seen.add(e.to);
          stack.push(e.to);
        }
      }
    }
    return seen;
  };
  const reachable = walk(false);
  const valueReachable = walk(true);
  const srcModules = listTsFiles("src");
  return {
    entrypoints,
    srcModules,
    reachable,
    valueReachable,
    unreachable: srcModules.filter((m) => !reachable.has(m)),
    typeOnlyReachable: srcModules.filter((m) => reachable.has(m) && !valueReachable.has(m)),
  };
}

/** True when a module has no runtime statements (only types/interfaces/type re-exports). */
export function isTypeOnlyModule(fileRel: string): boolean {
  const abs = join(REPO_ROOT, fileRel);
  const sf = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
  return sf.statements.every(
    (st) =>
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      (ts.isImportDeclaration(st) && st.importClause?.isTypeOnly === true) ||
      (ts.isExportDeclaration(st) && st.isTypeOnly) ||
      (ts.isImportDeclaration(st) &&
        !!st.importClause &&
        !st.importClause.name &&
        !!st.importClause.namedBindings &&
        ts.isNamedImports(st.importClause.namedBindings) &&
        st.importClause.namedBindings.elements.every((e) => e.isTypeOnly)) ||
      (ts.isModuleDeclaration(st) &&
        (st.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)),
  );
}
