import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { testLimit } from "./helpers/testLimit.ts";
import * as cryptoPrimitives from "../src/core/cryptoPrimitives.ts";
import * as encryptedStore from "../src/core/encryptedStore.ts";
import * as riskRules from "../src/core/riskRules.ts";
import * as actionPreviewMod from "../src/core/riskRules/actionPreview.ts";
import * as pathRiskRulesMod from "../src/core/riskRules/pathRiskRules.ts";
import * as sequenceGuardMod from "../src/core/riskRules/sequenceGuard.ts";
import * as sharedMod from "../src/core/riskRules/shared.ts";
import * as shellRiskRulesMod from "../src/core/riskRules/shellRiskRules.ts";
import * as sealedSince from "../src/core/sealedSince.ts";
import * as secrets from "../src/core/secrets.ts";
import * as storeMod from "../src/core/store.ts";
import * as storeMigration from "../src/core/storeMigration.ts";

const ROOT = resolve(import.meta.dirname, "..");

function collectAllSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectAllSourceFiles(full));
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

interface ImportEdge {
  specifier: string;
  resolvedTarget: string | null;
  typeOnly: boolean;
}

function extractImportEdges(filePath: string, knownFiles: ReadonlySet<string>): ImportEdge[] {
  const sourceText = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const edges: ImportEdge[] = [];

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
          if (
            ic.namedBindings.elements.length > 0 &&
            ic.namedBindings.elements.every((el) => el.isTypeOnly)
          ) {
            typeOnly = true;
          }
        }
      }
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      specifier = st.moduleSpecifier.text;
      if (st.isTypeOnly) {
        typeOnly = true;
      } else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        if (
          st.exportClause.elements.length > 0 &&
          st.exportClause.elements.every((el) => el.isTypeOnly)
        ) {
          typeOnly = true;
        }
      }
    }

    if (!specifier || !specifier.startsWith(".")) continue;

    let resolvedTarget: string | null = resolve(dirname(filePath), specifier);
    for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
      if (knownFiles.has(`${resolvedTarget}${ext}`)) {
        resolvedTarget = `${resolvedTarget}${ext}`;
        break;
      }
    }
    if (!knownFiles.has(resolvedTarget)) {
      resolvedTarget = null;
    }

    edges.push({ specifier, resolvedTarget, typeOnly });
  }

  return edges;
}

function findSccs(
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

function listDeclaredExports(filePath: string): { values: string[]; types: string[] } {
  const sf = ts.createSourceFile(
    filePath,
    readFileSync(filePath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const values: string[] = [];
  const types: string[] = [];
  for (const st of sf.statements) {
    const isExp =
      ts.canHaveModifiers(st) &&
      (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (isExp) {
      if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) {
        if (st.name) types.push(st.name.text);
      } else if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) {
        if (st.name) values.push(st.name.text);
      } else if (ts.isVariableStatement(st)) {
        for (const decl of st.declarationList.declarations) {
          values.push(decl.name.getText(sf));
        }
      }
    } else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        if (st.isTypeOnly || el.isTypeOnly) types.push(el.name.text);
        else values.push(el.name.text);
      }
    }
  }
  return { values: values.sort(), types: types.sort() };
}

describe("Phase 4 P4-3b: Zero Value-Import SCCs & Modular riskRules Split", () => {
  const allSrcFiles = collectAllSourceFiles(join(ROOT, "src"));
  const allSrcSet = new Set(allSrcFiles);
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maintains strictly zero circular value-import SCCs across ALL of src/", () => {
    expect(allSrcFiles.length).toBeGreaterThan(400);
    const adjacency = new Map<string, string[]>();
    const relNodes = allSrcFiles.map((f) => relative(ROOT, f).split("\\").join("/"));

    for (const filePath of allSrcFiles) {
      const fromRel = relative(ROOT, filePath).split("\\").join("/");
      const targets = new Set<string>();
      for (const edge of extractImportEdges(filePath, allSrcSet)) {
        if (!edge.typeOnly && edge.resolvedTarget) {
          targets.add(relative(ROOT, edge.resolvedTarget).split("\\").join("/"));
        }
      }
      adjacency.set(fromRel, [...targets]);
    }

    const sccs = findSccs(relNodes, adjacency);
    expect(sccs).toEqual([]);
  }, testLimit(20_000));

  it("enforces strict DAG layering across cryptoPrimitives, storeMigration, secrets, sealedSince, encryptedStore, and store", () => {
    const core = (name: string): string => join(ROOT, "src", "core", name);
    const rel = (abs: string | null): string =>
      abs ? relative(ROOT, abs).split("\\").join("/") : "";

    // 1. cryptoPrimitives.ts is a strict leaf with ZERO imports (even type-only) from the crypto/store stack
    const cpEdges = extractImportEdges(core("cryptoPrimitives.ts"), allSrcSet);
    const cpForbidden = new Set([
      "src/core/encryptedStore.ts",
      "src/core/secrets.ts",
      "src/core/sealedSince.ts",
      "src/core/store.ts",
      "src/core/storeMigration.ts",
    ]);
    expect(cpEdges.filter((e) => cpForbidden.has(rel(e.resolvedTarget)))).toEqual([]);

    // 2. storeMigration.ts has ZERO value imports from encryptedStore, secrets, sealedSince, or store
    const smValueTargets = extractImportEdges(core("storeMigration.ts"), allSrcSet)
      .filter((e) => !e.typeOnly)
      .map((e) => rel(e.resolvedTarget));
    expect(smValueTargets).not.toContain("src/core/encryptedStore.ts");
    expect(smValueTargets).not.toContain("src/core/secrets.ts");
    expect(smValueTargets).not.toContain("src/core/sealedSince.ts");
    expect(smValueTargets).not.toContain("src/core/store.ts");

    // 3. secrets.ts has ZERO value imports from encryptedStore, sealedSince, store, or storeMigration
    const secretsValueTargets = extractImportEdges(core("secrets.ts"), allSrcSet)
      .filter((e) => !e.typeOnly)
      .map((e) => rel(e.resolvedTarget));
    expect(secretsValueTargets).not.toContain("src/core/encryptedStore.ts");
    expect(secretsValueTargets).not.toContain("src/core/sealedSince.ts");
    expect(secretsValueTargets).not.toContain("src/core/store.ts");
    expect(secretsValueTargets).not.toContain("src/core/storeMigration.ts");

    // 4. sealedSince.ts has ZERO value imports from encryptedStore, secrets, or store
    const sealedSinceValueTargets = extractImportEdges(core("sealedSince.ts"), allSrcSet)
      .filter((e) => !e.typeOnly)
      .map((e) => rel(e.resolvedTarget));
    expect(sealedSinceValueTargets).not.toContain("src/core/encryptedStore.ts");
    expect(sealedSinceValueTargets).not.toContain("src/core/secrets.ts");
    expect(sealedSinceValueTargets).not.toContain("src/core/store.ts");

    // 5. encryptedStore.ts has ZERO value imports from store.ts
    const encValueTargets = extractImportEdges(core("encryptedStore.ts"), allSrcSet)
      .filter((e) => !e.typeOnly)
      .map((e) => rel(e.resolvedTarget));
    expect(encValueTargets).not.toContain("src/core/store.ts");
  });

  it("preserves 100% of public exports from encryptedStore, secrets, sealedSince, and store with identity parity", () => {
    // Re-export reference identity checks
    expect(encryptedStore.hasPassphraseKeySlot).toBe(cryptoPrimitives.hasPassphraseKeySlot);
    expect(encryptedStore.whatAPassphraseOpens).toBe(cryptoPrimitives.whatAPassphraseOpens);
    expect(encryptedStore.recoveryPassphraseOpens).toBe(cryptoPrimitives.recoveryPassphraseOpens);
    expect(encryptedStore.detectExistingCiphertextSync).toBe(
      cryptoPrimitives.detectExistingCiphertextSync,
    );
    expect(encryptedStore.KeyUnavailableError).toBe(cryptoPrimitives.KeyUnavailableError);
    expect(encryptedStore.herDbHoldsUnsealedRowsSync).toBe(
      storeMigration.herDbHoldsUnsealedRowsSync,
    );
    expect(encryptedStore.isOlderSealedHerDbSync).toBe(storeMigration.isOlderSealedHerDbSync);
    expect(encryptedStore.storeMayNeedSealing).toBe(storeMigration.storeMayNeedSealing);
    expect(encryptedStore.sealStoreRowsInTransaction).toBe(
      storeMigration.sealStoreRowsInTransaction,
    );

    // Module initialization of store.ts registers HerStore.open cleanly without static cycle
    expect(storeMigration.getHerStoreOpener()).not.toBeNull();
    expect(typeof storeMod.HerStore.open).toBe("function");

    // Export surface completeness checks
    const encExports = listDeclaredExports(join(ROOT, "src", "core", "encryptedStore.ts"));
    expect(encExports.values.length + encExports.types.length).toBeGreaterThanOrEqual(63);
    const secretsExports = listDeclaredExports(join(ROOT, "src", "core", "secrets.ts"));
    expect(secretsExports.values.length + secretsExports.types.length).toBeGreaterThanOrEqual(25);
    expect(typeof secrets.resolveDefaultEncryptedStoreOptions).toBe("function");
    expect(typeof secrets.resolveLocalSecretBackend).toBe("function");
    const sealedExports = listDeclaredExports(join(ROOT, "src", "core", "sealedSince.ts"));
    expect(sealedExports.values.length + sealedExports.types.length).toBeGreaterThanOrEqual(15);
    expect(typeof sealedSince.establishSealedSince).toBe("function");
    expect(typeof sealedSince.folderWasSealed).toBe("function");

    // End-to-end smoke of extracted leaf crypto primitives
    const dir = mkdtempSync(join(tmpdir(), "p4-arch-zero-scc-"));
    tempDirs.push(dir);
    expect(cryptoPrimitives.detectExistingCiphertextSync(dir)).toEqual([]);
    expect(cryptoPrimitives.hasPassphraseKeySlot(dir)).toBe(false);
    expect(cryptoPrimitives.whatAPassphraseOpens(dir)).toBe("unset");

    const key = randomBytes(32);
    const formatted = cryptoPrimitives.formatRecoveryKey(key);
    expect(cryptoPrimitives.parseRecoveryKey(formatted).equals(key)).toBe(true);
    const envelope = cryptoPrimitives.sealRecoveryEnvelopePayload(key, "strong-recovery-pass");
    expect(
      cryptoPrimitives.unsealRecoveryEnvelopePayload(envelope.toString("utf8"), "strong-recovery-pass").equals(key),
    ).toBe(true);
  });

  it("keeps src/core/riskRules.ts a pure thin barrel (< 250 LOC) backed by acyclic src/core/riskRules/* modules", () => {
    const barrelPath = join(ROOT, "src", "core", "riskRules.ts");
    const barrelText = readFileSync(barrelPath, "utf8");
    expect(barrelText.split("\n").length).toBeLessThanOrEqual(250);

    // Barrel contains ONLY export-from declarations (no runtime logic)
    const barrelSf = ts.createSourceFile(barrelPath, barrelText, ts.ScriptTarget.Latest, true);
    for (const st of barrelSf.statements) {
      expect(
        ts.isExportDeclaration(st) && Boolean(st.moduleSpecifier),
        `riskRules.ts barrel should only contain re-export declarations, found ${ts.SyntaxKind[st.kind]}`,
      ).toBe(true);
    }

    // riskRules/* modules never back-import riskRules.ts and shared.ts is a strict leaf within riskRules/*
    const modFiles = collectAllSourceFiles(join(ROOT, "src", "core", "riskRules"));
    expect(modFiles.length).toBeGreaterThanOrEqual(5);

    for (const modFile of modFiles) {
      const edges = extractImportEdges(modFile, allSrcSet);
      for (const edge of edges) {
        expect(
          edge.resolvedTarget,
          `${relative(ROOT, modFile)} must not import barrel riskRules.ts`,
        ).not.toBe(barrelPath);
      }
    }

    const sharedEdges = extractImportEdges(join(ROOT, "src", "core", "riskRules", "shared.ts"), allSrcSet);
    const sharedPeerEdges = sharedEdges.filter(
      (e) => e.resolvedTarget && e.resolvedTarget.startsWith(join(ROOT, "src", "core", "riskRules")),
    );
    expect(sharedPeerEdges).toEqual([]);

    // Full 77-symbol export surface & identity parity (62 baseline + 15 v6.1 IFC/ApprovalBudget exports)
    const barrelExports = listDeclaredExports(barrelPath);
    expect(barrelExports.values.length + barrelExports.types.length).toBe(77);
    expect(riskRules.SENSITIVE_REASON).toBe(sharedMod.SENSITIVE_REASON);
    expect(riskRules.isSensitivePath).toBe(pathRiskRulesMod.isSensitivePath);
    expect(riskRules.isPlainWebAddress).toBe(pathRiskRulesMod.isPlainWebAddress);
    expect(riskRules.classifyCommand).toBe(shellRiskRulesMod.classifyCommand);
    expect(riskRules.runsOwnCli).toBe(shellRiskRulesMod.runsOwnCli);
    expect(riskRules.ToolSequenceGuard).toBe(sequenceGuardMod.ToolSequenceGuard);
    expect(riskRules.ApprovalBudgetCircuitBreaker).toBe(
      sequenceGuardMod.ApprovalBudgetCircuitBreaker,
    );
    expect(riskRules.sanitizeVisualText).toBe(sequenceGuardMod.sanitizeVisualText);
    expect(riskRules.buildActionPreview).toBe(actionPreviewMod.buildActionPreview);
    expect(riskRules.SNAPSHOT_READY_BADGE).toBe(actionPreviewMod.SNAPSHOT_READY_BADGE);
  });

  it("preserves OWN_INSTALL_ROOT detection in runsOwnCli after moving into src/core/riskRules/", async () => {
    const ownCliPath = join(ROOT, "src", "cli", "index.ts");
    expect(await riskRules.runsOwnCli(`node "${ownCliPath}" status`, ROOT)).toBe("program");

    // package.json sits at repo root (outside src/), proving OWN_INSTALL_ROOT resolves to ROOT and not ROOT/src
    const rootPkg = join(ROOT, "package.json");
    expect(await riskRules.runsOwnCli(`cat "${rootPkg}"`, tmpdir())).toBe("code");
  });
});
