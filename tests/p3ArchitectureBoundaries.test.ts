import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { testLimit } from "./helpers/testLimit.ts";

const ROOT = resolve(import.meta.dirname, "..");

const RUNTIME_PATH = join(ROOT, "src", "daemon", "runtime.ts");
const DAEMON_BOOTSTRAP_DIR = join(ROOT, "src", "daemon", "bootstrap");
const DAEMON_HANDLERS_DIR = join(ROOT, "src", "daemon", "handlers");
const SETTINGS_IPC_PATH = join(ROOT, "src", "main", "settingsIpc.ts");
const SETTINGS_HANDLERS_DIR = join(ROOT, "src", "main", "settingsHandlers");
const MAIN_INDEX_PATH = join(ROOT, "src", "main", "index.ts");
const MAIN_BOOTSTRAP_DIR = join(ROOT, "src", "main", "bootstrap");
const VOICE_CONTROL_PATH = join(ROOT, "src", "main", "voiceControl.ts");
const MAIN_VOICE_DIR = join(ROOT, "src", "main", "voice");
const RENDERER_MAIN_PATH = join(ROOT, "src", "renderer", "src", "main.ts");
const RENDERER_MAIN_DIR = join(ROOT, "src", "renderer", "src", "main");
const SETTINGS_HTML_PATH = join(ROOT, "src", "renderer", "settings.html");
const RISK_RULES_BARREL_PATH = join(ROOT, "src", "core", "riskRules.ts");
const RISK_RULES_MODULES_DIR = join(ROOT, "src", "core", "riskRules");
const BRAIN_PATH = join(ROOT, "src", "core", "brain.ts");
const CORE_BRAIN_DIR = join(ROOT, "src", "core", "brain");

/**
 * Size ceilings preventing monolith re-bloat.
 * v6.0 Track 1A restored headroom across runtime/settingsIpc/handlers and added caps for the
 * 4 previously uncapped monoliths (voiceControl.ts, main/index.ts, renderer/src/main.ts, settings.html).
 */
const RUNTIME_MAX_LOC = 1_999;
const SETTINGS_IPC_MAX_LOC = 2_000;
const HANDLER_MODULE_MAX_LOC = 1_750;
const DECOMPOSED_DAEMON_HANDLER_MAX_LOC = 1_250;
const VOICE_CONTROL_MAX_LOC = 1_999;
const MAIN_INDEX_MAX_LOC = 1_999;
const RENDERER_MAIN_MAX_LOC = 2_500;
const SETTINGS_HTML_MAX_LOC = 1_200;
const RISK_RULES_BARREL_MAX_LOC = 250;
const RISK_RULES_MODULE_MAX_LOC = 1_750;
/** Ratcheted down from 9_000 -> 1_999 in Pre-v8 Audit Wave 2 Track 3 (`CLM-192`). */
const BRAIN_MAX_LOC = 1_999;
const BRAIN_RUN_TURN_MAX_LOC = 250;
const BRAIN_RUN_TURN_MAX_NESTING = 6;
const DECOMPOSED_MONOLITH_MAX_LOC = 1_999;
// Global monolith ratchet (CLM-192): src/** ts/tsx files > 2,000 LOC reduced from 77 -> 69 -> 57 -> 45 -> 33 -> 21 -> 9 -> 0 (split Wave 6).
const MAX_SRC_FILES_OVER_2000_LOC = 0;

const DECOMPOSED_CORE_AND_STAGE_MONOLITHS = [
  { facade: "src/core/brain.ts", dir: "src/core/brain", isRenderer: false },
  { facade: "src/core/runtimeTruth.ts", dir: "src/core/runtimeTruth", isRenderer: false },
  { facade: "src/core/llamaServerBackend.ts", dir: "src/core/llamaServerBackend", isRenderer: false },
  { facade: "src/core/station.ts", dir: "src/core/station", isRenderer: false },
  { facade: "src/core/workflowRunner.ts", dir: "src/core/workflowRunner", isRenderer: false },
  { facade: "src/core/memory.ts", dir: "src/core/memory", isRenderer: false },
  { facade: "src/core/engine.ts", dir: "src/core/engine", isRenderer: false },
  { facade: "src/renderer/src/stage.ts", dir: "src/renderer/src/stage", isRenderer: true },
] as const;

const CONTROL_FLOW_SYNTAX_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.TryStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.ConditionalExpression,
]);

function collectTsAndTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsAndTsxFiles(full));
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

function measureMethodAstComplexity(
  filePath: string,
  className: string,
  methodName: string,
): { found: boolean; lines: number; maxControlFlowDepth: number } {
  const sourceText = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  let found = false;
  let lines = 0;
  let maxControlFlowDepth = 0;

  function walkControlFlow(node: ts.Node, depth: number): void {
    const nextDepth = CONTROL_FLOW_SYNTAX_KINDS.has(node.kind) ? depth + 1 : depth;
    if (nextDepth > maxControlFlowDepth) maxControlFlowDepth = nextDepth;
    ts.forEachChild(node, (child) => walkControlFlow(child, nextDepth));
  }

  function visit(node: ts.Node): void {
    if (ts.isClassDeclaration(node) && node.name?.text === className) {
      for (const member of node.members) {
        if (
          ts.isMethodDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          member.name.text === methodName
        ) {
          found = true;
          const startLine = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
          const endLine = sf.getLineAndCharacterOfPosition(member.getEnd()).line + 1;
          lines = endLine - startLine + 1;
          if (member.body) walkControlFlow(member.body, 0);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { found, lines, maxControlFlowDepth };
}

const DECOMPOSED_DAEMON_HANDLERS = [
  "src/daemon/handlers/cloudCascadeHandlers.ts",
  "src/daemon/handlers/cloudCascadeRpc.ts",
  "src/daemon/handlers/agencyMissionHandlers.ts",
  "src/daemon/handlers/agencyMissionRpc.ts",
  "src/daemon/handlers/syncConnectorsHandlers.ts",
  "src/daemon/handlers/syncConnectorsRpc.ts",
  "src/daemon/handlers/memoryDreamingMigration.ts",
] as const;

/** Value-import SCC ceiling across src/core, src/daemon, src/main (P3 baseline: 4 SCCs / 39 files -> P4-3b: 0 SCCs / 0 files). */
const MAX_VALUE_IMPORT_SCCS = 0;
const MAX_VALUE_IMPORT_SCC_FILES = 0;

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function countLines(filePath: string): number {
  const content = readFileSync(filePath, "utf8");
  return content.split("\n").length;
}

interface ModuleEdge {
  specifier: string;
  resolvedTarget: string | null;
  typeOnly: boolean;
}

function extractRelativeImportEdges(filePath: string, knownFiles: Set<string>): ModuleEdge[] {
  const sourceText = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const edges: ModuleEdge[] = [];

  for (const st of sf.statements) {
    let specifier: string | null = null;
    let typeOnly = false;

    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      specifier = st.moduleSpecifier.text;
      const ic = st.importClause;
      if (ic) {
        if (ic.isTypeOnly) {
          typeOnly = true;
        } else if (!ic.name && ic.namedBindings && ts.isNamedImports(ic.namedBindings)) {
          if (ic.namedBindings.elements.length > 0 && ic.namedBindings.elements.every((el) => el.isTypeOnly)) {
            typeOnly = true;
          }
        }
      }
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      specifier = st.moduleSpecifier.text;
      if (st.isTypeOnly) {
        typeOnly = true;
      } else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        if (st.exportClause.elements.length > 0 && st.exportClause.elements.every((el) => el.isTypeOnly)) {
          typeOnly = true;
        }
      }
    }

    if (!specifier || !specifier.startsWith(".")) continue;

    let resolvedTarget: string | null = resolve(dirname(filePath), specifier);
    if (!knownFiles.has(resolvedTarget) && knownFiles.has(`${resolvedTarget}.ts`)) {
      resolvedTarget = `${resolvedTarget}.ts`;
    }
    if (!knownFiles.has(resolvedTarget)) {
      resolvedTarget = null;
    }

    edges.push({ specifier, resolvedTarget, typeOnly });
  }

  return edges;
}

function findStronglyConnectedComponents(
  nodes: readonly string[],
  adjacency: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let nextIndex = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const sccs: string[][] = [];

  function strongconnect(v: string): void {
    index.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!index.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? Number.MAX_SAFE_INTEGER, lowlink.get(w) ?? Number.MAX_SAFE_INTEGER));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? Number.MAX_SAFE_INTEGER, index.get(w) ?? Number.MAX_SAFE_INTEGER));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const component: string[] = [];
      for (;;) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1) {
        sccs.push(component.sort());
      }
    }
  }

  for (const node of nodes) {
    if (!index.has(node)) strongconnect(node);
  }
  return sccs;
}

interface DiscoveredIpcHandler {
  fileRel: string;
  method: "handle" | "on";
  channelExpr: string;
  callbackText: string;
  callsAssertSettingsWindow: boolean;
  callsFromSettingsWindow: boolean;
  callsAssertDataUnlocked: boolean;
  callsSyncLockedError: boolean;
  checksEncryptionLockState: boolean;
}

function collectSettingsIpcHandlers(filePaths: readonly string[]): DiscoveredIpcHandler[] {
  const results: DiscoveredIpcHandler[] = [];

  for (const filePath of filePaths) {
    const sourceText = readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
    const fileRel = relative(ROOT, filePath).split("\\").join("/");

    function inspectHandlerCallback(cb: ts.Node): {
      callsAssertSettingsWindow: boolean;
      callsFromSettingsWindow: boolean;
      callsAssertDataUnlocked: boolean;
      callsSyncLockedError: boolean;
      checksEncryptionLockState: boolean;
    } {
      let callsAssertSettingsWindow = false;
      let callsFromSettingsWindow = false;
      let callsAssertDataUnlocked = false;
      let callsSyncLockedError = false;
      let checksEncryptionLockState = false;

      function visit(node: ts.Node): void {
        if (ts.isCallExpression(node)) {
          const expr = node.expression;
          const calleeName = ts.isIdentifier(expr)
            ? expr.text
            : ts.isPropertyAccessExpression(expr)
              ? expr.name.text
              : "";
          if (calleeName === "assertSettingsWindow") callsAssertSettingsWindow = true;
          if (calleeName === "fromSettingsWindow") callsFromSettingsWindow = true;
          if (calleeName === "assertDataUnlocked") callsAssertDataUnlocked = true;
          if (calleeName === "syncLockedError") callsSyncLockedError = true;
          if (calleeName === "encryptionLockState" || calleeName === "isDataLocked") {
            checksEncryptionLockState = true;
          }
        }
        ts.forEachChild(node, visit);
      }

      visit(cb);
      return {
        callsAssertSettingsWindow,
        callsFromSettingsWindow,
        callsAssertDataUnlocked,
        callsSyncLockedError,
        checksEncryptionLockState,
      };
    }

    function walk(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const obj = node.expression.expression.getText(sf);
        const method = node.expression.name.text;
        if (obj === "ipcMain" && (method === "handle" || method === "on") && node.arguments.length >= 2) {
          const channelArg = node.arguments[0];
          const callbackArg = node.arguments[1];
          if (!channelArg || !callbackArg) return;
          const channelExpr = ts.isStringLiteral(channelArg)
            ? channelArg.text
            : channelArg.getText(sf);
          const flags = inspectHandlerCallback(callbackArg);
          results.push({
            fileRel,
            method,
            channelExpr,
            callbackText: callbackArg.getText(sf),
            ...flags,
          });
        }
      }
      ts.forEachChild(node, walk);
    }

    walk(sf);
  }

  return results;
}

describe("Phase 3 Architecture Boundaries & Static Security Invariants", () => {
  const daemonBootstrapFiles = collectTsFiles(DAEMON_BOOTSTRAP_DIR);
  const daemonHandlerFiles = collectTsFiles(DAEMON_HANDLERS_DIR);
  const settingsHandlerFiles = collectTsFiles(SETTINGS_HANDLERS_DIR);
  const mainBootstrapFiles = collectTsFiles(MAIN_BOOTSTRAP_DIR);
  const mainVoiceFiles = collectTsFiles(MAIN_VOICE_DIR);
  const rendererMainFiles = collectTsFiles(RENDERER_MAIN_DIR);
  const riskRuleModuleFiles = collectTsFiles(RISK_RULES_MODULES_DIR);
  const coreBrainFiles = collectTsFiles(CORE_BRAIN_DIR);
  const allBackendFiles = [
    ...collectTsFiles(join(ROOT, "src", "core")),
    ...collectTsFiles(join(ROOT, "src", "daemon")),
    ...collectTsFiles(join(ROOT, "src", "main")),
  ];
  const backendFileSet = new Set(allBackendFiles);
  const rendererFileSet = new Set(collectTsFiles(join(ROOT, "src", "renderer", "src")));

  it("keeps daemon handler modules isolated with zero value back-imports into runtime.ts", () => {
    expect(daemonHandlerFiles.length).toBeGreaterThanOrEqual(5);

    const violations: string[] = [];
    for (const filePath of daemonHandlerFiles) {
      const rel = relative(ROOT, filePath).split("\\").join("/");
      for (const edge of extractRelativeImportEdges(filePath, backendFileSet)) {
        if (edge.resolvedTarget === RUNTIME_PATH && !edge.typeOnly) {
          violations.push(`${rel} has non-type import of runtime.ts (${edge.specifier})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps daemon/main bootstrap, voice, and renderer main submodules isolated with zero value back-imports", () => {
    expect(daemonBootstrapFiles.length).toBeGreaterThanOrEqual(3);
    expect(mainBootstrapFiles.length).toBeGreaterThanOrEqual(3);
    expect(mainVoiceFiles.length).toBeGreaterThanOrEqual(3);
    expect(rendererMainFiles.length).toBeGreaterThanOrEqual(3);

    const violations: string[] = [];
    for (const filePath of daemonBootstrapFiles) {
      const rel = relative(ROOT, filePath).split("\\").join("/");
      for (const edge of extractRelativeImportEdges(filePath, backendFileSet)) {
        if (edge.resolvedTarget === RUNTIME_PATH && !edge.typeOnly) {
          violations.push(`${rel} has non-type import of runtime.ts (${edge.specifier})`);
        }
      }
    }
    for (const filePath of mainBootstrapFiles) {
      const rel = relative(ROOT, filePath).split("\\").join("/");
      for (const edge of extractRelativeImportEdges(filePath, backendFileSet)) {
        if (edge.resolvedTarget === MAIN_INDEX_PATH && !edge.typeOnly) {
          violations.push(`${rel} has non-type import of main/index.ts (${edge.specifier})`);
        }
      }
    }
    for (const filePath of mainVoiceFiles) {
      const rel = relative(ROOT, filePath).split("\\").join("/");
      for (const edge of extractRelativeImportEdges(filePath, backendFileSet)) {
        if (edge.resolvedTarget === VOICE_CONTROL_PATH && !edge.typeOnly) {
          violations.push(`${rel} has non-type import of voiceControl.ts (${edge.specifier})`);
        }
      }
    }
    for (const filePath of rendererMainFiles) {
      const rel = relative(ROOT, filePath).split("\\").join("/");
      for (const edge of extractRelativeImportEdges(filePath, rendererFileSet)) {
        if (edge.resolvedTarget === RENDERER_MAIN_PATH && !edge.typeOnly) {
          violations.push(`${rel} has non-type import of renderer/src/main.ts (${edge.specifier})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps settings IPC handler modules isolated with zero value back-imports into settingsIpc.ts", () => {
    expect(settingsHandlerFiles.length).toBeGreaterThanOrEqual(5);

    const violations: string[] = [];
    for (const filePath of settingsHandlerFiles) {
      const rel = relative(ROOT, filePath).split("\\").join("/");
      for (const edge of extractRelativeImportEdges(filePath, backendFileSet)) {
        if (edge.resolvedTarget === SETTINGS_IPC_PATH && !edge.typeOnly) {
          violations.push(`${rel} has non-type import of settingsIpc.ts (${edge.specifier})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps core/brain submodules isolated with zero value back-imports into brain.ts", () => {
    expect(coreBrainFiles.length).toBeGreaterThanOrEqual(4);

    const violations: string[] = [];
    for (const filePath of coreBrainFiles) {
      const rel = relative(ROOT, filePath).split("\\").join("/");
      for (const edge of extractRelativeImportEdges(filePath, backendFileSet)) {
        if (edge.resolvedTarget === BRAIN_PATH && !edge.typeOnly) {
          violations.push(`${rel} has non-type import of brain.ts (${edge.specifier})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps value-import circular dependencies bounded and strictly absent from daemon/main", () => {
    const adjacency = new Map<string, string[]>();
    const relNodes = allBackendFiles.map((f) => relative(ROOT, f).split("\\").join("/"));

    for (const filePath of allBackendFiles) {
      const fromRel = relative(ROOT, filePath).split("\\").join("/");
      const targets = new Set<string>();
      for (const edge of extractRelativeImportEdges(filePath, backendFileSet)) {
        if (!edge.typeOnly && edge.resolvedTarget) {
          targets.add(relative(ROOT, edge.resolvedTarget).split("\\").join("/"));
        }
      }
      adjacency.set(fromRel, [...targets]);
    }

    const sccs = findStronglyConnectedComponents(relNodes, adjacency);
    const totalSccFiles = sccs.reduce((sum, scc) => sum + scc.length, 0);
    const daemonOrMainCycles = sccs.filter((scc) =>
      scc.some((file) => file.startsWith("src/daemon/") || file.startsWith("src/main/")),
    );

    expect(daemonOrMainCycles).toEqual([]);
    expect(sccs.length).toBeLessThanOrEqual(MAX_VALUE_IMPORT_SCCS);
    expect(totalSccFiles).toBeLessThanOrEqual(MAX_VALUE_IMPORT_SCC_FILES);
  }, testLimit(20_000));

  it("enforces LOC size ceilings on runtime.ts, settingsIpc.ts, riskRules.ts barrel, and extracted modules", () => {
    expect(countLines(RUNTIME_PATH)).toBeLessThanOrEqual(RUNTIME_MAX_LOC);
    expect(countLines(SETTINGS_IPC_PATH)).toBeLessThanOrEqual(SETTINGS_IPC_MAX_LOC);
    expect(countLines(VOICE_CONTROL_PATH)).toBeLessThanOrEqual(VOICE_CONTROL_MAX_LOC);
    expect(countLines(MAIN_INDEX_PATH)).toBeLessThanOrEqual(MAIN_INDEX_MAX_LOC);
    expect(countLines(RENDERER_MAIN_PATH)).toBeLessThanOrEqual(RENDERER_MAIN_MAX_LOC);
    expect(countLines(SETTINGS_HTML_PATH)).toBeLessThanOrEqual(SETTINGS_HTML_MAX_LOC);
    expect(countLines(RISK_RULES_BARREL_PATH)).toBeLessThanOrEqual(RISK_RULES_BARREL_MAX_LOC);
    expect(countLines(BRAIN_PATH)).toBeLessThanOrEqual(BRAIN_MAX_LOC);

    for (const rel of DECOMPOSED_DAEMON_HANDLERS) {
      const loc = countLines(join(ROOT, rel));
      expect(loc, `${rel} should be non-empty`).toBeGreaterThan(20);
      expect(loc, `${rel} exceeded v6.0 decomposed daemon handler LOC ceiling`).toBeLessThanOrEqual(
        DECOMPOSED_DAEMON_HANDLER_MAX_LOC,
      );
    }

    for (const filePath of [
      ...daemonBootstrapFiles,
      ...mainBootstrapFiles,
      ...mainVoiceFiles,
      ...rendererMainFiles,
      ...coreBrainFiles,
    ]) {
      const loc = countLines(filePath);
      expect(loc, `${relative(ROOT, filePath)} should be non-empty`).toBeGreaterThan(20);
      expect(loc, `${relative(ROOT, filePath)} exceeded extracted submodule LOC ceiling`).toBeLessThanOrEqual(
        DECOMPOSED_DAEMON_HANDLER_MAX_LOC,
      );
    }

    for (const filePath of [...daemonHandlerFiles, ...settingsHandlerFiles]) {
      const loc = countLines(filePath);
      expect(loc, `${relative(ROOT, filePath)} should be non-empty`).toBeGreaterThan(20);
      expect(loc, `${relative(ROOT, filePath)} exceeded module LOC ceiling`).toBeLessThanOrEqual(
        HANDLER_MODULE_MAX_LOC,
      );
    }

    expect(riskRuleModuleFiles.length).toBeGreaterThanOrEqual(5);
    for (const filePath of riskRuleModuleFiles) {
      const loc = countLines(filePath);
      expect(loc, `${relative(ROOT, filePath)} should be non-empty`).toBeGreaterThan(20);
      expect(loc, `${relative(ROOT, filePath)} exceeded riskRules module LOC ceiling`).toBeLessThanOrEqual(
        RISK_RULES_MODULE_MAX_LOC,
      );
    }
  });

  it("enforces Brain.runTurn AST line/nesting ceilings, decomposed monolith caps, zero back-imports, and the global >2,000-LOC ratchet (CLM-192)", () => {
    // 1. Brain.runTurn AST complexity ratchet (before: 2,532 lines, nesting depth 9 -> <= 250 lines, depth <= 6).
    const runTurnAst = measureMethodAstComplexity(BRAIN_PATH, "Brain", "runTurn");
    expect(runTurnAst.found, "Brain.runTurn method must exist in src/core/brain.ts").toBe(true);
    expect(
      runTurnAst.lines,
      `Brain.runTurn has ${runTurnAst.lines} lines (ceiling ${BRAIN_RUN_TURN_MAX_LOC})`,
    ).toBeLessThanOrEqual(BRAIN_RUN_TURN_MAX_LOC);
    expect(
      runTurnAst.maxControlFlowDepth,
      `Brain.runTurn max AST control-flow nesting depth is ${runTurnAst.maxControlFlowDepth} (ceiling ${BRAIN_RUN_TURN_MAX_NESTING})`,
    ).toBeLessThanOrEqual(BRAIN_RUN_TURN_MAX_NESTING);

    // 2. Per-file < 2,000 LOC caps on every decomposed monolith facade + <= 1,250 LOC & zero value back-imports on submodules.
    const backImportViolations: string[] = [];
    for (const entry of DECOMPOSED_CORE_AND_STAGE_MONOLITHS) {
      const facadeAbs = join(ROOT, entry.facade);
      const dirAbs = join(ROOT, entry.dir);
      const facadeLoc = countLines(facadeAbs);
      expect(
        facadeLoc,
        `${entry.facade} (${facadeLoc} LOC) must stay strictly below 2,000 LOC`,
      ).toBeLessThanOrEqual(DECOMPOSED_MONOLITH_MAX_LOC);

      const subFiles = collectTsFiles(dirAbs);
      expect(subFiles.length, `${entry.dir} must hold extracted submodules`).toBeGreaterThanOrEqual(4);
      const knownSet = entry.isRenderer ? rendererFileSet : backendFileSet;
      for (const subPath of subFiles) {
        const rel = relative(ROOT, subPath).split("\\").join("/");
        const subLoc = countLines(subPath);
        expect(subLoc, `${rel} should be non-empty`).toBeGreaterThan(20);
        expect(
          subLoc,
          `${rel} (${subLoc} LOC) exceeded decomposed submodule ceiling (${DECOMPOSED_DAEMON_HANDLER_MAX_LOC})`,
        ).toBeLessThanOrEqual(DECOMPOSED_DAEMON_HANDLER_MAX_LOC);
        for (const edge of extractRelativeImportEdges(subPath, knownSet)) {
          if (edge.resolvedTarget === facadeAbs && !edge.typeOnly) {
            backImportViolations.push(`${rel} has value back-import into ${entry.facade} (${edge.specifier})`);
          }
        }
      }
    }
    expect(backImportViolations).toEqual([]);

    // 3. Global > 2,000-LOC monolith count ratchet across ALL of src/**/*.{ts,tsx}.
    const allSrcFiles = collectTsAndTsxFiles(join(ROOT, "src"));
    const over2000 = allSrcFiles
      .map((filePath) => ({
        rel: relative(ROOT, filePath).split("\\").join("/"),
        loc: countLines(filePath),
      }))
      .filter((entry) => entry.loc > 2_000)
      .sort((a, b) => b.loc - a.loc);
    expect(
      over2000.length,
      `Global >2,000-LOC file count regressed to ${over2000.length} (ceiling ${MAX_SRC_FILES_OVER_2000_LOC}); largest: ${over2000
        .slice(0, 5)
        .map((e) => `${e.rel} (${e.loc})`)
        .join(", ")}`,
    ).toBeLessThanOrEqual(MAX_SRC_FILES_OVER_2000_LOC);

    // 4. Zero value-import SCCs across ALL of src/**/*.{ts,tsx} (core, daemon, main, renderer, preload, cli, shared).
    const allSrcSet = new Set(allSrcFiles);
    const allAdjacency = new Map<string, string[]>();
    const allNodes = allSrcFiles.map((f) => relative(ROOT, f).split("\\").join("/"));
    for (const filePath of allSrcFiles) {
      const fromRel = relative(ROOT, filePath).split("\\").join("/");
      const targets = new Set<string>();
      for (const edge of extractRelativeImportEdges(filePath, allSrcSet)) {
        if (!edge.typeOnly && edge.resolvedTarget) {
          targets.add(relative(ROOT, edge.resolvedTarget).split("\\").join("/"));
        }
      }
      allAdjacency.set(fromRel, [...targets]);
    }
    expect(findStronglyConnectedComponents(allNodes, allAdjacency)).toEqual([]);
  }, testLimit(20_000));

  it("enforces assertSettingsWindow/fromSettingsWindow and data-lock guards across all settings IPC handlers", () => {
    const settingsIpcFiles = [SETTINGS_IPC_PATH, ...settingsHandlerFiles];
    const handlers = collectSettingsIpcHandlers(settingsIpcFiles);

    // Ensure full handler inventory is present and unique.
    expect(handlers.length).toBeGreaterThanOrEqual(110);
    const byChannel = new Map<string, DiscoveredIpcHandler>();
    const duplicates: string[] = [];
    for (const h of handlers) {
      const prev = byChannel.get(h.channelExpr);
      if (prev) {
        duplicates.push(`${h.channelExpr} (${prev.fileRel} & ${h.fileRel})`);
      }
      byChannel.set(h.channelExpr, h);
    }
    expect(duplicates).toEqual([]);

    // Every ipcMain.handle callback must enforce assertSettingsWindow; every ipcMain.on must enforce fromSettingsWindow/assertSettingsWindow.
    const missingWindowGuard = handlers
      .filter((h) =>
        h.method === "handle"
          ? !h.callsAssertSettingsWindow
          : !(h.callsFromSettingsWindow || h.callsAssertSettingsWindow),
      )
      .map((h) => `${h.fileRel}: ipcMain.${h.method}(${h.channelExpr})`);
    expect(missingWindowGuard).toEqual([]);

    // Explicit catalog of data-lock-gated channels requiring assertDataUnlocked(...)
    const assertDataUnlockedChannels = [
      "settings:daily-rituals-configure",
      "settings:scrapbook-delete",
      "settings:scrapbook-clear",
      "settings:story-edit",
      "settings:story-callbacks",
      "settings:story-delete",
      "settings:episodic-forget-today",
      "settings:episodic-forget-last-hour",
      "settings:install-anpack",
      "settings:cloud-profile-card-set",
      "settings:cloud-profile-card-clear",
      "settings:doctor-fix",
      "settings:cascade-configure",
      "settings:managed-llama-configure",
      "settings:browser-agency-save",
      "settings:context-pulse-set-enabled",
      "settings:guided-coach-stop",
      "settings:acoustic-classifier-set-enabled",
      "settings:mission-approve-recovery",
      "settings:mission-reject-recovery",
      "COMMUNITY_PUBLISHER_IPC_CHANNELS.listKeys",
      "COMMUNITY_PUBLISHER_IPC_CHANNELS.summary",
      "COMMUNITY_PUBLISHER_IPC_CHANNELS.addKey",
      "COMMUNITY_PUBLISHER_IPC_CHANNELS.revokeKey",
      "COMMUNITY_PUBLISHER_IPC_CHANNELS.removeKey",
      "COMMUNITY_PUBLISHER_IPC_CHANNELS.listDevPins",
      "COMMUNITY_PUBLISHER_IPC_CHANNELS.pinDevWasm",
      "COMMUNITY_PUBLISHER_IPC_CHANNELS.unpinDevWasm",
    ];
    for (const ch of assertDataUnlockedChannels) {
      const h = byChannel.get(ch);
      expect(h, `Missing expected IPC handler ${ch}`).toBeDefined();
      expect(
        h?.callsAssertDataUnlocked,
        `${ch} (${h?.fileRel}) must call assertDataUnlocked(...)`,
      ).toBe(true);
    }

    // Mutating custom-brain, profile backup/import, and encryption recovery channels must check encryptionLockState
    const encryptionLockCheckedChannels = [
      "settings:export-profile",
      "settings:import-profile",
      "settings:recover-encryption",
      "settings:quarantine-locked-data",
      "settings:reveal-recovery-key",
      "settings:take-pending-recovery-key",
      "settings:set-recovery-passphrase",
      "CUSTOM_BRAIN_IPC_CHANNELS.importHf",
      "CUSTOM_BRAIN_IPC_CHANNELS.remove",
      "CUSTOM_BRAIN_IPC_CHANNELS.bindLocal",
      "CUSTOM_BRAIN_IPC_CHANNELS.bindEndpoint",
      "CUSTOM_BRAIN_IPC_CHANNELS.setActive",
      "CUSTOM_BRAIN_IPC_CHANNELS.vramProfile",
    ];
    for (const ch of encryptionLockCheckedChannels) {
      const h = byChannel.get(ch);
      expect(h, `Missing expected IPC handler ${ch}`).toBeDefined();
      expect(
        h?.checksEncryptionLockState || h?.callsAssertDataUnlocked,
        `${ch} (${h?.fileRel}) must check encryptionLockState / assertDataUnlocked`,
      ).toBe(true);
    }

    // Mutating E2E sync channels that touch persisted pairing/sync state must enforce syncLockedError()
    const syncLockedChannels = [
      "settings:sync-pair-begin",
      "settings:sync-pair-confirm-incoming",
      "settings:sync-pair-join-start",
      "settings:sync-pair-join-confirm",
      "settings:sync-run",
      "settings:sync-unpair",
    ];
    for (const ch of syncLockedChannels) {
      const h = byChannel.get(ch);
      expect(h, `Missing expected IPC handler ${ch}`).toBeDefined();
      expect(
        h?.callsSyncLockedError || h?.callsAssertDataUnlocked || h?.checksEncryptionLockState,
        `${ch} (${h?.fileRel}) must gate mutations when storage is locked`,
      ).toBe(true);
    }
  });
});
