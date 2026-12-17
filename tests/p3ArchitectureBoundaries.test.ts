import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");

const RUNTIME_PATH = join(ROOT, "src", "daemon", "runtime.ts");
const DAEMON_HANDLERS_DIR = join(ROOT, "src", "daemon", "handlers");
const SETTINGS_IPC_PATH = join(ROOT, "src", "main", "settingsIpc.ts");
const SETTINGS_HANDLERS_DIR = join(ROOT, "src", "main", "settingsHandlers");
const RISK_RULES_BARREL_PATH = join(ROOT, "src", "core", "riskRules.ts");
const RISK_RULES_MODULES_DIR = join(ROOT, "src", "core", "riskRules");

/** Size ceilings preventing monolith re-bloat (baselines: runtime.ts=10,560, settingsIpc.ts=5,295, riskRules.ts=5,110). */
const RUNTIME_MAX_LOC = 5_500;
const SETTINGS_IPC_MAX_LOC = 2_800;
const HANDLER_MODULE_MAX_LOC = 1_750;
const RISK_RULES_BARREL_MAX_LOC = 250;
const RISK_RULES_MODULE_MAX_LOC = 1_750;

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
  const daemonHandlerFiles = collectTsFiles(DAEMON_HANDLERS_DIR);
  const settingsHandlerFiles = collectTsFiles(SETTINGS_HANDLERS_DIR);
  const riskRuleModuleFiles = collectTsFiles(RISK_RULES_MODULES_DIR);
  const allBackendFiles = [
    ...collectTsFiles(join(ROOT, "src", "core")),
    ...collectTsFiles(join(ROOT, "src", "daemon")),
    ...collectTsFiles(join(ROOT, "src", "main")),
  ];
  const backendFileSet = new Set(allBackendFiles);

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
  });

  it("enforces LOC size ceilings on runtime.ts, settingsIpc.ts, riskRules.ts barrel, and extracted modules", () => {
    expect(countLines(RUNTIME_PATH)).toBeLessThanOrEqual(RUNTIME_MAX_LOC);
    expect(countLines(SETTINGS_IPC_PATH)).toBeLessThanOrEqual(SETTINGS_IPC_MAX_LOC);
    expect(countLines(RISK_RULES_BARREL_PATH)).toBeLessThanOrEqual(RISK_RULES_BARREL_MAX_LOC);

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
