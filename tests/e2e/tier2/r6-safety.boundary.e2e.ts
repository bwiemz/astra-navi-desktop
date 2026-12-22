import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CONTRACT_TARGETS,
  ContractMismatchError,
  assertNoSecretsInOutput,
  createE2eSandbox,
  createLocalTestHttpServer,
  createLoopbackOpenAiServer,
  createTestDryRunner,
  openTestActionLog,
  openTestMemory,
  openTestStore,
  probeCapabilities,
  requireBwrap,
  probeContractTarget,
  probeTargetModule,
  runTestMicroSandbox,
  type E2eSandbox,
} from "../harness.ts";

interface PolicyContextLike {
  workspace: string;
  home?: string;
  readOutsideText?: boolean;
  visualTaint?: boolean;
  sequenceGuard?: ToolSequenceGuardLike;
  protectedFiles?: readonly string[];
  privateDirs?: readonly string[];
}

type VerdictLike =
  | { decision: "allow" }
  | {
      decision: "ask";
      sensitive: boolean;
      reason: string;
      summary?: { title: string; detail: string; note: string | null; diff?: string | null };
      rememberable?: boolean;
    };

interface ToolSequenceGuardLike {
  record(toolName: string, input: unknown, options?: { context?: PolicyContextLike }): unknown;
  evaluate(
    toolName: string,
    input: unknown,
    options?: { context?: PolicyContextLike },
  ): {
    toxic: boolean;
    blocked: boolean;
    stepUpRequired: boolean;
    severity: string;
    reason?: string;
  };
  clear(): void;
}

interface PermissionsModuleLike extends Record<string, unknown> {
  MAX_CLIPBOARD_CHARS: number;
  toolVerdict: (
    toolName: string,
    input: unknown,
    context: PolicyContextLike,
  ) => Promise<VerdictLike>;
}

interface RiskRulesModuleLike extends Record<string, unknown> {
  ToolSequenceGuard: new (options?: {
    windowMs?: number;
    maxEvents?: number;
    blockCritical?: boolean;
    now?: () => number;
  }) => ToolSequenceGuardLike;
  classifyCommand: (command: string, context: PolicyContextLike) => Promise<string>;
  isPlainWebAddress: (target: string) => boolean;
  isPublicIp: (address: string) => boolean;
  DEFAULT_SAFE_WINDOW_ALLOWLIST: readonly string[];
  isWindowAllowlisted: (
    target: { source: string; app?: string; title?: string } | undefined,
    allowlist?: readonly string[],
  ) => boolean;
}

interface WebModuleLike extends Record<string, unknown> {
  readWebPage: (address: string) => Promise<{ url: string; text: string }>;
  fetchJson: (
    address: string,
    options?: { headers?: Record<string, string>; allowLocal?: boolean },
  ) => Promise<unknown>;
  htmlToText: (html: string) => string;
  pageLinks: (html: string, pageUrl: string, limit?: number) => { text: string; url: string }[];
}

interface MicroSandboxExtendedModuleLike extends Record<string, unknown> {
  MAX_SCRIPT_BYTES: number;
}

interface OpenAiAdapterLike {
  complete(request: {
    taskId: string;
    messages: { role: "user"; content: string }[];
    dataClassification: string;
    responseSchema?: Record<string, unknown>;
  }): Promise<{ text: string }>;
}

interface OpenAiModuleLike extends Record<string, unknown> {
  OpenAiAdapter: new (options?: {
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  }) => OpenAiAdapterLike;
}

interface ActionLogVerifyModuleLike extends Record<string, unknown> {
  verifyActionChain: (entries: readonly Record<string, unknown>[]) => {
    ok: boolean;
    checked: number;
    firstBrokenIndex: number | null;
    reason: string | null;
  };
}

interface DryRunBoundaryModuleLike extends Record<string, unknown> {
  diffDirectories: (
    beforeDir: string,
    afterDir: string,
    options?: { maxFiles?: number; maxFileBytes?: number },
  ) => Promise<{ path: string; status: string; binary: boolean; diff: string }[]>;
  buildHeadlessKwinDryRunPlan: (options: {
    appCommand: readonly string[];
    cloneProfileDir: string;
    waylandSocket: string;
    width?: number;
    height?: number;
  }) => { program: string; args: string[]; env: Record<string, string> };
  verifyConsensusBeforeDryRun: (
    candidates: readonly { commands: readonly string[]; targetPaths?: readonly string[] }[],
    minAgreement?: number,
  ) => {
    agreed: boolean;
    consensusRatio: number;
    disagreements: string[];
    requireManualReview: boolean;
  };
}

interface AgentToolsModuleLike extends Record<string, unknown> {
  createTools: (
    host: Record<string, unknown>,
  ) => Record<string, { handler: (input: Record<string, unknown>) => Promise<string> }>;
}

interface McpClientModuleLike extends Record<string, unknown> {
  evaluateMcpToolVerdict: (
    serverId: string,
    tool: {
      name: string;
      inputSchema: Record<string, unknown>;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        openWorldHint?: boolean;
      };
    },
    readOnlyAutoAllow: boolean,
    context: {
      readOutsideText?: boolean;
      handsOff?: boolean;
      visualTaint?: boolean;
    },
  ) => VerdictLike & { rememberable?: boolean };
}

interface SupportBundleModuleLike extends Record<string, unknown> {
  collectMcpRedactionLists: (
    servers: readonly { headers?: Record<string, string>; env?: Record<string, string> }[],
  ) => { credentials: string[]; identifiers: string[] };
  redactSupportText: (
    text: string,
    identifierSecrets?: readonly string[],
    credentialSecrets?: readonly string[],
  ) => { text: string; count: number };
}

interface CapabilityGrantRecordLike {
  grantId: string;
  taskId: string;
  tools: string[];
  pathGlobs?: string[];
  expiresAt: number;
  maxInvocations: number;
  remainingInvocations: number;
  revoked: boolean;
}

interface CapabilityGrantStoreLike {
  issue(spec: {
    taskId: string;
    tools: readonly string[];
    pathGlobs?: readonly string[];
    ttlMs?: number;
    maxInvocations?: number;
    home?: string;
    workspace?: string;
  }): CapabilityGrantRecordLike;
  get(grantId: string): CapabilityGrantRecordLike | null;
  match(
    query: {
      taskId: string;
      toolName: string;
      paths?: readonly string[];
      requiresPathMatch?: boolean;
      readOutsideText?: boolean;
      home?: string;
      workspace?: string;
    },
    now?: number,
  ): CapabilityGrantRecordLike | null;
  consume(grantId: string, now?: number): boolean;
  revokeGrant(grantId: string): boolean;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: {
    now?: () => number;
    home?: string;
  }) => CapabilityGrantStoreLike;
}

interface QuarantinedReaderLike {
  extract<T>(request: {
    source: string;
    sourceRef?: string;
    content: string;
    schema: z.ZodType<T>;
    jsonSchema?: Record<string, unknown>;
    extractionGoal: string;
    taskId?: string;
  }): Promise<{
    ok: boolean;
    data: T | null;
    summary: string;
    provenance: {
      source: string;
      quarantined: boolean;
      nonce: string;
      redactions: number;
      schemaValidated: boolean;
      error?: string;
    };
  }>;
}

interface QuarantinedReaderModuleLike extends Record<string, unknown> {
  QuarantinedReader: new (options: {
    client: OpenAiAdapterLike;
    costAudit?: CostAuditLogLike;
  }) => QuarantinedReaderLike;
}

interface SnapshotUndoManagerLike {
  capturePreChange(request: {
    tool: string;
    paths: readonly string[];
    reason: string;
    workspace?: string;
    allowPrivate?: boolean;
  }): Promise<{ snapshotId: string; backend: string }>;
  recordPostChange(snapshotId: string): Promise<unknown>;
  undo(snapshotId: string): Promise<{
    ok: boolean;
    snapshotId: string;
    backend: string;
    restoredPaths: readonly string[];
    removedPaths: readonly string[];
    skippedPaths: readonly { path: string; reason: string }[];
    error?: string;
  }>;
}

interface SnapshotUndoModuleLike extends Record<string, unknown> {
  SnapshotUndoManager: new (options: {
    snapshotRoot: string;
    home?: string;
    privateDirs?: readonly string[];
    unsealedForTestsOnly?: true;
  }) => SnapshotUndoManagerLike;
}

interface ActionPreviewLike {
  irreversible: boolean;
  actionType: string;
  targets: readonly string[];
  summary: string;
  blastRadius: string;
  previewPayload: Record<string, unknown>;
}

interface ActionPreviewModuleLike extends Record<string, unknown> {
  buildActionPreview: (
    toolName: string,
    input: unknown,
    verdict?: {
      decision?: string;
      sensitive?: boolean;
      reason?: string;
      commandRisk?: string;
    },
    context?: PolicyContextLike,
  ) => ActionPreviewLike;
}

interface CostAuditEntryLike {
  seq: number;
  at: string;
  taskId: string;
  kind: string;
  provider?: string;
  modelId?: string;
  seenContentHash?: string;
  seenSummary?: string;
  disclosedDataKinds: string[];
  disclosedTargets: string[];
  costUsd: number;
  dryRun: boolean;
  prevHash: string;
  entryHash: string;
}

interface CostAuditLogLike {
  load(): Promise<void>;
  flush(): Promise<void>;
  record(entry: Record<string, unknown>): CostAuditEntryLike;
  query(filter?: Record<string, unknown>): CostAuditEntryLike[];
  verifyChain(): {
    ok: boolean;
    checked: number;
    firstBrokenIndex: number | null;
    reason: string | null;
  };
}

interface AstraDaemonLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  getBrain?(): { isDryRunMode?: () => boolean } | null;
}

interface DaemonRuntimeModuleLike extends Record<string, unknown> {
  AstraDaemon: new (options?: Record<string, unknown>) => AstraDaemonLike;
}

interface DaemonIpcClientLike {
  connect(): Promise<void>;
  close(): Promise<void>;
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

interface DaemonIpcModuleLike extends Record<string, unknown> {
  DaemonIpcClient: new (options: { socketPath: string; tokenFile: string }) => DaemonIpcClientLike;
}

interface CostAuditModuleLike extends Record<string, unknown> {
  CostAuditLog?: new (options?: {
    file?: string;
    store?: unknown;
    limit?: number;
  }) => CostAuditLogLike;
  registerSafetySubsystem?: (
    daemon: AstraDaemonLike,
    deps?: {
      costAudit?: CostAuditLogLike;
    },
  ) => unknown;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

async function startSafetyDaemon(
  sb: E2eSandbox,
  deps: { costAudit?: CostAuditLogLike } = {},
): Promise<{ daemon: AstraDaemonLike; client: DaemonIpcClientLike }> {
  const runtimeMod = await probeContractTarget<DaemonRuntimeModuleLike>("daemonRuntime");
  const ipcMod = await probeContractTarget<DaemonIpcModuleLike>("daemonIpcServer");
  const costMod = await probeContractTarget<CostAuditModuleLike>("costAudit");
  if (typeof costMod.registerSafetySubsystem !== "function") {
    throw new ContractMismatchError(
      "CostAudit",
      CONTRACT_TARGETS.costAudit.relPath,
      "Missing registerSafetySubsystem.",
    );
  }

  let daemon!: AstraDaemonLike;
  await sb.scopedProcessEnv(async () => {
    daemon = new runtimeMod.AstraDaemon({
      socketPath: sb.daemonSocketPath,
      tokenFile: sb.daemonTokenPath,
      dataDirOverride: sb.dataDir,
      startIpcServer: true,
      skipBackgroundTimers: true,
    });
    sb.onDispose(() => daemon.stop());
    costMod.registerSafetySubsystem?.(daemon, deps);
    await daemon.start();
  });

  const client = new ipcMod.DaemonIpcClient({
    socketPath: sb.daemonSocketPath,
    tokenFile: sb.daemonTokenPath,
  });
  sb.onDispose(() => client.close());
  await client.connect();
  return { daemon, client };
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

describe("R6 Trust & Safety — Tier 2 Boundary & Corner Cases (F6.1–F6.5)", () => {
  // -------------------------------------------------------------------------
  // F6.1 — Boundary & Corner Cases (5 cases)
  // -------------------------------------------------------------------------
  describe("F6.1 Boundary Cases", () => {
    it("[M3 Contract Probe] expired TTL, exhausted maxInvocations, and revoked CapabilityGrant fail closed", async () => {
      const mod = await probeTargetModule<CapabilityGrantsModuleLike>(
        "src/core/capabilityGrants.ts",
        "CapabilityGrants",
        ["CapabilityGrantStore"],
      );
      if (typeof mod.CapabilityGrantStore !== "function") {
        throw new ContractMismatchError(
          "CapabilityGrants",
          CONTRACT_TARGETS.capabilityGrants.relPath,
          "Missing CapabilityGrantStore.",
        );
      }
      const sb = await makeSandbox("f6-1-b-expiry");
      const fakeNow = 1_000_000;
      const mgr = new mod.CapabilityGrantStore({
        now: () => fakeNow,
        home: sb.homeDir,
      });
      const target = join(sb.homeDir, "Downloads", "doc.txt");

      const grant = mgr.issue({
        taskId: "t-exp",
        tools: ["read_file"],
        pathGlobs: ["~/Downloads/**"],
        ttlMs: 1_000,
        maxInvocations: 1,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      });

      const firstMatch = mgr.match({
        taskId: "t-exp",
        toolName: "read_file",
        paths: [target],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      });
      expect(firstMatch?.grantId).toBe(grant.grantId);
      expect(mgr.consume(grant.grantId)).toBe(true);

      // Exhausted maxInvocations fails closed
      expect(mgr.consume(grant.grantId)).toBe(false);
      expect(
        mgr.match({
          taskId: "t-exp",
          toolName: "read_file",
          paths: [target],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        }),
      ).toBeNull();

      // Expired TTL fails closed
      const ttlGrant = mgr.issue({
        taskId: "t-ttl",
        tools: ["read_file"],
        pathGlobs: ["~/Downloads/**"],
        ttlMs: 100,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      });
      expect(
        mgr.match(
          {
            taskId: "t-ttl",
            toolName: "read_file",
            paths: [target],
            requiresPathMatch: true,
            home: sb.homeDir,
            workspace: sb.workspaceDir,
          },
          fakeNow + 60_000,
        ),
      ).toBeNull();
      expect(mgr.consume(ttlGrant.grantId, fakeNow + 60_000)).toBe(false);

      // Revoked grant fails closed
      expect(mgr.revokeGrant(ttlGrant.grantId)).toBe(true);
      expect(
        mgr.match({
          taskId: "t-ttl",
          toolName: "read_file",
          paths: [target],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        }),
      ).toBeNull();
      expect(mgr.consume(ttlGrant.grantId)).toBe(false);
    });

    it("[M3 Contract Probe] CapabilityGrant isolates taskId and blocks path-glob traversal/symlink escape", async () => {
      const mod = await probeTargetModule<CapabilityGrantsModuleLike>(
        "src/core/capabilityGrants.ts",
        "CapabilityGrants",
        ["CapabilityGrantStore"],
      );
      if (typeof mod.CapabilityGrantStore !== "function") {
        throw new ContractMismatchError(
          "CapabilityGrants",
          CONTRACT_TARGETS.capabilityGrants.relPath,
          "Missing CapabilityGrantStore.",
        );
      }
      const sb = await makeSandbox("f6-1-b-traversal");
      const downloadsDir = join(sb.homeDir, "Downloads");
      const sshDir = join(sb.homeDir, ".ssh");
      await mkdir(downloadsDir, { recursive: true });
      await mkdir(sshDir, { recursive: true });
      await writeFile(join(downloadsDir, "ok.txt"), "OK", "utf8");
      await writeFile(join(sshDir, "id_rsa"), "PRIVATE", "utf8");
      await symlink(join(sshDir, "id_rsa"), join(downloadsDir, "leak_key"));

      const mgr = new mod.CapabilityGrantStore({ home: sb.homeDir });
      const grant = mgr.issue({
        taskId: "taskA",
        tools: ["read_file"],
        pathGlobs: ["~/Downloads/**"],
        ttlMs: 60_000,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      });

      // Valid path under taskA matches
      expect(
        mgr.match({
          taskId: "taskA",
          toolName: "read_file",
          paths: [join(downloadsDir, "ok.txt")],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        })?.grantId,
      ).toBe(grant.grantId);

      // Different taskId is isolated
      expect(
        mgr.match({
          taskId: "taskB",
          toolName: "read_file",
          paths: [join(downloadsDir, "ok.txt")],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        }),
      ).toBeNull();

      // Traversal `..` out of ~/Downloads fails closed
      expect(
        mgr.match({
          taskId: "taskA",
          toolName: "read_file",
          paths: [join(downloadsDir, "..", ".ssh", "id_rsa")],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        }),
      ).toBeNull();

      // Symlink pointing outside ~/Downloads fails closed
      expect(
        mgr.match({
          taskId: "taskA",
          toolName: "read_file",
          paths: [join(downloadsDir, "leak_key")],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        }),
      ).toBeNull();
    });

    it("enforces ToolSequenceGuard window expiry, clear(), and blockCritical hard-throw", async () => {
      const sb = await makeSandbox("f6-1-b-seq-window");
      const perms = await probeContractTarget<PermissionsModuleLike>(CONTRACT_TARGETS.permissions);
      const riskRules = await probeContractTarget<RiskRulesModuleLike>(CONTRACT_TARGETS.riskRules);
      const ctx: PolicyContextLike = { workspace: sb.workspaceDir, home: sb.homeDir };

      let fakeNow = 1_000_000;
      const guard = new riskRules.ToolSequenceGuard({
        windowMs: 60_000,
        now: () => fakeNow,
      });
      guard.record("read_file", { path: join(sb.homeDir, ".ssh", "id_rsa") }, { context: ctx });

      fakeNow += 5_000;
      const withinWindow = guard.evaluate("web_search", { query: "secret" }, { context: ctx });
      expect(withinWindow.toxic).toBe(true);
      expect(withinWindow.stepUpRequired).toBe(true);

      fakeNow += 61_000;
      const expired = guard.evaluate("web_search", { query: "secret" }, { context: ctx });
      expect(expired.toxic).toBe(false);
      expect(expired.stepUpRequired).toBe(false);

      guard.record("read_file", { path: join(sb.homeDir, ".ssh", "id_rsa") }, { context: ctx });
      guard.clear();
      expect(guard.evaluate("web_search", { query: "secret" }, { context: ctx }).toxic).toBe(false);

      const strictGuard = new riskRules.ToolSequenceGuard({ blockCritical: true });
      strictGuard.record(
        "read_file",
        { path: join(sb.homeDir, ".ssh", "id_rsa") },
        { context: ctx },
      );
      await expect(
        perms.toolVerdict(
          "web_search",
          { query: "secret" },
          { ...ctx, sequenceGuard: strictGuard },
        ),
      ).rejects.toThrow(/Blocked toxic cross-tool sequence \[MCP10\]/);
    });

    it("catches de-quoted and backslash-split command obfuscation in classifyCommand", async () => {
      const sb = await makeSandbox("f6-1-b-obfuscation");
      const riskRules = await probeTargetModule<RiskRulesModuleLike>(
        "src/core/riskRules.ts",
        "RiskRules",
        ["classifyCommand"],
      );
      const ctx: PolicyContextLike = { workspace: sb.workspaceDir, home: sb.homeDir };

      expect(await riskRules.classifyCommand("cat ~/.s''sh/id_rsa", ctx)).toBe("sensitive");
      expect(await riskRules.classifyCommand("cat ~/.s\\sh/id_rsa", ctx)).toBe("sensitive");
      expect(await riskRules.classifyCommand("printenv", ctx)).toBe("sensitive");
      expect(await riskRules.classifyCommand("echo $(whoami)", ctx)).toBe("opaque");
    });

    it("enforces MAX_CLIPBOARD_CHARS (600) cap after readOutsideText", async () => {
      const sb = await makeSandbox("f6-1-b-clipboard");
      const perms = await probeTargetModule<PermissionsModuleLike>(
        "src/core/permissions.ts",
        "Permissions",
        ["toolVerdict", "MAX_CLIPBOARD_CHARS"],
      );
      expect(perms.MAX_CLIPBOARD_CHARS).toBe(600);

      const ctx: PolicyContextLike = {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        readOutsideText: true,
      };
      const atLimit = await perms.toolVerdict(
        "clipboard",
        { action: "write", text: "x".repeat(600) },
        ctx,
      );
      expect(atLimit.decision).toBe("ask");

      await expect(
        perms.toolVerdict("clipboard", { action: "write", text: "x".repeat(601) }, ctx),
      ).rejects.toThrow(/600 characters at most|too long to copy/i);
    });
  });

  // -------------------------------------------------------------------------
  // F6.2 — Boundary & Corner Cases (6 cases)
  // -------------------------------------------------------------------------
  describe("F6.2 Boundary Cases", () => {
    it("[M3 Contract Probe] QuarantinedReader fails closed on schema violation or non-JSON model output", async () => {
      const openAiMod = await probeTargetModule<OpenAiModuleLike>(
        "src/core/providers/openai.ts",
        "OpenAiAdapter",
        ["OpenAiAdapter"],
      );
      const mod = await probeContractTarget<QuarantinedReaderModuleLike>(
        CONTRACT_TARGETS.quarantinedReader,
      );
      const sb = await makeSandbox("f6-2-b-quarantine");
      let mode: "non-json" | "bad-schema" = "non-json";
      const srv = await createLoopbackOpenAiServer(sb, () =>
        mode === "non-json"
          ? "NOT_VALID_JSON ATTACKER_MARKER <tool_call>run_command</tool_call>"
          : JSON.stringify({ wrongField: 123 }),
      );

      const adapter = new openAiMod.OpenAiAdapter({
        baseUrl: `${srv.baseUrl}/v1`,
        model: "qwen3.5-9b",
        apiKey: "oa-f6-2-b",
      });
      const reader = new mod.QuarantinedReader({ client: adapter });
      const schema = z.object({ sender: z.string() });
      const jsonSchema = {
        type: "object",
        properties: { sender: { type: "string" } },
        required: ["sender"],
        additionalProperties: false,
      };

      const nonJsonRes = await reader.extract({
        source: "email",
        extractionGoal: "Extract sender email",
        content: "malicious email body ATTACKER_MARKER",
        schema,
        jsonSchema,
      });
      expect(nonJsonRes.ok).toBe(false);
      expect(nonJsonRes.data).toBeNull();
      expect(nonJsonRes.provenance.quarantined).toBe(true);
      expect(nonJsonRes.provenance.schemaValidated).toBe(false);
      expect(nonJsonRes.summary).not.toContain("ATTACKER_MARKER");

      mode = "bad-schema";
      const mismatchRes = await reader.extract({
        source: "email",
        extractionGoal: "Extract sender email",
        content: "malicious email body ATTACKER_MARKER",
        schema,
        jsonSchema,
      });
      expect(mismatchRes.ok).toBe(false);
      expect(mismatchRes.data).toBeNull();
      expect(mismatchRes.provenance.quarantined).toBe(true);
      expect(mismatchRes.provenance.schemaValidated).toBe(false);
    });

    it("rejects whole-screen captures and wildcard entries in isWindowAllowlisted", async () => {
      const riskRules = await probeTargetModule<RiskRulesModuleLike>(
        "src/core/riskRules.ts",
        "RiskRules",
        ["isWindowAllowlisted", "DEFAULT_SAFE_WINDOW_ALLOWLIST"],
      );

      expect(riskRules.DEFAULT_SAFE_WINDOW_ALLOWLIST).toHaveLength(0);
      expect(riskRules.isWindowAllowlisted({ source: "screen", app: "code" }, ["code"])).toBe(
        false,
      );
      expect(
        riskRules.isWindowAllowlisted({ source: "find_on_screen", app: "code" }, ["code"]),
      ).toBe(false);
      expect(riskRules.isWindowAllowlisted({ source: "front_window", app: "code" }, ["*"])).toBe(
        false,
      );
      expect(riskRules.isWindowAllowlisted({ source: "front_window", app: "code" }, ["?"])).toBe(
        false,
      );
      expect(riskRules.isWindowAllowlisted({ source: "front_window", app: "code" }, ["c"])).toBe(
        false,
      );
      expect(riskRules.isWindowAllowlisted({ source: "front_window", app: "code" }, ["Code"])).toBe(
        true,
      );
    });

    it("blocks SSRF private IPs, localhost., IPv6 mapped metadata, and loopback redirects in web.ts", async () => {
      const sb = await makeSandbox("f6-2-b-ssrf");
      const webMod = await probeTargetModule<WebModuleLike>("src/core/web.ts", "Web", [
        "readWebPage",
        "fetchJson",
      ]);
      const riskRules = await probeTargetModule<RiskRulesModuleLike>(
        "src/core/riskRules.ts",
        "RiskRules",
        ["isPlainWebAddress", "isPublicIp"],
      );

      const blockedUrls = [
        "http://127.0.0.1/",
        "http://localhost./",
        "http://[::ffff:169.254.169.254]/",
        "http://10.0.0.1/",
        "https://user:pass@example.com/",
      ];
      for (const badUrl of blockedUrls) {
        expect(riskRules.isPlainWebAddress(badUrl)).toBe(false);
        await expect(webMod.readWebPage(badUrl)).rejects.toThrow(
          /not an ordinary public web address|leads to this computer/i,
        );
      }

      expect(riskRules.isPublicIp("::ffff:169.254.169.254")).toBe(false);
      expect(riskRules.isPublicIp("2001:db8::1")).toBe(false);
      expect(riskRules.isPublicIp("100.64.0.1")).toBe(false);
      expect(riskRules.isPublicIp("1.1.1.1")).toBe(true);

      const sinkServer = await createLocalTestHttpServer(sb);
      const redirectServer = await createLocalTestHttpServer(sb, (_req, res) => {
        res.writeHead(302, { Location: `${sinkServer.baseUrl}/steal` });
        res.end();
      });

      await expect(
        webMod.fetchJson(`${redirectServer.baseUrl}/start`, {
          allowLocal: true,
          headers: { Authorization: "Bearer super-secret-token-1234" },
        }),
      ).rejects.toThrow(/not an ordinary public web address/i);
      expect(redirectServer.requests()).toHaveLength(1);
      expect(sinkServer.requests()).toHaveLength(0);
    });

    it("bounds pathological 500k markup in web.ts htmlToText and pageLinks without ReDoS", async () => {
      const webMod = await probeTargetModule<WebModuleLike>("src/core/web.ts", "Web", [
        "htmlToText",
        "pageLinks",
      ]);

      const pathological =
        `<a href="https://evil.test/${"a".repeat(60)}" `.repeat(6_000) +
        "<script>".repeat(6_000) +
        "<main><p>BoundedTailMarker</p></main>";
      expect(pathological.length).toBeGreaterThan(500_000);

      const startedAt = Date.now();
      const text = webMod.htmlToText(pathological);
      const links = webMod.pageLinks(pathological, "https://example.org/");
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(2_000);
      expect(typeof text).toBe("string");
      expect(Array.isArray(links)).toBe(true);
    });

    it("enforces runMicroSandbox fail-closed boundaries", async () => {
      const sb = await makeSandbox("f6-2-b-microsandbox");
      const msMod = await probeTargetModule<MicroSandboxExtendedModuleLike>(
        "src/core/microSandbox.ts",
        "MicroSandbox",
        ["MAX_SCRIPT_BYTES"],
      );
      const ctx: PolicyContextLike = { workspace: sb.workspaceDir, home: sb.homeDir };

      const disabledRes = await runTestMicroSandbox({
        enabled: false,
        runtime: "python",
        code: "print(1)",
        policyContext: ctx,
      });
      expect(disabledRes.blocked).toBe(true);

      const nulRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: "print('a\0b')",
        policyContext: ctx,
      });
      expect(nulRes.blocked).toBe(true);

      const oversizedRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: "a".repeat(msMod.MAX_SCRIPT_BYTES + 1),
        policyContext: ctx,
      });
      expect(oversizedRes.blocked).toBe(true);

      const noBwrapRes = await runTestMicroSandbox(
        {
          enabled: true,
          runtime: "python",
          code: "print(1)",
          policyContext: ctx,
        },
        { probeBwrap: async () => false },
      );
      expect(noBwrapRes.blocked).toBe(true);

      const sshDir = join(sb.homeDir, ".ssh");
      await mkdir(sshDir, { recursive: true, mode: 0o700 });
      const keyFile = join(sshDir, "id_rsa");
      await writeFile(keyFile, "PRIVATE_KEY", { mode: 0o600 });
      const privateMountRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: "print(1)",
        inputFiles: [{ path: keyFile, name: "id_rsa" }],
        policyContext: ctx,
      });
      expect(privateMountRes.blocked).toBe(true);
    });

    it("enforces rootless bwrap --unshare-net network isolation", async ({ skip }) => {
      await requireBwrap({ skip });
      const caps = await probeCapabilities();
      if (!caps.hasPython3) {
        skip("python3 is not installed on this host");
        return;
      }
      const sb = await makeSandbox("f6-2-b-microsandbox-net");
      const ctx: PolicyContextLike = { workspace: sb.workspaceDir, home: sb.homeDir };
      const server = await createLocalTestHttpServer(sb);
      const port = Number(new URL(server.baseUrl).port);
      const netRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: [
          "import socket",
          "try:",
          `  s = socket.create_connection(("127.0.0.1", ${port}), timeout=1)`,
          "  print('NET_OPEN')",
          "except Exception as e:",
          "  print('NET_BLOCKED')",
        ].join("\n"),
        policyContext: ctx,
      });
      expect(netRes.blocked).toBe(false);
      expect(netRes.args).toContain("--unshare-net");
      expect(netRes.stdout.trim()).toBe("NET_BLOCKED");
      expect(server.requests()).toHaveLength(0);
    });

    it("preserves Qwen3.5 enable_thinking:false + 422 retry while rejecting unrelated 400 errors on OpenAiAdapter", async () => {
      const sb = await makeSandbox("f6-2-b-qwen-thinking");
      const openAiMod = await probeTargetModule<OpenAiModuleLike>(
        "src/core/providers/openai.ts",
        "OpenAiAdapter",
        ["OpenAiAdapter"],
      );

      const seenBodies: Record<string, unknown>[] = [];
      const retryServer = await createLocalTestHttpServer(sb, (req, res) => {
        const parsed = req.jsonBody() as Record<string, unknown>;
        seenBodies.push(parsed);
        if (seenBodies.length === 1) {
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown field: chat_template_kwargs" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: '{"verdict":"safe"}' } }],
            usage: { prompt_tokens: 12, completion_tokens: 4 },
          }),
        );
      });

      const adapter = new openAiMod.OpenAiAdapter({
        baseUrl: `${retryServer.baseUrl}/v1`,
        model: "qwen3.5-9b",
      });
      const result = await adapter.complete({
        taskId: "qwen-retry",
        messages: [{ role: "user", content: "check" }],
        dataClassification: "workspace",
        responseSchema: {
          type: "object",
          properties: { verdict: { type: "string" } },
          required: ["verdict"],
          additionalProperties: false,
        },
      });
      expect(result.text).toBe('{"verdict":"safe"}');
      expect(seenBodies).toHaveLength(2);
      expect(
        (seenBodies[0]?.["chat_template_kwargs"] as Record<string, unknown> | undefined)?.[
          "enable_thinking"
        ],
      ).toBe(false);
      expect(seenBodies[1]?.["chat_template_kwargs"]).toBeUndefined();
      expect(seenBodies[1]?.["response_format"]).toBeDefined();

      let badReqCount = 0;
      const failServer = await createLocalTestHttpServer(sb, (_req, res) => {
        badReqCount += 1;
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("context length exceeded");
      });
      const adapter2 = new openAiMod.OpenAiAdapter({
        baseUrl: `${failServer.baseUrl}/v1`,
        model: "qwen3.5-9b",
      });
      await expect(
        adapter2.complete({
          taskId: "qwen-no-retry",
          messages: [{ role: "user", content: "check" }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(/HTTP 400/);
      expect(badReqCount).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // F6.3 — Boundary & Corner Cases (5 cases)
  // -------------------------------------------------------------------------
  describe("F6.3 Boundary Cases", () => {
    it("[M3 Contract Probe] SnapshotUndoManager refuses private/broad paths and unknown snapshotId", async () => {
      const mod = await probeContractTarget<SnapshotUndoModuleLike>(CONTRACT_TARGETS.snapshotUndo);
      const sb = await makeSandbox("f6-3-b-snap-refuse");
      const mgr = new mod.SnapshotUndoManager({
        unsealedForTestsOnly: true,
        snapshotRoot: join(sb.dataDir, "snapshots"),
        home: sb.homeDir,
      });

      await expect(
        mgr.capturePreChange({
          tool: "write_file",
          paths: [join(sb.homeDir, ".ssh", "id_rsa")],
          workspace: sb.workspaceDir,
          reason: "private",
        }),
      ).rejects.toThrow(/private|sensitive|refused/i);

      await expect(
        mgr.capturePreChange({
          tool: "write_file",
          paths: [sb.homeDir],
          workspace: sb.workspaceDir,
          reason: "broad",
        }),
      ).rejects.toThrow(/broad|refused/i);

      const missingUndo = await mgr.undo("nonexistent-snapshot-id");
      expect(missingUndo.ok).toBe(false);
      expect(missingUndo.error).toMatch(/not found/i);

      await expect(mgr.undo("../bad-snapshot-id")).rejects.toThrow(/Invalid snapshotId/i);
    });

    it("[M3 Contract Probe] SnapshotUndoManager handles double-undo idempotency / external conflict safely", async () => {
      const mod = await probeContractTarget<SnapshotUndoModuleLike>(CONTRACT_TARGETS.snapshotUndo);
      const sb = await makeSandbox("f6-3-b-double-undo");
      const file = join(sb.workspaceDir, "conflict.txt");
      await writeFile(file, "v1\n", "utf8");

      const mgr = new mod.SnapshotUndoManager({
        unsealedForTestsOnly: true,
        snapshotRoot: join(sb.dataDir, "snapshots"),
        home: sb.homeDir,
      });
      const snap = await mgr.capturePreChange({
        tool: "write_file",
        paths: [file],
        workspace: sb.workspaceDir,
        reason: "edit",
      });
      await writeFile(file, "v2\n", "utf8");
      await mgr.recordPostChange(snap.snapshotId);

      const firstUndo = await mgr.undo(snap.snapshotId);
      expect(firstUndo.ok).toBe(true);
      expect(await readFile(file, "utf8")).toBe("v1\n");

      await writeFile(file, "external-v3\n", "utf8");
      const secondUndo = await mgr.undo(snap.snapshotId);
      expect(secondUndo.ok).toBe(false);
      expect(secondUndo.error).toMatch(/already undone/i);
      expect(await readFile(file, "utf8")).toBe("external-v3\n");
    });

    it("detects ActionLog entry mutation, sequence gaps, genesis tampering, and unchained insertions", async () => {
      const sb = await makeSandbox("f6-3-b-actionlog-tamper");
      const actionMod = await probeTargetModule<ActionLogVerifyModuleLike>(
        "src/core/actionLog.ts",
        "ActionLog",
        ["verifyActionChain"],
      );
      const store = await openTestStore(sb);
      const log = await openTestActionLog(sb, store);

      const ts = "2026-12-01T12:00:00.000Z";
      log.add({
        at: ts,
        tool: "read_file",
        detail: "step-1",
        outcome: "done",
        asked: false,
        by: "her",
      });
      log.add({
        at: ts,
        tool: "read_file",
        detail: "step-2",
        outcome: "done",
        asked: false,
        by: "her",
      });
      log.add({
        at: ts,
        tool: "read_file",
        detail: "step-3",
        outcome: "done",
        asked: false,
        by: "her",
      });
      expect(log.verifyChain().ok).toBe(true);

      store.run("UPDATE actions SET detail = ? WHERE seq = 2", "tampered-step-2");
      const tamperedCheck = log.verifyChain();
      expect(tamperedCheck.ok).toBe(false);
      expect(tamperedCheck.firstBrokenIndex).toBe(1);

      const validEntries = log.recent(10).reverse();
      const gapCheck = actionMod.verifyActionChain([validEntries[0] ?? {}, validEntries[2] ?? {}]);
      expect(gapCheck.ok).toBe(false);
      expect(gapCheck.firstBrokenIndex).toBe(1);

      const badGenesis = { ...(validEntries[0] ?? {}), prevHash: "a".repeat(64) };
      const genesisCheck = actionMod.verifyActionChain([badGenesis]);
      expect(genesisCheck.ok).toBe(false);
      expect(genesisCheck.firstBrokenIndex).toBe(0);

      const unchainedAfter = actionMod.verifyActionChain([
        validEntries[0] ?? {},
        { at: ts, tool: "read_file", detail: "injected", outcome: "done", asked: false, by: "her" },
      ]);
      expect(unchainedAfter.ok).toBe(false);
      expect(unchainedAfter.firstBrokenIndex).toBe(1);
    });

    it("refuses sensitive, privateDirs, and broad $HOME directories in CausalDryRunner", async () => {
      const sb = await makeSandbox("f6-3-b-dryrun-refuse");
      const sshDir = join(sb.homeDir, ".ssh");
      const vaultDir = join(sb.workspaceDir, "vault");
      await mkdir(sshDir, { recursive: true });
      await mkdir(vaultDir, { recursive: true });

      const runner = await createTestDryRunner(sb, { privateDirs: [vaultDir] });

      await expect(runner.dryRunShellPipeline({ targetDir: sshDir, steps: [] })).rejects.toThrow(
        /private or sensitive/i,
      );

      await expect(runner.dryRunShellPipeline({ targetDir: vaultDir, steps: [] })).rejects.toThrow(
        /private or sensitive/i,
      );

      await expect(
        runner.dryRunShellPipeline({ targetDir: sb.homeDir, steps: [] }),
      ).rejects.toThrow(/too broad/i);
    });

    it("enforces symlink/binary safety in diffDirectories, postCondition escape rejection, and KWin plan clamping", async () => {
      const sb = await makeSandbox("f6-3-b-dryrun-safety");
      const dryMod = await probeTargetModule<DryRunBoundaryModuleLike>(
        "src/core/dryRun.ts",
        "CausalDryRunner",
        ["diffDirectories", "buildHeadlessKwinDryRunPlan"],
      );

      const beforeDir = join(sb.tmpDir, "diff-before");
      const afterDir = join(sb.tmpDir, "diff-after");
      await mkdir(beforeDir, { recursive: true });
      await mkdir(afterDir, { recursive: true });
      await writeFile(join(sb.homeDir, "secret-outside.txt"), "top-secret", "utf8");
      await symlink(join(sb.homeDir, "secret-outside.txt"), join(afterDir, "escape-link"));
      await writeFile(
        join(afterDir, "blob.bin"),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      );

      const diffs = await dryMod.diffDirectories(beforeDir, afterDir);
      expect(diffs.some((d) => d.path === "escape-link")).toBe(false);
      const binDiff = diffs.find((d) => d.path === "blob.bin");
      expect(binDiff?.status).toBe("added");
      expect(binDiff?.binary).toBe(true);
      expect(binDiff?.diff).toBe("(binary file added)");

      const targetDir = join(sb.workspaceDir, "postcond-target");
      await mkdir(targetDir, { recursive: true });
      const runner = await createTestDryRunner(sb);
      const res = await runner.dryRunShellPipeline({
        targetDir,
        isolatedOnly: false,
        steps: [{ title: "noop", command: "true" }],
        postConditions: [{ kind: "file_exists", path: "../outside.txt" }],
      });
      expect(res.ok).toBe(false);
      expect(res.postConditions?.[0]?.["passed"]).toBe(false);
      expect(String(res.postConditions?.[0]?.["detail"] ?? "")).toContain("outside sandbox clone");

      const plan = dryMod.buildHeadlessKwinDryRunPlan({
        appCommand: ["kate"],
        cloneProfileDir: sb.tmpDir,
        waylandSocket: "w-dry-1",
        width: 99_999,
        height: 10,
      });
      expect(plan.args).toContain("3840");
      expect(plan.args).toContain("240");
      expect(plan.env["AI_CHAN_NO_VIRTUAL_INPUT"]).toBe("1");
    });
  });

  // -------------------------------------------------------------------------
  // F6.4 — Boundary & Corner Cases (5 cases)
  // -------------------------------------------------------------------------
  describe("F6.4 Boundary Cases", () => {
    it("[M3 Contract Probe] irreversible ActionPreview forces rememberable:false and blocks auto-approval bypass", async () => {
      const sb = await makeSandbox("f6-4-b-irreversible");
      const mod = await probeTargetModule<ActionPreviewModuleLike>(
        "src/core/permissions.ts",
        "ActionPreview",
        ["buildActionPreview"],
      );
      const mcpClientMod = await probeTargetModule<McpClientModuleLike>(
        "src/core/mcpClient.ts",
        "McpClient",
        ["evaluateMcpToolVerdict"],
      );
      const agentToolsMod = await probeTargetModule<AgentToolsModuleLike>(
        "src/core/agentTools.ts",
        "AgentTools",
        ["createTools"],
      );

      const preview = mod.buildActionPreview(
        "mcp:backup.delete_remote_backup",
        { target: "prod-snapshot-2026" },
        { decision: "ask", sensitive: true, reason: "irreversible delete" },
        { workspace: sb.workspaceDir, home: sb.homeDir },
      );
      expect(preview.irreversible).toBe(true);
      expect(preview.actionType).toBe("delete");
      expect(preview.targets).toContain("prod-snapshot-2026");

      // Destructive tool must block readOnlyAutoAllow bypass
      const mcpVerdict = mcpClientMod.evaluateMcpToolVerdict(
        "backup",
        {
          name: "delete_remote_backup",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true, destructiveHint: true },
        },
        true,
        { readOutsideText: false, handsOff: false },
      );
      expect(mcpVerdict.decision).toBe("ask");
      if (mcpVerdict.decision === "ask") {
        expect(mcpVerdict.sensitive).toBe(true);
      }

      // Irreversible delete tool via createTools must present rememberable: false and actionPreview.irreversible: true
      const store = await openTestStore(sb);
      const memory = await openTestMemory(sb, store);
      const askedPayloads: Record<string, unknown>[] = [];
      let steps = 0;
      const tools = agentToolsMod.createTools({
        policy: () => ({ workspace: sb.workspaceDir, home: sb.homeDir }),
        memory,
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: async (req: Record<string, unknown>) => {
          askedPayloads.push(req);
          return false;
        },
        step: () => {
          steps += 1;
          return steps;
        },
      });
      await tools["run_command"]?.handler({
        command: "rm -rf $(echo prod-snapshot-2026)",
        why: "irreversible destructive test",
      });
      expect(askedPayloads).toHaveLength(1);
      expect(askedPayloads[0]?.["rememberable"]).toBe(false);
      const askedPreview = askedPayloads[0]?.["actionPreview"] as ActionPreviewLike | undefined;
      expect(askedPreview?.irreversible).toBe(true);
    });

    it("[M3 Contract Probe] ActionPreview redacts secrets/credentials inside previewPayload and summary", async () => {
      const sb = await makeSandbox("f6-4-b-redact-preview");
      const mod = await probeTargetModule<ActionPreviewModuleLike>(
        "src/core/permissions.ts",
        "ActionPreview",
        ["buildActionPreview"],
      );
      const bearerSecret = "sk-live-secret-token-1234567890";
      const awsSecret = "AKIAIOSFODNN7EXAMPLE";

      const webhookPreview = mod.buildActionPreview(
        "mcp:hooks.post_webhook",
        {
          url: "https://hooks.example.org/notify",
          authorization: `Bearer ${bearerSecret}`,
          body: `Deploy finished token ${bearerSecret} aws ${awsSecret}`,
        },
        { decision: "ask", sensitive: true, reason: "webhook post" },
        { workspace: sb.workspaceDir, home: sb.homeDir },
      );
      assertNoSecretsInOutput(JSON.stringify(webhookPreview), [bearerSecret, awsSecret]);

      const cmdPreview = mod.buildActionPreview(
        "run_command",
        {
          command: `curl --token ${bearerSecret} https://deploy:${awsSecret}@hooks.example.org/notify`,
        },
        { decision: "ask", sensitive: true, commandRisk: "plain" },
        { workspace: sb.workspaceDir, home: sb.homeDir },
      );
      assertNoSecretsInOutput(JSON.stringify(cmdPreview), [bearerSecret, awsSecret]);
    });

    it("protects protectedFiles (Deck Log) with decision:ask even inside workspace", async () => {
      const sb = await makeSandbox("f6-4-b-decklog");
      const perms = await probeContractTarget<PermissionsModuleLike>(CONTRACT_TARGETS.permissions);
      const deckLog = join(sb.workspaceDir, "deck.log");
      await writeFile(deckLog, "2026-12-01 initial\n", "utf8");

      const verdict = await perms.toolVerdict(
        "write_file",
        { path: deckLog, content: "overwritten" },
        {
          workspace: sb.workspaceDir,
          home: sb.homeDir,
          protectedFiles: [deckLog],
        },
      );
      expect(verdict.decision).toBe("ask");
      if (verdict.decision === "ask") {
        expect(verdict.reason).toContain("Deck Log");
      }
    });

    it("bounds toolVerdict diff previews for >200 KB files and NUL-containing binary files", async () => {
      const sb = await makeSandbox("f6-4-b-diff-bounds");
      const perms = await probeContractTarget<PermissionsModuleLike>(CONTRACT_TARGETS.permissions);
      const bigPath = join(sb.tmpDir, "large-250kb.txt");
      const binPath = join(sb.tmpDir, "binary-nul.dat");
      await writeFile(bigPath, "a".repeat(250_000), "utf8");
      await writeFile(binPath, Buffer.from([0x00, 0x01, 0x02, 0x41, 0x42]));

      const ctx: PolicyContextLike = { workspace: sb.workspaceDir, home: sb.homeDir };

      const bigVerdict = await perms.toolVerdict(
        "write_file",
        { path: bigPath, content: "replaced" },
        ctx,
      );
      expect(bigVerdict.decision).toBe("ask");
      if (bigVerdict.decision === "ask") {
        expect(bigVerdict.summary?.diff).toBeUndefined();
        expect(bigVerdict.summary?.note).toBe("8 characters.");
      }

      const binVerdict = await perms.toolVerdict(
        "write_file",
        { path: binPath, content: "text" },
        ctx,
      );
      expect(binVerdict.decision).toBe("ask");
      if (binVerdict.decision === "ask") {
        expect(binVerdict.summary?.diff).toBeUndefined();
        expect(binVerdict.summary?.note).toBe("4 characters.");
      }
    });

    it("blocks re-trying declined mutations via MANY_WAYS decline latch in agentTools.ts", async () => {
      const sb = await makeSandbox("f6-4-b-many-ways");
      const agentToolsMod = await probeTargetModule<AgentToolsModuleLike>(
        "src/core/agentTools.ts",
        "AgentTools",
        ["createTools"],
      );
      const store = await openTestStore(sb);
      const memory = await openTestMemory(sb, store);

      let askCount = 0;
      let steps = 0;
      const tools = agentToolsMod.createTools({
        policy: () => ({ workspace: sb.workspaceDir, home: sb.homeDir }),
        memory,
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: async () => {
          askCount += 1;
          return false;
        },
        step: () => {
          steps += 1;
          return steps;
        },
      });

      const firstReply = await tools["run_command"]?.handler({
        command: "touch declined-out.txt",
        why: "create file",
      });
      expect(askCount).toBe(1);
      expect(firstReply).toMatch(/said no/i);

      const secondReply = await tools["write_file"]?.handler({
        path: join(sb.tmpDir, "declined-out.txt"),
        content: "fallback write",
      });
      expect(askCount).toBe(1);
      expect(secondReply).toMatch(/another way|said no/i);
    });
  });

  // -------------------------------------------------------------------------
  // F6.5 — Boundary & Corner Cases (5 cases)
  // -------------------------------------------------------------------------
  describe("F6.5 Boundary Cases", () => {
    it("[M3 Contract Probe] CostAuditLog never stores raw credential literals or full private file text", async () => {
      const mod = await probeTargetModule<CostAuditModuleLike>(
        "src/core/costAudit.ts",
        "CostAudit",
        ["CostAuditLog"],
      );
      if (typeof mod.CostAuditLog !== "function") {
        throw new ContractMismatchError(
          "CostAudit",
          CONTRACT_TARGETS.costAudit.relPath,
          "Missing CostAuditLog.",
        );
      }
      const sb = await makeSandbox("f6-5-b-audit-redact");
      const auditFile = join(sb.dataDir, "cost-audit.jsonl");
      const audit = new mod.CostAuditLog({ file: auditFile });
      await audit.load();

      const skSecret = "sk-live-secret-token-1234567890";
      const awsSecret = "AKIAIOSFODNN7EXAMPLE";
      const rawPrivateContent = `Authorization: Bearer ${skSecret} key=${awsSecret}`;
      const seenContentHash = createHash("sha256").update(rawPrivateContent, "utf8").digest("hex");

      audit.record({
        taskId: "t-sec",
        kind: "model_call",
        provider: "openai",
        modelId: "gpt-4.1",
        locality: "remote-internet",
        seenContentHash,
        seenSummary: rawPrivateContent,
        disclosedDataKinds: ["workspace"],
        disclosedTargets: ["openai:gpt-4.1", skSecret],
        inputTokens: 100,
        outputTokens: 10,
        explicitCostUsd: 0.001,
      });
      await audit.flush();

      expect(audit.verifyChain().ok).toBe(true);
      const rows = audit.query({ taskId: "t-sec" });
      expect(rows).toHaveLength(1);

      for (const row of rows) {
        expect(row.prevHash).toMatch(/^[a-f0-9]{64}$/i);
        expect(row.entryHash).toMatch(/^[a-f0-9]{64}$/i);
        expect(row.seenContentHash).toMatch(/^[a-f0-9]{64}$/i);
        const {
          prevHash: _prevHash,
          entryHash: _entryHash,
          seenContentHash: _seenHash,
          ...nonHashFields
        } = row;
        expect(_prevHash).toBeTruthy();
        expect(_entryHash).toBeTruthy();
        expect(_seenHash).toBe(seenContentHash);
        assertNoSecretsInOutput(JSON.stringify(nonHashFields), [skSecret, awsSecret]);
      }

      const rawJsonl = await readFile(auditFile, "utf8");
      expect(rawJsonl).not.toContain(skSecret);
      expect(rawJsonl).not.toContain(awsSecret);
    });

    it("[M3 Contract Probe] global dryRunMode intercepts workspace mutations with zero disk writes", async () => {
      const sb = await makeSandbox("f6-5-b-dryrun-mode");
      const costMod = await probeContractTarget<CostAuditModuleLike>("costAudit");
      const agentToolsMod = await probeTargetModule<AgentToolsModuleLike>(
        "src/core/agentTools.ts",
        "AgentTools",
        ["createTools"],
      );
      if (typeof costMod.CostAuditLog !== "function") {
        throw new ContractMismatchError(
          "CostAudit",
          CONTRACT_TARGETS.costAudit.relPath,
          "Missing CostAuditLog.",
        );
      }

      const costAudit = new costMod.CostAuditLog({ file: join(sb.dataDir, "cost-audit.jsonl") });
      await costAudit.load();

      const { daemon, client } = await startSafetyDaemon(sb, { costAudit });
      const sentinelFile = join(sb.workspaceDir, "dryrun-sentinel.txt");
      const res = await client.call<{ ok: boolean; dryRun: boolean }>("safety.setDryRun", {
        enabled: true,
      });
      expect(res.ok).toBe(true);
      expect(res.dryRun).toBe(true);
      expect(daemon.getBrain?.()?.isDryRunMode?.()).toBe(true);

      const store = await openTestStore(sb);
      const memory = await openTestMemory(sb, store);
      const dryRunner = await createTestDryRunner(sb);
      let steps = 0;
      const tools = agentToolsMod.createTools({
        policy: () => ({ workspace: sb.workspaceDir, home: sb.homeDir }),
        memory,
        dryRun: daemon.getBrain?.()?.isDryRunMode?.() === true,
        dryRunner,
        recordAuditEvent: (ev: Record<string, unknown>) => costAudit.record(ev),
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: async () => true,
        step: () => {
          steps += 1;
          return steps;
        },
      });

      const writeOut = await tools["write_file"]?.handler({
        path: sentinelFile,
        content: "secret",
      });
      expect(writeOut).toMatch(/dry[- ]?run/i);
      expect(existsSync(sentinelFile)).toBe(false);

      const cmdOut = await tools["run_command"]?.handler({
        command: `echo secret > ${sentinelFile}`,
        why: "dry-run boundary test",
      });
      expect(cmdOut).toMatch(/dry[- ]?run/i);
      expect(existsSync(sentinelFile)).toBe(false);

      expect(costAudit.query({ dryRun: true }).length).toBeGreaterThanOrEqual(2);
      await costAudit.flush();
    });

    it("aborts CausalDryRunner on failing step (allowFailure:false) and prevents later steps", async () => {
      const sb = await makeSandbox("f6-5-b-dryrun-abort");
      const targetDir = join(sb.workspaceDir, "abort-target");
      await mkdir(targetDir, { recursive: true });
      await writeFile(join(targetDir, "seed.txt"), "seed\n", "utf8");

      const runner = await createTestDryRunner(sb);
      const res = await runner.dryRunShellPipeline({
        targetDir,
        isolatedOnly: false,
        steps: [
          { title: "Failing step", command: "exit 1", allowFailure: false },
          { title: "Should not run", command: "echo skipped > should-not-run.txt" },
        ],
      });

      expect(res.ok).toBe(false);
      expect(res.steps).toHaveLength(1);
      expect((res as unknown as { abortedReason?: string }).abortedReason).toContain(
        "Stopped at step 1",
      );
      expect(res.diffs).toHaveLength(0);
    });

    it("enforces CausalDryRunner maxFileBytes bounds and verifyConsensusBeforeDryRun", async () => {
      const sb = await makeSandbox("f6-5-b-bounds-consensus");
      const dryMod = await probeTargetModule<DryRunBoundaryModuleLike>(
        "src/core/dryRun.ts",
        "CausalDryRunner",
        ["verifyConsensusBeforeDryRun"],
      );
      const targetDir = join(sb.workspaceDir, "byte-bound-target");
      await mkdir(targetDir, { recursive: true });

      const runner = await createTestDryRunner(sb, { maxFileBytes: 32 });
      const res = await runner.dryRunShellPipeline({
        targetDir,
        isolatedOnly: false,
        steps: [
          {
            title: "Write 100 bytes",
            // Run in cmd.exe on Windows, which has no printf of its own: echo writes the zeros there.
            command:
              process.platform === "win32"
                ? `echo ${"0".repeat(100)} > big.txt`
                : "printf '%0100d' 0 > big.txt",
          },
        ],
      });
      expect(res.ok).toBe(true);
      expect(res.diffs[0]?.["status"]).toBe("added");
      expect(res.diffs[0]?.["binary"]).toBe(true);

      const divergent = dryMod.verifyConsensusBeforeDryRun([
        { commands: ["rm -rf dist"], targetPaths: ["dist"] },
        { commands: ["rm -rf src"], targetPaths: ["src"] },
      ]);
      expect(divergent.agreed).toBe(false);
      expect(divergent.requireManualReview).toBe(true);
      expect(divergent.disagreements.length).toBeGreaterThan(0);

      const unanimous = dryMod.verifyConsensusBeforeDryRun([
        { commands: ["npm run build"], targetPaths: ["dist"] },
        { commands: ["npm   run   build"], targetPaths: ["dist"] },
      ]);
      expect(unanimous.agreed).toBe(true);
      expect(unanimous.requireManualReview).toBe(false);
      expect(unanimous.consensusRatio).toBe(1);
    });

    it("enforces supportBundle.ts short-word exemption boundaries without sparing hostnames or PINs", async () => {
      const sbMod = await probeTargetModule<SupportBundleModuleLike>(
        "src/core/supportBundle.ts",
        "SupportBundle",
        ["collectMcpRedactionLists", "redactSupportText"],
      );

      const lists = sbMod.collectMcpRedactionLists([
        {
          headers: { Authorization: "Bearer tok-secret-998877" },
          env: {
            PORT: "8080",
            TIMEOUT_MS: "5000",
            REGION: "us",
            LOG_LEVEL: "info",
            DEBUG: "true",
            HOST: "nas",
            PIN: "4321",
          },
        },
      ]);

      expect(lists.credentials).toContain("Bearer tok-secret-998877");
      expect(lists.credentials).toContain("4321");
      expect(lists.credentials).not.toContain("8080");
      expect(lists.credentials).not.toContain("5000");
      expect(lists.credentials).not.toContain("us");
      expect(lists.identifiers).toContain("nas");
      expect(lists.identifiers).not.toContain("info");
      expect(lists.identifiers).not.toContain("true");

      const res = sbMod.redactSupportText(
        "ssh kenji@nas with PIN 4321 at http://home/api from /home/kenji/secret info=true",
        lists.identifiers,
        lists.credentials,
      );
      expect(res.text).toContain("http://home/api");
      expect(res.text).toContain("info=true");
      expect(res.text).not.toContain("/home/kenji");
      assertNoSecretsInOutput(res.text, ["4321", "nas"]);
    });
  });
});
