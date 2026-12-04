import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

const ALLOWED_STATUSES = new Set([
  "verified",
  "planned (M2)",
  "planned (M3)",
  "planned (M4)",
  "planned (M5)",
  "downgraded",
  "removed",
]);

const REQUIRED_SOURCE_DOCS = [
  "README.md",
  "PRIVACY.md",
  "SECURITY.md",
  "src/renderer/settings.html",
  "src/shared/ipc.ts",
  "src/core/persona.ts",
] as const;

interface ClaimRow {
  id: string;
  source: string;
  sourceFile: string;
  summary: string;
  codeLocations: string;
  provingTests: string;
  status: string;
}

function parseClaimsLedger(markdown: string): { rows: ClaimRow[]; malformedRows: string[] } {
  const rows: ClaimRow[] = [];
  const malformedRows: string[] = [];

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    if (/^\|\s*Claim ID\s*\|/i.test(line)) continue;
    if (/^\|\s*[-: ]+\|/.test(line)) continue;

    const cells = line
      .slice(1, line.endsWith("|") ? -1 : undefined)
      .split(/(?<!\\)\|/)
      .map((cell) => cell.replaceAll("\\|", "|").trim());

    if (cells.length !== 6) {
      malformedRows.push(line);
      continue;
    }

    const id = cells[0] ?? "";
    const source = cells[1] ?? "";
    const summary = cells[2] ?? "";
    const codeLocations = cells[3] ?? "";
    const provingTests = cells[4] ?? "";
    const status = cells[5] ?? "";

    if (!/^CLM-\d{2,}$/.test(id)) {
      malformedRows.push(line);
      continue;
    }

    const sourceMatch = /`([^`]+)`/.exec(source);
    const sourceFile = sourceMatch?.[1] ?? "";

    rows.push({
      id,
      source,
      sourceFile,
      summary,
      codeLocations,
      provingTests,
      status,
    });
  }

  return { rows, malformedRows };
}

function extractTestTitleSet(testFileText: string): Set<string> {
  const titles = new Set<string>();
  // Plain `it(` / `describe(`, and `it.each(LIST)(` over a named list (its title keeps `%s`).
  const titleCallRe =
    /\b(?:describe|it)(?:\.each\(\s*[A-Za-z_$][\w$]*\s*\))?\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/g;
  for (const match of testFileText.matchAll(titleCallRe)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    titles.add(raw.replace(/\\(['"`\\])/g, "$1"));
  }
  return titles;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("docs/CLAIMS.md Claims Ledger Integrity (F09)", () => {
  const ledgerPath = join(ROOT, "docs/CLAIMS.md");
  const pkgPath = join(ROOT, "package.json");

  it("parses docs/CLAIMS.md cleanly with unique sequential Claim IDs, valid statuses, and matching package version", () => {
    expect(existsSync(ledgerPath)).toBe(true);
    const markdown = readFileSync(ledgerPath, "utf8");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    expect(typeof pkg.version).toBe("string");
    expect(markdown).toContain(`\`${pkg.version}\``);

    const { rows, malformedRows } = parseClaimsLedger(markdown);
    expect(malformedRows).toEqual([]);
    expect(rows.length).toBeGreaterThanOrEqual(45);

    const seenIds = new Set<string>();
    rows.forEach((row, index) => {
      expect(seenIds.has(row.id), `Duplicate Claim ID: ${row.id}`).toBe(false);
      seenIds.add(row.id);

      const expectedId = `CLM-${String(index + 1).padStart(2, "0")}`;
      expect(row.id).toBe(expectedId);
      expect(ALLOWED_STATUSES.has(row.status), `Invalid status for ${row.id}: ${row.status}`).toBe(
        true,
      );
      expect(row.sourceFile.length, `Missing source path in ${row.id}`).toBeGreaterThan(0);
      expect(
        existsSync(join(ROOT, row.sourceFile)),
        `Source file does not exist for ${row.id}: ${row.sourceFile}`,
      ).toBe(true);
    });
  });

  it("covers every required source document (README, PRIVACY, SECURITY, settings.html, ipc.ts, persona.ts)", () => {
    const markdown = readFileSync(ledgerPath, "utf8");
    const { rows } = parseClaimsLedger(markdown);
    const coveredSources = new Set(rows.map((r) => r.sourceFile));

    for (const requiredDoc of REQUIRED_SOURCE_DOCS) {
      expect(coveredSources.has(requiredDoc), `Missing required source doc: ${requiredDoc}`).toBe(
        true,
      );
    }
  });

  it("verifies every 'verified' claim cites existing code files/symbols AND existing tests/ titles", () => {
    const skippedSample = [
      'describe("active suite", () => {',
      '  it("active test", () => {});',
      '  it.skip("skipped test", () => {});',
      '  it.todo("todo test");',
      '  it.only("only test", () => {});',
      '  it.each(CASES)("each test %s", () => {});',
      '  it.skip.each(CASES)("skipped each test %s", () => {});',
      '});',
      'describe.skip("skipped suite", () => {});',
      'describe.todo("todo suite");',
      'describe.only("only suite", () => {});',
    ].join("\n");
    const sampleTitles = extractTestTitleSet(skippedSample);
    expect(sampleTitles.has("active suite")).toBe(true);
    expect(sampleTitles.has("active test")).toBe(true);
    expect(sampleTitles.has("skipped test")).toBe(false);
    expect(sampleTitles.has("todo test")).toBe(false);
    expect(sampleTitles.has("only test")).toBe(false);
    expect(sampleTitles.has("each test %s")).toBe(true);
    expect(sampleTitles.has("skipped each test %s")).toBe(false);
    expect(sampleTitles.has("skipped suite")).toBe(false);
    expect(sampleTitles.has("todo suite")).toBe(false);
    expect(sampleTitles.has("only suite")).toBe(false);

    const markdown = readFileSync(ledgerPath, "utf8");
    const { rows } = parseClaimsLedger(markdown);

    const codeRefRe =
      /`([^`]+\.(?:ts|tsx|js|mjs|html|json|md|sh|py|kt|swift))`(?:\s*\(([^)]+)\))?/g;
    const symbolTokenRe = /`([A-Za-z_][A-Za-z0-9_]*)`/g;
    const testRefRe = /`(tests\/[^`]+\.(?:test|e2e)\.ts)`\s*::\s*"([^"]+)"/g;

    const testTitleCache = new Map<string, Set<string>>();
    const fileTextCache = new Map<string, string>();

    const readCached = (relPath: string): string => {
      const existing = fileTextCache.get(relPath);
      if (existing !== undefined) return existing;
      const content = readFileSync(join(ROOT, relPath), "utf8");
      fileTextCache.set(relPath, content);
      return content;
    };

    for (const row of rows) {
      if (row.status !== "verified") continue;

      const codeRefs = [...row.codeLocations.matchAll(codeRefRe)];
      expect(
        codeRefs.length,
        `${row.id} is verified but cites no code file path`,
      ).toBeGreaterThan(0);

      for (const match of codeRefs) {
        const codeFile = match[1] ?? "";
        const symGroup = match[2] ?? "";
        expect(
          existsSync(join(ROOT, codeFile)),
          `${row.id} cites missing code file: ${codeFile}`,
        ).toBe(true);

        if (codeFile.endsWith(".ts") && symGroup.length > 0) {
          const sourceText = readCached(codeFile);
          for (const symMatch of symGroup.matchAll(symbolTokenRe)) {
            const sym = symMatch[1] ?? "";
            const exportDeclRe = new RegExp(
              `\\bexport\\s+(?:async\\s+)?(?:class|function|const)\\s+${escapeRegexLiteral(sym)}\\b`,
            );
            expect(
              exportDeclRe.test(sourceText),
              `${row.id} cites missing exported symbol '${sym}' in ${codeFile}`,
            ).toBe(true);
          }
        }
      }

      const testRefs = [...row.provingTests.matchAll(testRefRe)];
      expect(
        testRefs.length,
        `${row.id} is verified but cites no proving test under tests/`,
      ).toBeGreaterThan(0);

      for (const match of testRefs) {
        const testFile = match[1] ?? "";
        const testTitle = match[2] ?? "";
        expect(
          existsSync(join(ROOT, testFile)),
          `${row.id} cites missing test file: ${testFile}`,
        ).toBe(true);

        let titleSet = testTitleCache.get(testFile);
        if (!titleSet) {
          titleSet = extractTestTitleSet(readCached(testFile));
          testTitleCache.set(testFile, titleSet);
        }
        expect(
          titleSet.has(testTitle),
          `${row.id} cites missing test title "${testTitle}" in ${testFile}`,
        ).toBe(true);
      }
    }
  });

  it("ensures all M1–M5 capabilities are verified and zero planned rows remain", () => {
    const markdown = readFileSync(ledgerPath, "utf8");
    const { rows } = parseClaimsLedger(markdown);

    expect(rows.filter((r) => r.status.startsWith("planned"))).toEqual([]);

    const requiredVerifiedM5Buckets: Array<{
      label: string;
      matcher: (row: ClaimRow) => boolean;
    }> = [
      {
        label: "M5 OfflineCoordinator autoDetect & lexical fallback",
        matcher: (r) => r.codeLocations.includes("src/core/offlineCoordinator.ts"),
      },
      {
        label: "M5 MemoryConnectorManager opt-in daemon wiring",
        matcher: (r) =>
          r.codeLocations.includes("src/core/memoryConnectors/index.ts") &&
          r.summary.includes("connectors"),
      },
      {
        label: "M5 RAM-only ScreenTimelineConnector",
        matcher: (r) => r.codeLocations.includes("src/core/memoryConnectors/screenTimeline.ts"),
      },
      {
        label: "M5 MemoryDreamer & MemorySyncBridge daemon wiring",
        matcher: (r) =>
          r.codeLocations.includes("src/core/memoryDreamer.ts") &&
          r.codeLocations.includes("src/core/sync/memorySyncBridge.ts"),
      },
      {
        label: "M5 OpenClaw/Hermes migration & SKILL.md parity",
        matcher: (r) =>
          r.codeLocations.includes("src/core/migrationImport.ts") &&
          r.codeLocations.includes("src/core/skillMdLoader.ts"),
      },
    ];

    for (const bucket of requiredVerifiedM5Buckets) {
      const matching = rows.filter(bucket.matcher);
      expect(matching.length, `Missing ledger row for ${bucket.label}`).toBeGreaterThan(0);
      for (const row of matching) {
        expect(row.status, `${row.id} (${bucket.label}) must be verified`).toBe("verified");
      }
    }
  });

  it("ensures every M1 F01–F08b, M2 F10–F12, M3 F13–F15, M4 F16–F17, and M5 F18–F19 fix has a verified claim in docs/CLAIMS.md", () => {
    const markdown = readFileSync(ledgerPath, "utf8");
    const { rows } = parseClaimsLedger(markdown);

    const requiredVerifiedChecks: Array<{ label: string; testFile: string }> = [
      { label: "F01 cross-OS sensitive paths", testFile: "tests/permissions.test.ts" },
      { label: "F01 startup folder write blocks & F04 grants", testFile: "tests/capabilityGrants.test.ts" },
      { label: "F02 workspace undo safety", testFile: "tests/snapshotUndo.test.ts" },
      { label: "F03 cloud routing & scrubbing", testFile: "tests/dataRoutingIntegration.test.ts" },
      { label: "F03 off-machine badge & dynamic persona", testFile: "tests/remoteBadgeAndPersona.test.ts" },
      { label: "F04 IPC socket/pipe ownership & F08a daemon isolation", testFile: "tests/daemonIsolation.test.ts" },
      { label: "F05a Anti-Cheat Game Mode guard", testFile: "tests/antiCheatGameMode.test.ts" },
      { label: "F05b support bundle key scrubbing", testFile: "tests/supportBundle.test.ts" },
      { label: "F07 Electron security baseline", testFile: "tests/electronSecurityBaseline.test.ts" },
      { label: "F08b default boot baseline", testFile: "tests/defaultBoot.test.ts" },
      { label: "F10 EncryptedStore daemon & safeStorage wiring", testFile: "tests/m2EncryptionWiring.test.ts" },
      { label: "F10 safeStorage keyring adapters", testFile: "tests/safeStorageKeyring.test.ts" },
      { label: "F11 safe DB migrations, VACUUM & plaintext canary", testFile: "tests/plaintextCanary.test.ts" },
      { label: "F12 passphrase .anprof & key-loss recovery", testFile: "tests/profileBackupAndRecovery.test.ts" },
      { label: "F12 Settings IPC backup & recovery handlers", testFile: "tests/settingsIpcHandlers.test.ts" },
      { label: "F13a listener opt-in defaults & daemon lifecycle", testFile: "tests/listenerDefaultsAndDaemon.test.ts" },
      { label: "F13b/F14a strictly read-only LocalApiServer hardening", testFile: "tests/localApiServer.test.ts" },
      { label: "F14b outbound McpServer hardening", testFile: "tests/mcpServer.test.ts" },
      { label: "F14c WyomingBridgeServer auth, caps & rate limits", testFile: "tests/wyomingSecurity.test.ts" },
      { label: "F14d A2aTransport mTLS, HTTPS-only, bearer & nonces", testFile: "tests/a2aTransportSecurity.test.ts" },
      { label: "F16a decoupled plugin build & Wyoming preservation", testFile: "tests/pluginBuildAndDecoupling.test.ts" },
      { label: "F16b release Ed25519 signing & bundled verification", testFile: "tests/pluginSigning.test.ts" },
      { label: "F16b default-off per-plugin approval wiring", testFile: "tests/pluginApprovalWiring.test.ts" },
      { label: "F16c Linux-only fail-closed bwrap PluginSandbox", testFile: "tests/pluginSandbox.test.ts" },
      { label: "F16d Workbench Wave 2 UI & signedPlugins sync", testFile: "tests/wave2Workbench.test.ts" },
      { label: "F17a real WorkflowRunner & AgentQueueManager wiring", testFile: "tests/workflowQueueWiring.test.ts" },
      { label: "F17a daemon workspace-workflow IPC & AgentQueueManager", testFile: "tests/agentQueue.test.ts" },
      { label: "F17a/F17f Mission Control M4 IPC & panels", testFile: "tests/missionControlM4.test.ts" },
      { label: "F17a CLI workflow & queue commands", testFile: "tests/cliDaemon.test.ts" },
      { label: "F17b dryRunShellPipeline isolatedOnly: true fail-closed", testFile: "tests/dryRun.test.ts" },
      { label: "F17c/F17d/F17e workflow import, preCheck approval & ReDoS", testFile: "tests/workflows.test.ts" },
      { label: "F17e compileSafeRegex ReDoS defense", testFile: "tests/safeRegex.test.ts" },
      { label: "F17e CompiledSkillStore ReDoS defense", testFile: "tests/skillCompiler.test.ts" },
      { label: "F18a connector default-off, scope prompts & Settings IPC", testFile: "tests/connectorOptInAndScope.test.ts" },
      { label: "F18b connector untrusted/tainted/local-only isolation & sync exclusion", testFile: "tests/connectorIsolationAndTaint.test.ts" },
      { label: "F18c strictly RAM-only ScreenTimelineConnector", testFile: "tests/screenTimelineRamOnly.test.ts" },
      { label: "F19a default-off local-only idle dreaming & VRAM/AC/game gates", testFile: "tests/idleDreamingWiring.test.ts" },
      { label: "F19b user-initiated migration, SKILL.md quarantine & loader path alignment", testFile: "tests/migrationDaemonWiring.test.ts" },
      { label: "F19c-1 passive-NIC offline auto-detect & lexical fallback", testFile: "tests/offlineCoordinator.test.ts" },
      { label: "F19c-2 sealed sync-identity.enc, daemon sync & hybrid pipeline", testFile: "tests/memorySyncAndExport.test.ts" },
      { label: "F19c-2 HybridPipeline dynamic adapter/vault & scrubbing", testFile: "tests/hybridPipeline.test.ts" },
    ];

    for (const check of requiredVerifiedChecks) {
      const hasVerifiedRow = rows.some(
        (r) => r.status === "verified" && r.provingTests.includes(`\`${check.testFile}\``),
      );
      expect(hasVerifiedRow, `Missing verified claim for ${check.label}`).toBe(true);
    }
  });
});
