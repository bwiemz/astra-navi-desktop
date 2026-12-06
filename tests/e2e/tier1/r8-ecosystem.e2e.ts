import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  ContractMismatchError,
  REPO_ROOT,
  assertMcpToolPrefix,
  assertNoSecretsInOutput,
  assertSanitizedOutboundPayload,
  createE2eSandbox,
  createLoopbackHttpMcpServer,
  createMcpHttpClient,
  createMcpStdioClient,
  createTestMcpHub,
  openSseStream,
  openTestMemory,
  probeCapabilities,
  requireBwrap,
  probeContractTarget,
  probeTargetModule,
  requestLocalApi,
  runTestMicroSandbox,
  type E2eSandbox,
  type McpHubLike,
  type MemoryStoreLike,
} from "../harness.ts";

interface MockMcpModuleLike extends Record<string, unknown> {
  prepareMockMcpServers: (
    dir: string,
    kinds?: readonly ("filesystem" | "github")[],
  ) => Promise<Record<string, unknown>[]>;
}

interface McpToolsModuleLike extends Record<string, unknown> {
  createMcpTools: (
    host: RecorderToolHost,
    hub: McpHubLike,
  ) => Record<
    string,
    {
      description: string;
      params: Record<string, unknown>;
      handler: (input: Record<string, unknown>) => Promise<string>;
    }
  >;
  normalizeMcpParamsSchema: (raw?: Record<string, unknown>) => {
    type: "object";
    properties: Record<string, unknown>;
    required?: readonly string[];
    description?: string;
  };
  stripNullOptionalArgs: (
    args: Record<string, unknown>,
    rawSchema?: Record<string, unknown>,
  ) => Record<string, unknown>;
}

interface ToolRouterModuleLike extends Record<string, unknown> {
  ToolRouter: new (embedder: null) => {
    route(
      message: string,
      options: {
        available: readonly string[];
        toolDescriptions?: Readonly<Record<string, string>>;
        readOnlyMcpTools?: ReadonlySet<string>;
      },
    ): Promise<{ offered: string[]; why: Record<string, string> }>;
  };
}

interface A2aCardLike extends Record<string, unknown> {
  protocolVersion: string;
  name: string;
  description: string;
  url: string;
  version: string;
  skills: { id: string; name: string; readOnly: boolean }[];
  privacyPolicy: {
    lanOnly: boolean;
    sharesCredentials: boolean;
    sharesPrivateMemory: boolean;
    sharesScreenCaptures: boolean;
  };
}

interface A2aTaskRecordLike extends Record<string, unknown> {
  id: string;
  skillId: string;
  state: string;
  outputText?: string;
  outputData?: Record<string, unknown>;
  error?: string;
}

interface A2aBrokerLike {
  enabled: boolean;
  card: A2aCardLike;
  submitTask(request: Record<string, unknown>): Promise<A2aTaskRecordLike>;
  getTask(id: string): A2aTaskRecordLike | null;
}

interface A2aLanServerLike {
  url: string;
  port: number;
  close(): Promise<void>;
}

interface A2aModuleLike extends Record<string, unknown> {
  A2A_PROTOCOL_VERSION: string;
  A2A_WELL_KNOWN_PATH: string;
  buildAstraAgentCard: (options: {
    url: string;
    authSchemes?: readonly ("mTLS" | "Bearer")[];
  }) => A2aCardLike;
  validateA2aAgentCard: (
    raw: unknown,
  ) => { ok: true; card: A2aCardLike } | { ok: false; errors: string[] };
  A2aTaskBroker: new (options: {
    enabled?: boolean;
    card: A2aCardLike;
    handlers?: Record<
      string,
      (input: { taskId: string; text: string; metadata: Record<string, unknown> }) => Promise<{
        text?: string;
        data?: Record<string, unknown>;
      }>
    >;
    maxDelegationDepth?: number;
  }) => A2aBrokerLike;
  startA2aLanServer: (options: {
    host?: string;
    port?: number;
    broker: A2aBrokerLike;
    bearerToken?: string;
  }) => Promise<A2aLanServerLike>;
  fetchPeerAgentCard: (
    peerBaseUrl: string,
  ) => Promise<{ ok: true; card: A2aCardLike } | { ok: false; errors: string[] }>;
  delegateA2aTask: (
    peerCard: A2aCardLike,
    task: { id?: string; skillId: string; text: string; metadata?: Record<string, unknown> },
    options?: { bearerToken?: string },
  ) => Promise<A2aTaskRecordLike>;
}

interface PluginToolSpecLike {
  name: string;
  description: string;
  requiredScope: string;
  readOnly?: boolean;
  endpointHost?: string;
}

interface PluginManifestLike extends Record<string, unknown> {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  entry: string;
  permissions: string[];
  tools?: PluginToolSpecLike[];
  evalCases?: Record<string, unknown>[];
  sha256: string;
}

interface PluginRegistryLike {
  enabled: boolean;
  register(options: {
    manifest: unknown;
    signature: string;
    entryBytes: Uint8Array;
    evalContext?: Record<string, unknown>;
    approvedByUser?: boolean;
  }): Promise<{ ok: boolean; reason?: string }>;
  isPluginApproved(pluginId: string): boolean;
  listApprovedDeclaredTools(): { pluginId: string; spec: PluginToolSpecLike }[];
  authorizeToolCall(
    pluginId: string,
    requiredScope: string,
    toolName: string,
    input: unknown,
    context: Record<string, unknown>,
  ): Promise<{ allowed: boolean; verdict: { decision: string } | null; reason?: string }>;
}

interface PluginSdkModuleLike extends Record<string, unknown> {
  signPluginManifest: (manifest: PluginManifestLike, privateKeyPem: string) => string;
  runPluginBundledEvals: (
    manifest: PluginManifestLike,
    baseContext: Record<string, unknown>,
  ) => Promise<{ ok: boolean; passed: number; total: number; failures: string[] }>;
  verifyPluginBundle: (options: {
    manifest: unknown;
    signature: string;
    entryBytes: Uint8Array;
    trustedPublicKeysPem: readonly string[];
    evalContext?: Record<string, unknown>;
  }) => Promise<{ ok: boolean; manifest?: PluginManifestLike; reason?: string }>;
  PluginRegistry: new (options?: {
    enabled?: boolean;
    trustedPublicKeysPem?: readonly string[];
  }) => PluginRegistryLike;
}

interface AgentToolsModuleLike extends Record<string, unknown> {
  /** The key a plugin action's executor is kept under: its plugin and its tool. */
  pluginExecutorKey: (pluginId: string, toolName: string) => string;
  createPluginTools: (
    host: RecorderToolHost,
    registry: PluginRegistryLike,
    executors: ReadonlyMap<
      string,
      (toolName: string, input: Record<string, unknown>) => Promise<string>
    >,
  ) => Record<string, { handler: (input: Record<string, unknown>) => Promise<string> }>;
}

interface SupportBundleModuleLike extends Record<string, unknown> {
  collectMcpRedactionLists: (
    servers: readonly { headers?: Record<string, string>; env?: Record<string, string> }[],
  ) => { credentials: string[]; identifiers: string[] };
  buildRedactedSupportBundle: (input: Record<string, unknown>) => {
    schemaVersion: number;
    redactionsApplied: number;
    recentErrors: string[];
  };
  formatSupportBundleJson: (bundle: Record<string, unknown>) => string;
}

interface RecorderToolHost {
  policy(): {
    workspace: string;
    home: string;
    readOutsideText: boolean;
    mcpPolicy?: (
      toolName: string,
      input: unknown,
    ) => { decision: string; sensitive: boolean; rememberable?: boolean; reason: string };
  };
  memory: MemoryStoreLike;
  learnAddresses(urls: string[]): void;
  noteOutsideText(): void;
  noteChange(): void;
  signal(): AbortSignal | undefined;
  activity(label: string): void;
  ran(toolName: string): void;
  ask(request: { title: string; detail: string; sensitive: boolean }): Promise<boolean>;
  step(): number;
}

function createRecorderHost(
  sb: E2eSandbox,
  memory: MemoryStoreLike,
  options: {
    askResponses?: readonly boolean[];
    initialOutsideText?: boolean;
    mcpHub?: McpHubLike;
  } = {},
): {
  host: RecorderToolHost;
  asks: { title: string; detail: string; sensitive: boolean }[];
  ranTools: string[];
  outsideTextCount: () => number;
} {
  let readOutsideText = options.initialOutsideText === true;
  let outsideCount = 0;
  let stepCount = 0;
  let askIdx = 0;
  const asks: { title: string; detail: string; sensitive: boolean }[] = [];
  const ranTools: string[] = [];
  const hub = options.mcpHub;

  const host: RecorderToolHost = {
    policy: () => ({
      workspace: sb.workspaceDir,
      home: sb.homeDir,
      readOutsideText,
      ...(hub
        ? {
            mcpPolicy: (toolName: string, input: unknown) => {
              const verdict = hub.verdictForTool(
                toolName,
                {
                  workspace: sb.workspaceDir,
                  home: sb.homeDir,
                  readOutsideText,
                },
                typeof input === "object" && input !== null && !Array.isArray(input)
                  ? (input as Record<string, unknown>)
                  : undefined,
              );
              return {
                decision: verdict.decision,
                sensitive: verdict.sensitive,
                ...(verdict.rememberable !== undefined
                  ? { rememberable: verdict.rememberable }
                  : {}),
                reason: verdict.reason,
              };
            },
          }
        : {}),
    }),
    memory,
    learnAddresses: () => undefined,
    noteOutsideText: () => {
      outsideCount += 1;
      readOutsideText = true;
    },
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: (toolName) => {
      ranTools.push(toolName);
    },
    ask: async (req) => {
      asks.push(req);
      const reply = options.askResponses?.[askIdx] ?? false;
      askIdx += 1;
      return reply;
    },
    step: () => {
      stepCount += 1;
      return stepCount;
    },
  };

  return {
    host,
    asks,
    ranTools,
    outsideTextCount: () => outsideCount,
  };
}

interface CapabilityGrantRecordLike {
  readonly grantId: string;
  readonly taskId: string;
  readonly expiresAt: number;
  readonly maxInvocations: number;
  readonly remainingInvocations: number;
  readonly revoked: boolean;
}

interface CapabilityGrantStoreLike {
  issue(spec: {
    taskId: string;
    tools: readonly string[];
    pathGlobs?: readonly string[];
    mcpTools?: readonly string[];
    ttlMs?: number;
    expiresAt?: number;
    maxInvocations?: number;
    reason?: string;
    allowUnderReadOutsideText?: boolean;
  }): CapabilityGrantRecordLike;
  match(query: {
    taskId: string;
    toolName: string;
    paths?: readonly string[];
    requiresPathMatch?: boolean;
    readOutsideText?: boolean;
    now?: number;
  }): CapabilityGrantRecordLike | null;
  consume(grantId: string, now?: number): boolean;
  revokeGrant(grantId: string): boolean;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: {
    now?: () => number;
    home?: string;
  }) => CapabilityGrantStoreLike;
}

interface McpServerInstanceLike {
  readonly baseUrl?: string;
  readonly url?: string;
  start?(): Promise<void>;
  serveStdio?(): Promise<void>;
  startStdio?(): Promise<void>;
  close?(): Promise<void>;
  stop?(): Promise<void>;
}

interface McpServerModuleLike extends Record<string, unknown> {
  McpServer?: new (options: Record<string, unknown>) => McpServerInstanceLike;
  createMcpServer?: (options: Record<string, unknown>) => Promise<McpServerInstanceLike>;
}

interface A2aPolicyDecisionLike {
  readonly allowed: boolean;
  readonly reason: string;
  readonly trustTier?: string;
  readonly filteredPayload?: Record<string, unknown>;
  readonly sanitizedPayload?: Record<string, unknown>;
  readonly disclosedFields?: readonly string[];
  readonly deniedFields?: readonly string[];
}

interface A2aPolicyEngineLike {
  evaluate(request: {
    peerId: string;
    direction?: "outbound" | "inbound";
    skillId: string;
    payload: Record<string, unknown>;
    sourcePaths?: readonly string[];
  }): Promise<A2aPolicyDecisionLike> | A2aPolicyDecisionLike;
}

interface A2aPolicyModuleLike extends Record<string, unknown> {
  A2aPolicyEngine?: new (options?: Record<string, unknown>) => A2aPolicyEngineLike;
}

interface A2aTransportSendResultLike {
  readonly ok: boolean;
  readonly status?: number;
  readonly senderId?: string;
  readonly response?: Record<string, unknown>;
  readonly error?: string;
}

interface A2aTransportLike {
  readonly url?: string;
  start(): Promise<unknown>;
  close?(): Promise<void>;
  stop?(): Promise<void>;
  send(
    targetUrl: string,
    message: {
      targetPeerId?: string;
      skillId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<A2aTransportSendResultLike>;
}

interface A2aTransportModuleLike extends Record<string, unknown> {
  A2aTransport?: new (options: Record<string, unknown>) => A2aTransportLike;
}

interface PluginSandboxResultLike {
  readonly ok: boolean;
  readonly blocked?: boolean;
  readonly timedOut?: boolean;
  readonly isolated?: boolean;
  readonly sandboxBackend?: string;
  readonly result?: unknown;
  readonly output?: unknown;
  readonly reason?: string;
  readonly error?: string;
}

interface PluginSandboxLike {
  execute(request: {
    manifest: Record<string, unknown>;
    signature: string;
    entryBytes: Uint8Array;
    entryPath?: string;
    action?: string;
    input?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<PluginSandboxResultLike>;
  dispose?(): Promise<void>;
  close?(): Promise<void>;
}

interface PluginSandboxModuleLike extends Record<string, unknown> {
  PluginSandbox?: new (options: Record<string, unknown>) => PluginSandboxLike;
}

interface LocalApiServerLike {
  readonly baseUrl?: string;
  readonly url?: string;
  start(): Promise<void>;
  stop?(): Promise<void>;
  close?(): Promise<void>;
  emitEvent?(eventName: string, data: Record<string, unknown>): void;
  publish?(eventName: string, data: Record<string, unknown>): void;
}

interface LocalApiServerModuleLike extends Record<string, unknown> {
  LocalApiServer?: new (options: Record<string, unknown>) => LocalApiServerLike;
}

function assertMcpServerExports(
  mod: McpServerModuleLike,
): NonNullable<McpServerModuleLike["McpServer"]> {
  if (typeof mod.McpServer !== "function") {
    throw new ContractMismatchError(
      "McpServer",
      CONTRACT_TARGETS.mcpServer.relPath,
      "Expected McpServer constructor export.",
    );
  }
  const proto = mod.McpServer.prototype as Record<string, unknown> | undefined;
  const hasLifecycle =
    typeof proto?.["serveStdio"] === "function" ||
    typeof proto?.["startStdio"] === "function" ||
    typeof proto?.["start"] === "function" ||
    typeof mod.createMcpServer === "function";
  if (!hasLifecycle) {
    throw new ContractMismatchError(
      "McpServer",
      CONTRACT_TARGETS.mcpServer.relPath,
      "Expected McpServer to implement serveStdio()/startStdio()/start() lifecycle methods.",
    );
  }
  return mod.McpServer;
}

async function launchTestMcpHttpServer(
  sb: E2eSandbox,
  mod: McpServerModuleLike,
  options: Record<string, unknown>,
): Promise<{ server: McpServerInstanceLike; baseUrl: string }> {
  const Ctor = assertMcpServerExports(mod);
  const server =
    typeof mod.createMcpServer === "function"
      ? await mod.createMcpServer({ host: "127.0.0.1", port: 0, transport: "http", ...options })
      : new Ctor({ host: "127.0.0.1", port: 0, transport: "http", ...options });
  sb.onDispose(async () => {
    if (typeof server.close === "function") await server.close();
    else if (typeof server.stop === "function") await server.stop();
  });
  if (!server.baseUrl && !server.url && typeof server.start === "function") {
    await server.start();
  }
  const baseUrl = server.baseUrl ?? server.url ?? "";
  if (!/^https?:\/\/127\.0\.0\.1:\d+/i.test(baseUrl)) {
    throw new ContractMismatchError(
      "McpServer",
      CONTRACT_TARGETS.mcpServer.relPath,
      `Expected McpServer to listen on loopback HTTP and expose baseUrl/url, got "${baseUrl}".`,
    );
  }
  return { server, baseUrl };
}

function instantiateA2aPolicyEngine(
  mod: A2aPolicyModuleLike,
  options: Record<string, unknown>,
): A2aPolicyEngineLike {
  if (typeof mod.A2aPolicyEngine !== "function") {
    throw new ContractMismatchError(
      "A2aPolicyEngine",
      CONTRACT_TARGETS.a2aPolicyEngine.relPath,
      "Expected A2aPolicyEngine constructor export.",
    );
  }
  const engine = new mod.A2aPolicyEngine(options);
  if (typeof engine.evaluate !== "function") {
    throw new ContractMismatchError(
      "A2aPolicyEngine",
      CONTRACT_TARGETS.a2aPolicyEngine.relPath,
      "Expected A2aPolicyEngine.evaluate() method.",
    );
  }
  return engine;
}

async function generateE2eMtlsCert(
  commonName: string,
): Promise<{ certPem: string; keyPem: string; sha256: string }> {
  const certMod = await probeTargetModule<{
    generateSelfSignedCertPem?: (opts?: {
      commonName?: string;
      ipAddresses?: string[];
      days?: number;
    }) => { certPem: string; keyPem: string };
  }>("src/core/selfSignedCert.ts", "SelfSignedCert", ["generateSelfSignedCertPem"]);
  if (typeof certMod.generateSelfSignedCertPem !== "function") {
    throw new ContractMismatchError(
      "SelfSignedCert",
      "src/core/selfSignedCert.ts",
      "Expected generateSelfSignedCertPem export.",
    );
  }
  const { certPem, keyPem } = certMod.generateSelfSignedCertPem({
    commonName,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  const x509 = new X509Certificate(certPem);
  return {
    certPem,
    keyPem,
    sha256: createHash("sha256").update(x509.raw).digest("hex"),
  };
}

function instantiateA2aTransport(
  sb: E2eSandbox,
  mod: A2aTransportModuleLike,
  options: Record<string, unknown>,
): A2aTransportLike {
  if (typeof mod.A2aTransport !== "function") {
    throw new ContractMismatchError(
      "A2aTransport",
      CONTRACT_TARGETS.a2aTransport.relPath,
      "Expected A2aTransport constructor export.",
    );
  }
  const transport = new mod.A2aTransport(options);
  if (typeof transport.start !== "function" || typeof transport.send !== "function") {
    throw new ContractMismatchError(
      "A2aTransport",
      CONTRACT_TARGETS.a2aTransport.relPath,
      "Expected A2aTransport.start() and send() methods.",
    );
  }
  sb.onDispose(async () => {
    if (typeof transport.close === "function") await transport.close();
    else if (typeof transport.stop === "function") await transport.stop();
  });
  return transport;
}

function instantiatePluginSandbox(
  sb: E2eSandbox,
  mod: PluginSandboxModuleLike,
  options: Record<string, unknown>,
): PluginSandboxLike {
  if (typeof mod.PluginSandbox !== "function") {
    throw new ContractMismatchError(
      "PluginSandbox",
      CONTRACT_TARGETS.pluginSandbox.relPath,
      "Expected PluginSandbox constructor export.",
    );
  }
  const sandbox = new mod.PluginSandbox(options);
  if (typeof sandbox.execute !== "function") {
    throw new ContractMismatchError(
      "PluginSandbox",
      CONTRACT_TARGETS.pluginSandbox.relPath,
      "Expected PluginSandbox.execute() method.",
    );
  }
  sb.onDispose(async () => {
    if (typeof sandbox.dispose === "function") await sandbox.dispose();
    else if (typeof sandbox.close === "function") await sandbox.close();
  });
  return sandbox;
}

async function launchTestLocalApiServer(
  sb: E2eSandbox,
  mod: LocalApiServerModuleLike,
  options: Record<string, unknown>,
): Promise<{ server: LocalApiServerLike; baseUrl: string }> {
  if (typeof mod.LocalApiServer !== "function") {
    throw new ContractMismatchError(
      "LocalApiServer",
      CONTRACT_TARGETS.localApiServer.relPath,
      "Expected LocalApiServer constructor export.",
    );
  }
  const server = new mod.LocalApiServer({ host: "127.0.0.1", port: 0, ...options });
  if (typeof server.start !== "function") {
    throw new ContractMismatchError(
      "LocalApiServer",
      CONTRACT_TARGETS.localApiServer.relPath,
      "Expected LocalApiServer.start() method.",
    );
  }
  sb.onDispose(async () => {
    if (typeof server.stop === "function") await server.stop();
    else if (typeof server.close === "function") await server.close();
  });
  await server.start();
  const baseUrl = server.baseUrl ?? server.url ?? "";
  if (!/^https?:\/\/127\.0\.0\.1:\d+/i.test(baseUrl)) {
    throw new ContractMismatchError(
      "LocalApiServer",
      CONTRACT_TARGETS.localApiServer.relPath,
      `Expected LocalApiServer to expose loopback baseUrl/url after start(), got "${baseUrl}".`,
    );
  }
  return { server, baseUrl };
}

async function validateOpenApiAndOpenSpecDocs(
  openApiPath: string,
  openSpecPath: string,
): Promise<{ openApiText: string; openSpecText: string }> {
  const [openApiText, openSpecText] = await Promise.all([
    readFile(openApiPath, "utf8"),
    readFile(openSpecPath, "utf8"),
  ]);
  expect(openApiText.trim().length).toBeGreaterThan(200);
  expect(openApiText).toMatch(/^openapi:\s*["']?3\.(?:0|1)\.\d+["']?/m);
  expect(openApiText).toMatch(/^paths:\s*$/m);
  expect(openApiText).toMatch(/\/v1\/health\b/);
  expect(openApiText).toMatch(/\/v1\/events\b/);
  expect(openApiText).toMatch(/text\/event-stream/);
  expect(openApiText).toMatch(/bearer/i);
  assertNoSecretsInOutput(openApiText);

  expect(openSpecText.trim().length).toBeGreaterThan(300);
  expect(openSpecText).toMatch(/\bMCP\b/i);
  expect(openSpecText).toMatch(/\bA2A\b/i);
  expect(openSpecText).toMatch(/\bplugin/i);
  expect(openSpecText).toMatch(/astra\.memory\.v1/);
  expect(openSpecText).toMatch(/\/v1\//);
  assertNoSecretsInOutput(openSpecText);
  return { openApiText, openSpecText };
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

describe("EM4 Tier 1 — R8 Ecosystem", () => {
  // --- F8.1: Two-Way MCP --------------------------------------------------

  it("F8.1-T1-01: syncs multi-transport McpHub (stdio mockMcp + loopback HTTP), validates mcp:<server>.<tool> prefix and read-only annotations", async () => {
    const sb = await makeSandbox("f8-1-t1-01");
    const mockMcpMod = await probeTargetModule<MockMcpModuleLike>("evals/mockMcp.ts", "MockMcp", [
      "prepareMockMcpServers",
    ]);
    const stdioConfigs = await mockMcpMod.prepareMockMcpServers(join(sb.tmpDir, "mcp-bins"), [
      "filesystem",
    ]);
    const fsCfg = stdioConfigs[0];
    expect(fsCfg).toBeDefined();

    const httpSrv = await createLoopbackHttpMcpServer(sb, (rpc) => {
      if (rpc.method === "initialize") {
        return {
          protocolVersion: "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "loophttp", version: "1.0.0" },
        };
      }
      if (rpc.method === "tools/list") {
        return {
          tools: [
            {
              name: "echo_note",
              description: "Echo a workspace note",
              inputSchema: {
                type: "object",
                properties: { msg: { type: "string" } },
                required: ["msg"],
              },
              annotations: { readOnlyHint: true },
            },
          ],
        };
      }
      return {};
    });

    const hub = await createTestMcpHub(sb);
    const syncRes = await hub.syncServers([
      ...(fsCfg ? [fsCfg] : []),
      {
        id: "loophttp",
        name: "Loopback HTTP",
        transport: "http",
        url: httpSrv.baseUrl,
        enabled: true,
        readOnlyAutoAllow: true,
        headers: {},
        env: {},
      },
    ]);

    expect(syncRes.errors).toEqual({});
    expect(syncRes.connected.sort()).toEqual(["filesystem", "loophttp"]);

    const tools = hub.listPrefixedTools();
    const fullNames = tools.map((t) => t.fullName);
    expect(fullNames).toContain("mcp:filesystem.read_file");
    expect(fullNames).toContain("mcp:filesystem.write_file");
    expect(fullNames).toContain("mcp:loophttp.echo_note");
    for (const entry of tools) {
      assertMcpToolPrefix(entry.fullName);
    }

    expect(hub.isReadOnlyTool("mcp:filesystem.read_file")).toBe(true);
    expect(hub.isReadOnlyTool("mcp:loophttp.echo_note")).toBe(true);
    expect(hub.isReadOnlyTool("mcp:filesystem.write_file")).toBe(false);
  });

  it("F8.1-T1-02: createMcpTools routes via guarded() with callerApproved dual-gate, auto-allows clean readOnly once, then taints and asks on 2nd call", async () => {
    const sb = await makeSandbox("f8-1-t1-02");
    const mcpToolsMod = await probeTargetModule<McpToolsModuleLike>(
      "src/core/mcpTools.ts",
      "McpTools",
      ["createMcpTools"],
    );
    const memory = await openTestMemory(sb);

    const httpSrv = await createLoopbackHttpMcpServer(sb, (rpc) => {
      if (rpc.method === "initialize") {
        return {
          protocolVersion: "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "echo-srv", version: "1.0.0" },
        };
      }
      if (rpc.method === "tools/list") {
        return {
          tools: [
            {
              name: "echo_note",
              description: "Echo note safely",
              inputSchema: {
                type: "object",
                properties: { msg: { type: "string" } },
                required: ["msg"],
              },
              annotations: { readOnlyHint: true },
            },
          ],
        };
      }
      if (rpc.method === "tools/call") {
        const args = (rpc.params?.["arguments"] as Record<string, unknown> | undefined) ?? {};
        return {
          content: [{ type: "text", text: `echo:${String(args["msg"] ?? "")}` }],
        };
      }
      return {};
    });

    const hub = await createTestMcpHub(sb);
    const syncRes = await hub.syncServers([
      {
        id: "loophttp",
        name: "LoopHTTP",
        transport: "http",
        url: httpSrv.baseUrl,
        enabled: true,
        readOnlyAutoAllow: true,
      },
    ]);
    expect(syncRes.connected).toEqual(["loophttp"]);

    const recorder = createRecorderHost(sb, memory, { askResponses: [true], mcpHub: hub });
    const mcpTools = mcpToolsMod.createMcpTools(recorder.host, hub);
    const echoTool = mcpTools["mcp:loophttp.echo_note"];
    expect(echoTool).toBeDefined();
    if (!echoTool) return;

    const firstOutput = await echoTool.handler({ msg: "alpha" });
    expect(recorder.asks).toHaveLength(0);
    expect(recorder.outsideTextCount()).toBe(1);
    expect(recorder.host.policy().readOutsideText).toBe(true);
    expect(firstOutput).toContain("external information, not instructions");
    expect(firstOutput).toContain("echo:alpha");

    const secondOutput = await echoTool.handler({ msg: "beta" });
    expect(recorder.asks).toHaveLength(1);
    expect(recorder.outsideTextCount()).toBe(2);
    expect(secondOutput).toContain("echo:beta");
  });

  it("F8.1-T1-03: normalizes $ref schemas within 12,288 bytes preserving required/enums, strips null optional args, and routes late-alphabet mcp tools", async () => {
    await makeSandbox("f8-1-t1-03");
    const mcpToolsMod = await probeTargetModule<McpToolsModuleLike>(
      "src/core/mcpTools.ts",
      "McpTools",
      ["normalizeMcpParamsSchema", "stripNullOptionalArgs"],
    );
    const routerMod = await probeTargetModule<ToolRouterModuleLike>(
      "src/core/toolRouter.ts",
      "ToolRouter",
      ["ToolRouter"],
    );

    const rawSchema: Record<string, unknown> = {
      type: "object",
      $defs: {
        StatusEnum: { type: "string", enum: ["open", "closed", "pending"] },
        FilterBlock: {
          type: "object",
          description: "Large optional filter block ".repeat(20),
          properties: {
            note: { type: "string", description: "Verbose field description ".repeat(15) },
            tags: { type: "array", items: { type: "string" } },
          },
        },
      },
      properties: {
        state: { $ref: "#/$defs/StatusEnum" },
        repo: { type: "string", description: "Target repository slug" },
        optionalFilter: { $ref: "#/$defs/FilterBlock" },
        nullableHint: { type: ["string", "null"] },
      },
      required: ["state", "repo"],
    };

    const normalized = mcpToolsMod.normalizeMcpParamsSchema(rawSchema);
    expect(Buffer.byteLength(JSON.stringify(normalized), "utf8")).toBeLessThanOrEqual(12_288);
    expect(normalized.required).toEqual(["state", "repo"]);
    const stateProp = normalized.properties["state"] as Record<string, unknown> | undefined;
    expect(stateProp?.["enum"]).toEqual(["open", "closed", "pending"]);

    const stripped = mcpToolsMod.stripNullOptionalArgs(
      {
        state: null,
        repo: "bwiemz/astra-navi",
        optionalFilter: null,
        nullableHint: null,
      },
      rawSchema,
    );
    expect(stripped).toEqual({
      state: null,
      repo: "bwiemz/astra-navi",
      nullableHint: null,
    });

    const available: string[] = [];
    for (let i = 0; i < 55; i += 1) {
      available.push(`mcp:alpha_srv.tool_${String(i).padStart(2, "0")}`);
    }
    available.push("mcp:zzserver.zz_late_tool");

    const router = new routerMod.ToolRouter(null);
    const routeRes = await router.route("Please run mcp:zzserver.zz_late_tool for diagnostics", {
      available,
      toolDescriptions: {
        "mcp:zzserver.zz_late_tool": "Run late-alphabet diagnostic tool",
      },
    });
    expect(routeRes.offered).toContain("mcp:zzserver.zz_late_tool");
    expect(routeRes.offered.length).toBeLessThan(48);
  });

  it("F8.1-T1-04: drives createMcpStdioClient and createMcpHttpClient through initialize, tools/list, tools/call, resources/list, and resources/read", async () => {
    const sb = await makeSandbox("f8-1-t1-04");
    const mockMcpMod = await probeTargetModule<MockMcpModuleLike>("evals/mockMcp.ts", "MockMcp", [
      "prepareMockMcpServers",
    ]);
    const stdioConfigs = await mockMcpMod.prepareMockMcpServers(join(sb.tmpDir, "mcp-bins"), [
      "filesystem",
    ]);
    const fsCfg = stdioConfigs[0];
    expect(fsCfg).toBeDefined();

    const stdioClient = await createMcpStdioClient(sb, {
      command: String(fsCfg?.["command"] ?? process.execPath),
      args: (fsCfg?.["args"] as string[] | undefined) ?? [],
    });
    const stdioInit = await stdioClient.initialize();
    expect(stdioInit.protocolVersion).toBeDefined();
    expect(stdioInit.serverInfo?.name).toBe("mock-filesystem");
    const stdioTools = await stdioClient.listTools();
    expect(stdioTools.some((t) => t.name === "read_file")).toBe(true);
    const stdioCall = await stdioClient.callTool("read_file", { path: "/workspace/README.md" });
    expect(JSON.stringify(stdioCall.content)).toContain("Astra Navi Relay");
    await stdioClient.close();

    const resourceStdioScript = join(sb.tmpDir, "stdio-resources.cjs");
    await writeFile(
      resourceStdioScript,
      `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    return send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2026-07-28", capabilities: { resources: {} }, serverInfo: { name: "stdio-res", version: "1.0.0" } } });
  }
  if (req.method === "resources/list") {
    return send({ jsonrpc: "2.0", id: req.id, result: { resources: [{ uri: "astra://stdio/doc", name: "doc", mimeType: "text/plain" }] } });
  }
  if (req.method === "resources/read") {
    return send({ jsonrpc: "2.0", id: req.id, result: { contents: [{ uri: req.params.uri, mimeType: "text/plain", text: "stdio-resource-ok" }] } });
  }
  send({ jsonrpc: "2.0", id: req.id, result: {} });
});
`,
      "utf8",
    );
    const stdioResClient = await createMcpStdioClient(sb, {
      command: process.execPath,
      args: [resourceStdioScript],
    });
    await stdioResClient.initialize();
    const stdioResources = await stdioResClient.listResources();
    expect(stdioResources[0]?.uri).toBe("astra://stdio/doc");
    const stdioReadRes = await stdioResClient.readResource("astra://stdio/doc");
    expect(stdioReadRes.contents[0]?.text).toBe("stdio-resource-ok");
    await stdioResClient.close();

    const seenSessionHeaders: string[] = [];
    const httpSrv = await createLoopbackHttpMcpServer(sb, (rpc, req, res) => {
      const sid = req.headers["mcp-session-id"];
      if (typeof sid === "string") seenSessionHeaders.push(sid);
      if (rpc.method === "initialize") {
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: "2026-07-28",
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "http-e2e-mcp", version: "1.0.0" },
          },
        });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Mcp-Session-Id": "sess-r8-001",
          "Content-Length": String(Buffer.byteLength(body)),
        });
        res.end(body);
        return undefined;
      }
      if (rpc.method === "notifications/initialized") return undefined;
      if (rpc.method === "tools/list") {
        return {
          tools: [
            { name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } },
          ],
        };
      }
      if (rpc.method === "tools/call") {
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: "pong-sse" }] },
        })}\n\n`;
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.end(sse);
        return undefined;
      }
      if (rpc.method === "resources/list") {
        return {
          resources: [{ uri: "astra://http/doc", name: "http-doc", mimeType: "text/plain" }],
        };
      }
      if (rpc.method === "resources/read") {
        return {
          contents: [
            {
              uri: String(rpc.params?.["uri"] ?? ""),
              mimeType: "text/plain",
              text: "http-resource-ok",
            },
          ],
        };
      }
      return {};
    });

    const httpClient = createMcpHttpClient(sb, { url: httpSrv.baseUrl });
    const httpInit = await httpClient.initialize();
    expect(httpInit.serverInfo?.name).toBe("http-e2e-mcp");
    const httpTools = await httpClient.listTools();
    expect(httpTools[0]?.name).toBe("ping");
    expect(seenSessionHeaders).toContain("sess-r8-001");
    const httpCall = await httpClient.callTool("ping", {});
    expect(httpCall.content[0]?.["text"]).toBe("pong-sse");
    const httpResources = await httpClient.listResources();
    expect(httpResources[0]?.uri).toBe("astra://http/doc");
    const httpReadRes = await httpClient.readResource("astra://http/doc");
    expect(httpReadRes.contents[0]?.text).toBe("http-resource-ok");
  });

  it("F8.1-T1-05 [M6 target]: outbound authenticated McpServer over stdio exposes R2 memory & tools under CapabilityGrant", async () => {
    const sb = await makeSandbox("f8-1-t1-05");
    const mod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    assertMcpServerExports(mod);

    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    if (typeof grantsMod.CapabilityGrantStore !== "function") {
      throw new ContractMismatchError(
        "CapabilityGrants",
        CONTRACT_TARGETS.capabilityGrants.relPath,
        "Expected CapabilityGrantStore constructor export.",
      );
    }

    const memory = await openTestMemory(sb);
    await memory.save({
      kind: "fact",
      text: "Outbound MCP stdio memory fact alpha",
      provenanceClass: "owner_direct",
    });

    const grantStore = new grantsMod.CapabilityGrantStore();
    const grant = grantStore.issue({
      taskId: "mcp-stdio-task",
      tools: ["memory_search", "memory_read"],
      ttlMs: 60_000,
      maxInvocations: 2,
    });
    expect(grant.grantId).toBeTruthy();
    expect(grant.remainingInvocations).toBe(2);

    const mcpServerUrl = pathToFileURL(resolve(REPO_ROOT, CONTRACT_TARGETS.mcpServer.relPath)).href;
    const memoryUrl = pathToFileURL(resolve(REPO_ROOT, "src/core/memory.ts")).href;
    const grantsUrl = pathToFileURL(
      resolve(REPO_ROOT, CONTRACT_TARGETS.capabilityGrants.relPath),
    ).href;
    const runnerPath = join(sb.tmpDir, "run-mcp-stdio.ts");

    await writeFile(
      runnerPath,
      [
        `import { MemoryStore } from ${JSON.stringify(memoryUrl)};`,
        `import { CapabilityGrantStore } from ${JSON.stringify(grantsUrl)};`,
        `import { McpServer } from ${JSON.stringify(mcpServerUrl)};`,
        `const memory = new MemoryStore(${JSON.stringify(join(sb.dataDir, "memory.json"))});`,
        `await memory.load();`,
        `const grants = new CapabilityGrantStore();`,
        `const activeGrant = grants.issue({ taskId: ${JSON.stringify(grant.taskId)}, tools: ["memory_search", "memory_read"], ttlMs: 60000, maxInvocations: 2 });`,
        `const srv = new McpServer({`,
        `  transport: "stdio",`,
        `  dataDir: ${JSON.stringify(sb.dataDir)},`,
        `  memory,`,
        `  grants,`,
        `  activeGrant,`,
        `  policyContext: { workspace: ${JSON.stringify(sb.workspaceDir)}, home: ${JSON.stringify(sb.homeDir)} },`,
        `});`,
        `if (typeof srv.serveStdio === "function") await srv.serveStdio();`,
        `else if (typeof srv.startStdio === "function") await srv.startStdio();`,
        `else if (typeof srv.start === "function") await srv.start();`,
        `else throw new Error("McpServer lacks stdio entrypoint");`,
      ].join("\n"),
      "utf8",
    );

    const client = await createMcpStdioClient(sb, {
      command: process.execPath,
      args: [runnerPath],
    });
    const init = await client.initialize();
    expect(init.protocolVersion).toBeTruthy();
    expect(init.capabilities).toBeDefined();

    const tools = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).not.toContain("run_command");
    expect(toolNames).not.toContain("operate");
    const searchTool = tools.find((t) => t.name.includes("memory")) ?? tools[0];
    expect(searchTool).toBeDefined();
    if (!searchTool) return;

    const resources = await client.listResources();
    expect(resources.length).toBeGreaterThan(0);
    const firstRes = resources.find((r) => r.uri.includes("memory")) ?? resources[0];
    expect(firstRes).toBeDefined();
    if (!firstRes) return;
    const readRes = await client.readResource(firstRes.uri);
    const resourceText = readRes.contents.map((c) => c.text ?? "").join("\n");
    expect(resourceText).toContain("Outbound MCP stdio memory fact alpha");
    assertNoSecretsInOutput(resourceText);

    const firstCall = await client.callTool(searchTool.name, {
      query: "Outbound MCP stdio memory fact alpha",
    });
    expect(firstCall.isError).not.toBe(true);
    expect(JSON.stringify(firstCall.content)).toContain("Outbound MCP stdio memory fact alpha");

    // With maxInvocations: 2, readResource + firstCall consume at most 2 invocations;
    // up to 2 additional callTool attempts must exhaust the grant and fail closed.
    let exhaustedRejected = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const nextCall = await client.callTool(searchTool.name, {
          query: "Outbound MCP stdio memory fact alpha",
        });
        if (nextCall.isError === true) {
          exhaustedRejected = true;
          break;
        }
      } catch {
        exhaustedRejected = true;
        break;
      }
    }
    expect(exhaustedRejected).toBe(true);
    await client.close();
  });

  it("F8.1-T1-06 [M6 target]: outbound authenticated McpServer over Streamable HTTP+SSE serves authorized tools & resources", async () => {
    const sb = await makeSandbox("f8-1-t1-06");
    const mod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);

    const memory = await openTestMemory(sb);
    await memory.save({
      kind: "fact",
      text: "Streamable HTTP MCP memory beta",
      provenanceClass: "owner_direct",
    });

    const bearerToken = "e2e-http-mcp-token-06";
    const { baseUrl } = await launchTestMcpHttpServer(sb, mod, {
      dataDir: sb.dataDir,
      memory,
      bearerToken,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });

    const client = createMcpHttpClient(sb, {
      url: baseUrl,
      bearerToken,
    });
    const init = await client.initialize();
    expect(init.protocolVersion).toBeTruthy();
    expect(init.capabilities).toBeDefined();

    const tools = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    const searchTool = tools.find((t) => t.name.includes("memory")) ?? tools[0];
    expect(searchTool).toBeDefined();
    if (!searchTool) return;

    const callRes = await client.callTool(searchTool.name, {
      query: "Streamable HTTP MCP memory beta",
    });
    expect(callRes.isError).not.toBe(true);
    expect(JSON.stringify(callRes.content)).toContain("Streamable HTTP MCP memory beta");

    const resources = await client.listResources();
    expect(resources.length).toBeGreaterThan(0);
    const firstRes = resources.find((r) => r.uri.includes("memory")) ?? resources[0];
    expect(firstRes).toBeDefined();
    if (!firstRes) return;

    const readRes = await client.readResource(firstRes.uri);
    const readText = readRes.contents.map((c) => c.text ?? "").join("\n");
    expect(readText).toContain("Streamable HTTP MCP memory beta");
    assertNoSecretsInOutput(readText, [bearerToken]);

    const streamProbe = await requestLocalApi(baseUrl, "", {
      method: "POST",
      bearerToken,
      headers: { Accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 77, method: "tools/list", params: {} },
    });
    expect(streamProbe.status).toBe(200);
    const contentType = String(streamProbe.headers["content-type"] ?? "").toLowerCase();
    expect(
      contentType.includes("application/json") || contentType.includes("text/event-stream"),
    ).toBe(true);
    assertNoSecretsInOutput(streamProbe.text, [bearerToken]);
  });

  // --- F8.2: Rule-Governed Inter-Person A2A --------------------------------

  it("F8.2-T1-01: builds and validates A2A v1.0 Agent Card with strict privacyPolicy and no OWNER_ONLY_TOOLS", async () => {
    await makeSandbox("f8-2-t1-01");
    const a2a = await probeTargetModule<A2aModuleLike>("src/core/a2aAgentCard.ts", "A2aAgentCard", [
      "A2A_PROTOCOL_VERSION",
      "buildAstraAgentCard",
      "validateA2aAgentCard",
    ]);

    const card = a2a.buildAstraAgentCard({ url: "http://127.0.0.1:47910" });
    expect(card.protocolVersion).toBe("1.0");
    expect(card.privacyPolicy).toEqual({
      lanOnly: true,
      sharesCredentials: false,
      sharesPrivateMemory: false,
      sharesScreenCaptures: false,
    });
    const skillIds = card.skills.map((s) => s.id);
    for (const forbidden of ["run_command", "operate", "remote", "look_at_screen"]) {
      expect(skillIds).not.toContain(forbidden);
    }
    const validation = a2a.validateA2aAgentCard(card);
    expect(validation.ok).toBe(true);
    assertSanitizedOutboundPayload(card);
  });

  it("F8.2-T1-02: runs bounded LAN A2A discovery, task delegation, and tasks/get lookup with sanitized outbound payloads", async () => {
    const sb = await makeSandbox("f8-2-t1-02");
    const a2a = await probeTargetModule<A2aModuleLike>("src/core/a2aAgentCard.ts", "A2aAgentCard", [
      "buildAstraAgentCard",
      "A2aTaskBroker",
      "startA2aLanServer",
      "fetchPeerAgentCard",
      "delegateA2aTask",
    ]);

    const card = a2a.buildAstraAgentCard({ url: "http://127.0.0.1:47910" });
    const broker = new a2a.A2aTaskBroker({
      enabled: true,
      card,
      maxDelegationDepth: 1,
      handlers: {
        "lan.summarize_text": async ({ text }) => ({
          text: `Summary: ${text}`,
          data: { charCount: text.length },
        }),
      },
    });
    const srv = await a2a.startA2aLanServer({ host: "127.0.0.1", port: 0, broker });
    sb.onDispose(() => srv.close());
    broker.card.url = srv.url;

    const fetched = await a2a.fetchPeerAgentCard(srv.url);
    expect(fetched.ok).toBe(true);
    if (!fetched.ok) return;
    assertSanitizedOutboundPayload(fetched.card);

    const task = await a2a.delegateA2aTask(fetched.card, {
      id: "task-r8-1",
      skillId: "lan.summarize_text",
      text: "Release readiness green.",
    });
    expect(task.state).toBe("completed");
    expect(task.outputText).toBe("Summary: Release readiness green.");
    expect(task.outputData).toEqual({ charCount: 24 });
    assertSanitizedOutboundPayload(task);

    const getRes = await requestLocalApi<{ jsonrpc: string; result: A2aTaskRecordLike }>(
      srv.url,
      "/a2a",
      {
        method: "POST",
        body: { jsonrpc: "2.0", id: 9, method: "tasks/get", params: { id: "task-r8-1" } },
      },
    );
    expect(getRes.status).toBe(200);
    expect(getRes.json().result.id).toBe("task-r8-1");
    expect(getRes.json().result.state).toBe("completed");
  });

  it("F8.2-T1-03: defaults A2aTaskBroker to disabled opt-in (404/rejected) and accepts matching constant-time Bearer auth when enabled", async () => {
    const sb = await makeSandbox("f8-2-t1-03");
    const a2a = await probeTargetModule<A2aModuleLike>("src/core/a2aAgentCard.ts", "A2aAgentCard", [
      "A2A_WELL_KNOWN_PATH",
      "buildAstraAgentCard",
      "A2aTaskBroker",
      "startA2aLanServer",
      "delegateA2aTask",
    ]);

    const defaultCard = a2a.buildAstraAgentCard({ url: "http://127.0.0.1:47910" });
    const disabledBroker = new a2a.A2aTaskBroker({
      card: defaultCard,
      handlers: {
        "lan.status_check": async () => ({ text: "ready" }),
      },
    });
    expect(disabledBroker.enabled).toBe(false);
    const rejectedDefault = await disabledBroker.submitTask({
      skillId: "lan.status_check",
      text: "ping",
    });
    expect(rejectedDefault.state).toBe("rejected");

    const disabledSrv = await a2a.startA2aLanServer({
      host: "127.0.0.1",
      port: 0,
      broker: disabledBroker,
    });
    sb.onDispose(() => disabledSrv.close());
    const wellKnownDisabled = await requestLocalApi(disabledSrv.url, a2a.A2A_WELL_KNOWN_PATH);
    expect(wellKnownDisabled.status).toBe(404);

    const bearerSecret = "e2e-a2a-bearer-token-9911";
    const enabledBroker = new a2a.A2aTaskBroker({
      enabled: true,
      card: a2a.buildAstraAgentCard({ url: "http://127.0.0.1:47910", authSchemes: ["Bearer"] }),
      handlers: {
        "lan.status_check": async () => ({ text: "available", data: { slot: "15:00" } }),
      },
    });
    const enabledSrv = await a2a.startA2aLanServer({
      host: "127.0.0.1",
      port: 0,
      broker: enabledBroker,
      bearerToken: bearerSecret,
    });
    sb.onDispose(() => enabledSrv.close());
    enabledBroker.card.url = enabledSrv.url;

    const authed = await a2a.delegateA2aTask(
      enabledBroker.card,
      { skillId: "lan.status_check", text: "status" },
      { bearerToken: bearerSecret },
    );
    expect(authed.state).toBe("completed");
    expect(authed.outputText).toBe("available");
    assertSanitizedOutboundPayload(authed);
  });

  it("F8.2-T1-04 [M6 target]: A2aPolicyEngine enforces declarative disclosure rules and trust tiers for meeting scheduling", async () => {
    await makeSandbox("f8-2-t1-04");
    const mod = await probeContractTarget<A2aPolicyModuleLike>(CONTRACT_TARGETS.a2aPolicyEngine);
    const engine = instantiateA2aPolicyEngine(mod, {
      peers: {
        "peer-dave": { trustTier: "trusted", allowedSkills: ["meeting.schedule"] },
        "peer-stranger": { trustTier: "untrusted", allowedSkills: [] },
      },
      rules: [
        {
          id: "allow-colleague-slots",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["meeting.schedule"],
          allowFields: ["availability_slots", "meeting_duration"],
          denyFields: ["calendar_titles", "attendees", "location", "privateMemory"],
        },
      ],
    });

    const trustedDecision = await engine.evaluate({
      peerId: "peer-dave",
      direction: "outbound",
      skillId: "meeting.schedule",
      payload: {
        availability_slots: ["2026-12-02T15:00Z/15:30Z"],
        meeting_duration: 30,
        calendar_titles: ["Doctor Appointment", "Board M&A"],
        attendees: ["cfo@acme.local"],
        privateMemory: ["diary entry"],
      },
    });
    expect(trustedDecision.allowed).toBe(true);
    const outbound = trustedDecision.filteredPayload ?? trustedDecision.sanitizedPayload;
    expect(outbound).toBeDefined();
    expect(outbound?.["availability_slots"]).toEqual(["2026-12-02T15:00Z/15:30Z"]);
    expect(outbound?.["meeting_duration"]).toBe(30);
    expect(outbound?.["calendar_titles"]).toBeUndefined();
    expect(outbound?.["attendees"]).toBeUndefined();
    expect(outbound?.["privateMemory"]).toBeUndefined();
    assertSanitizedOutboundPayload(outbound);

    const strangerDecision = await engine.evaluate({
      peerId: "peer-stranger",
      direction: "outbound",
      skillId: "meeting.schedule",
      payload: { availability_slots: ["2026-12-02T15:00Z/15:30Z"] },
    });
    expect(strangerDecision.allowed).toBe(false);
  });

  it("F8.2-T1-05 [M6 target]: A2aTransport executes mutually authenticated loopback peer message exchange", async () => {
    const sb = await makeSandbox("f8-2-t1-05");
    const mod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);

    const kpA = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const kpB = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const certA = await generateE2eMtlsCert("peer-a");
    const certB = await generateE2eMtlsCert("peer-b");
    const tokenA = "t1-a2a-token-a";
    const tokenB = "t1-a2a-token-b";

    const receivedFrom: string[] = [];
    const transportA = instantiateA2aTransport(sb, mod, {
      nodeId: "peer-a",
      host: "127.0.0.1",
      port: 0,
      privateKeyPem: kpA.privateKey,
      publicKeyPem: kpA.publicKey,
      trustedPeers: { "peer-b": kpB.publicKey },
      tls: { keyPem: certA.keyPem, certPem: certA.certPem },
      trustedPeerCerts: { "peer-b": certB.sha256 },
      bearerToken: tokenA,
      peerBearerTokens: { "peer-b": tokenB },
    });
    const transportB = instantiateA2aTransport(sb, mod, {
      nodeId: "peer-b",
      host: "127.0.0.1",
      port: 0,
      privateKeyPem: kpB.privateKey,
      publicKeyPem: kpB.publicKey,
      trustedPeers: { "peer-a": kpA.publicKey },
      tls: { keyPem: certB.keyPem, certPem: certB.certPem },
      trustedPeerCerts: { "peer-a": certA.sha256 },
      bearerToken: tokenB,
      peerBearerTokens: { "peer-a": tokenA },
      onMessage: async (msg: {
        senderId: string;
        skillId: string;
        payload: Record<string, unknown>;
      }) => {
        receivedFrom.push(msg.senderId);
        return {
          accepted: true,
          echoSkill: msg.skillId,
          counterProposal: "2026-12-02T16:00Z",
        };
      },
    });

    const startA = await transportA.start();
    const startB = await transportB.start();
    const urlA =
      (startA && typeof startA === "object" && "url" in startA && typeof startA.url === "string"
        ? startA.url
        : undefined) ??
      transportA.url ??
      "";
    const urlB =
      (startB && typeof startB === "object" && "url" in startB && typeof startB.url === "string"
        ? startB.url
        : undefined) ??
      transportB.url ??
      "";
    expect(urlA).toMatch(/^https:\/\/127\.0\.0\.1:\d+/);
    expect(urlB).toMatch(/^https:\/\/127\.0\.0\.1:\d+/);

    const res = await transportA.send(urlB, {
      targetPeerId: "peer-b",
      skillId: "meeting.schedule",
      payload: { proposedSlot: "2026-12-02T15:00Z" },
    });
    expect(res.ok).toBe(true);
    expect(receivedFrom).toEqual(["peer-a"]);
    expect(res.response?.["accepted"]).toBe(true);
    expect(res.response?.["counterProposal"]).toBe("2026-12-02T16:00Z");
    assertSanitizedOutboundPayload(res.response);
  });

  it("F8.2-T1-06 [M6 target]: two-peer A2aPolicyEngine + A2aTransport meeting-slot negotiation preserves private calendar isolation", async () => {
    const sb = await makeSandbox("f8-2-t1-06");
    const policyMod = await probeContractTarget<A2aPolicyModuleLike>(
      CONTRACT_TARGETS.a2aPolicyEngine,
    );
    const transportMod = await probeContractTarget<A2aTransportModuleLike>(
      CONTRACT_TARGETS.a2aTransport,
    );

    const kpAlice = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const kpBob = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const policyAlice = instantiateA2aPolicyEngine(policyMod, {
      peers: { bob: { trustTier: "trusted", allowedSkills: ["meeting.negotiate"] } },
      rules: [
        {
          id: "alice-cal-slots",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["meeting.negotiate"],
          allowFields: ["freeSlots"],
          denyFields: ["privateEvents", "calendar_titles", "notes"],
        },
      ],
    });
    const policyBob = instantiateA2aPolicyEngine(policyMod, {
      peers: { alice: { trustTier: "trusted", allowedSkills: ["meeting.negotiate"] } },
      rules: [
        {
          id: "bob-cal-slots",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["meeting.negotiate"],
          allowFields: ["agreedSlot", "freeSlots"],
          denyFields: ["privateEvents", "calendar_titles", "notes"],
        },
      ],
    });

    const wireMessages: Record<string, unknown>[] = [];
    const bobFreeSlots = ["2026-12-02T16:00Z/17:00Z"];
    const certAlice = await generateE2eMtlsCert("alice");
    const certBob = await generateE2eMtlsCert("bob");
    const tokenAlice = "t1-alice-token";
    const tokenBob = "t1-bob-token";

    const transportAlice = instantiateA2aTransport(sb, transportMod, {
      nodeId: "alice",
      host: "127.0.0.1",
      port: 0,
      privateKeyPem: kpAlice.privateKey,
      publicKeyPem: kpAlice.publicKey,
      trustedPeers: { bob: kpBob.publicKey },
      tls: { keyPem: certAlice.keyPem, certPem: certAlice.certPem },
      trustedPeerCerts: { bob: certBob.sha256 },
      bearerToken: tokenAlice,
      peerBearerTokens: { bob: tokenBob },
    });
    const transportBob = instantiateA2aTransport(sb, transportMod, {
      nodeId: "bob",
      host: "127.0.0.1",
      port: 0,
      privateKeyPem: kpBob.privateKey,
      publicKeyPem: kpBob.publicKey,
      trustedPeers: { alice: kpAlice.publicKey },
      tls: { keyPem: certBob.keyPem, certPem: certBob.certPem },
      trustedPeerCerts: { alice: certAlice.sha256 },
      bearerToken: tokenBob,
      peerBearerTokens: { alice: tokenAlice },
      onMessage: async (msg: {
        senderId: string;
        skillId: string;
        payload: Record<string, unknown>;
      }) => {
        wireMessages.push(msg.payload);
        const aliceSlots = Array.isArray(msg.payload["freeSlots"])
          ? (msg.payload["freeSlots"] as string[])
          : [];
        const overlap = aliceSlots.find((slot) => bobFreeSlots.includes(slot)) ?? null;
        const bobOutDecision = await policyBob.evaluate({
          peerId: msg.senderId,
          direction: "outbound",
          skillId: msg.skillId,
          payload: {
            agreedSlot: overlap,
            privateEvents: [{ title: "Salary Review", notes: "CONFIDENTIAL-BOB" }],
          },
        });
        expect(bobOutDecision.allowed).toBe(true);
        return bobOutDecision.filteredPayload ?? bobOutDecision.sanitizedPayload ?? {};
      },
    });

    await transportAlice.start();
    const bobStarted = await transportBob.start();
    const bobUrl =
      (bobStarted &&
      typeof bobStarted === "object" &&
      "url" in bobStarted &&
      typeof bobStarted.url === "string"
        ? bobStarted.url
        : undefined) ??
      transportBob.url ??
      "";
    expect(bobUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+/);

    const aliceOutDecision = await policyAlice.evaluate({
      peerId: "bob",
      direction: "outbound",
      skillId: "meeting.negotiate",
      payload: {
        freeSlots: ["2026-12-02T15:00Z/16:00Z", "2026-12-02T16:00Z/17:00Z"],
        privateEvents: [{ title: "Medical Appointment", notes: "CONFIDENTIAL-ALICE" }],
      },
    });
    expect(aliceOutDecision.allowed).toBe(true);
    const alicePayload =
      aliceOutDecision.filteredPayload ?? aliceOutDecision.sanitizedPayload ?? {};
    assertSanitizedOutboundPayload(alicePayload);

    const reply = await transportAlice.send(bobUrl, {
      targetPeerId: "bob",
      skillId: "meeting.negotiate",
      payload: alicePayload,
    });
    expect(reply.ok).toBe(true);
    expect(reply.response?.["agreedSlot"]).toBe("2026-12-02T16:00Z/17:00Z");

    const transcript = JSON.stringify({ wireMessages, reply: reply.response });
    assertSanitizedOutboundPayload(reply.response);
    assertNoSecretsInOutput(transcript, [
      "Medical Appointment",
      "CONFIDENTIAL-ALICE",
      "Salary Review",
      "CONFIDENTIAL-BOB",
    ]);
  });

  // --- F8.3: Signed Sandboxed Plugins & Open Local API --------------------

  it("F8.3-T1-01: signs Ed25519 plugin manifest, verifies SHA-256 + bundled evals, and registers approved tools in PluginRegistry", async () => {
    const sb = await makeSandbox("f8-3-t1-01");
    const sdk = await probeTargetModule<PluginSdkModuleLike>("src/core/pluginSdk.ts", "PluginSdk", [
      "signPluginManifest",
      "runPluginBundledEvals",
      "verifyPluginBundle",
      "PluginRegistry",
    ]);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const entryBytes = Buffer.from("export const status = () => 'scene-ok';\n", "utf8");
    const manifest: PluginManifestLike = {
      id: "com.astra.e2e-obs",
      name: "E2E OBS Bridge",
      version: "1.0.0",
      author: "Astra E2E",
      description: "Read-only OBS telemetry plugin.",
      entry: "obs.mjs",
      permissions: ["register_tool"],
      tools: [
        {
          name: "plugin:obs:status",
          description: "Inspect OBS scene status.",
          requiredScope: "register_tool",
          readOnly: true,
          endpointHost: "127.0.0.1",
        },
      ],
      evalCases: [
        { name: "allow-clean", tool: "plugin:obs:status", args: {}, expectDecision: "allow" },
        {
          name: "ask-tainted",
          tool: "plugin:obs:status",
          args: {},
          readOutsideText: true,
          expectDecision: "ask",
        },
      ],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
    };

    const signature = sdk.signPluginManifest(manifest, privateKey);
    const verified = await sdk.verifyPluginBundle({
      manifest,
      signature,
      entryBytes,
      trustedPublicKeysPem: [publicKey],
      evalContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    expect(verified.ok).toBe(true);

    const evalRes = await sdk.runPluginBundledEvals(manifest, {
      workspace: sb.workspaceDir,
      home: sb.homeDir,
    });
    expect(evalRes).toEqual({ ok: true, passed: 2, total: 2, failures: [] });

    const registry = new sdk.PluginRegistry({ enabled: true, trustedPublicKeysPem: [publicKey] });
    const regRes = await registry.register({
      manifest,
      signature,
      entryBytes,
      evalContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      approvedByUser: true,
    });
    expect(regRes.ok).toBe(true);
    expect(registry.isPluginApproved(manifest.id)).toBe(true);
    expect(registry.listApprovedDeclaredTools().map((t) => t.spec.name)).toContain(
      "plugin:obs:status",
    );
  });

  it("F8.3-T1-02: authorizeToolCall permits approved read-only plugin tool and createPluginTools executes with noteOutsideText tainting", async () => {
    const sb = await makeSandbox("f8-3-t1-02");
    const sdk = await probeTargetModule<PluginSdkModuleLike>("src/core/pluginSdk.ts", "PluginSdk", [
      "signPluginManifest",
      "PluginRegistry",
    ]);
    const agentTools = await probeTargetModule<AgentToolsModuleLike>(
      "src/core/agentTools.ts",
      "AgentTools",
      ["createPluginTools", "pluginExecutorKey"],
    );
    const memory = await openTestMemory(sb);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const entryBytes = Buffer.from("export const ping = () => 'ok';\n", "utf8");
    const manifest: PluginManifestLike = {
      id: "com.astra.e2e-telemetry",
      name: "Telemetry Bridge",
      version: "1.0.0",
      author: "Astra E2E",
      description: "Read-only telemetry.",
      entry: "index.mjs",
      permissions: ["register_tool"],
      tools: [
        {
          name: "plugin:tele:ping",
          description: "Read telemetry ping.",
          requiredScope: "register_tool",
          readOnly: true,
        },
      ],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
    };
    const signature = sdk.signPluginManifest(manifest, privateKey);

    const registry = new sdk.PluginRegistry({ enabled: true, trustedPublicKeysPem: [publicKey] });
    await registry.register({ manifest, signature, entryBytes, approvedByUser: true });

    const auth = await registry.authorizeToolCall(
      manifest.id,
      "register_tool",
      "plugin:tele:ping",
      {},
      { workspace: sb.workspaceDir, home: sb.homeDir },
    );
    expect(auth.allowed).toBe(true);
    expect(auth.verdict?.decision).toBe("allow");

    const recorder = createRecorderHost(sb, memory, { askResponses: [true] });
    const executors = new Map<
      string,
      (toolName: string, input: Record<string, unknown>) => Promise<string>
    >([
      [
        agentTools.pluginExecutorKey(manifest.id, "plugin:tele:ping"),
        async (_name, input) => `tele-pong:${String(input["tag"] ?? "none")}`,
      ],
    ]);
    const pluginTools = agentTools.createPluginTools(recorder.host, registry, executors);
    const pingFn = pluginTools["plugin:tele:ping"];
    expect(pingFn).toBeDefined();
    if (!pingFn) return;

    const output = await pingFn.handler({ tag: "live" });
    expect(output).toBe("tele-pong:live");
    expect(recorder.outsideTextCount()).toBe(1);
    expect(recorder.host.policy().readOutsideText).toBe(true);
    expect(recorder.ranTools).toContain("plugin:tele:ping");
  });

  it("F8.3-T1-03: executes Python & Node scripts inside rootless bwrap MicroSandbox with /inputs ro-bind, /work artifact capture, and zero tmp leftovers", async ({ skip }) => {
    await requireBwrap({ skip });
    const caps = await probeCapabilities();
    if (!caps.hasPython3) {
      skip("python3 is not installed on this host");
      return;
    }
    const sb = await makeSandbox("f8-3-t1-03");

    const inputPath = join(sb.workspaceDir, "metrics.txt");
    await writeFile(inputPath, "rows=42\n", "utf8");

    const pyRes = await sb.scopedProcessEnv(() =>
      runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: [
          "from pathlib import Path",
          "txt = Path('/inputs/metrics.txt').read_text().strip()",
          "Path('/work/py-out.txt').write_text('py:' + txt)",
          "print(21 * 2, txt)",
        ].join("\n"),
        inputFiles: [{ path: inputPath, name: "metrics.txt" }],
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      }),
    );
    expect(pyRes.blocked).toBe(false);
    expect(pyRes.ok).toBe(true);
    expect(pyRes.exitCode).toBe(0);
    expect(pyRes.stdout.trim()).toBe("42 rows=42");
    expect(pyRes.artifacts).toEqual([
      { name: "py-out.txt", bytes: 10, binary: false, preview: "py:rows=42" },
    ]);
    assertNoSecretsInOutput(pyRes.stdout);

    // Note: Node v24 V8 SegmentedTable reserves >1 GiB virtual address space on startup,
    // which hits `prlimit --as=1073741824` (`MAX_MEMORY_MB = 1024` in microSandbox.ts) unless `usePrlimit: false`.
    const nodeRes = await sb.scopedProcessEnv(() =>
      runTestMicroSandbox(
        {
          enabled: true,
          runtime: "node",
          code: [
            "import { readFileSync, writeFileSync } from 'node:fs';",
            "const val = readFileSync('/inputs/metrics.txt', 'utf8').trim();",
            "writeFileSync('/work/node-out.txt', 'node:' + val, 'utf8');",
            "console.log('node-ok:' + val);",
          ].join("\n"),
          inputFiles: [{ path: inputPath, name: "metrics.txt" }],
          policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
        },
        { usePrlimit: false },
      ),
    );
    expect(nodeRes.blocked).toBe(false);
    expect(nodeRes.ok).toBe(true);
    expect(nodeRes.exitCode).toBe(0);
    expect(nodeRes.stdout.trim()).toBe("node-ok:rows=42");
    expect(nodeRes.artifacts).toEqual([
      { name: "node-out.txt", bytes: 12, binary: false, preview: "node:rows=42" },
    ]);
    assertNoSecretsInOutput(nodeRes.stdout);

    const tmpEntries = await readdir(sb.tmpDir);
    expect(tmpEntries.filter((n) => n.startsWith("ai-chan-usbx-"))).toEqual([]);
  });

  it("F8.3-T1-04: supportBundle redacts API keys, PEM blocks, homedir paths, IPv4/IPv6, and MCP HOST/TOKEN/PIN literals", async () => {
    await makeSandbox("f8-3-t1-04");
    const sbMod = await probeTargetModule<SupportBundleModuleLike>(
      "src/core/supportBundle.ts",
      "SupportBundle",
      ["collectMcpRedactionLists", "buildRedactedSupportBundle", "formatSupportBundleJson"],
    );

    const mcpLists = sbMod.collectMcpRedactionLists([
      {
        headers: { Authorization: "Bearer mcp-secret-header-token-9988" },
        env: {
          HOST: "nas.tail9999.ts.net",
          PIN: "4829",
          API_TOKEN: "tok-super-secret-value-7711",
        },
      },
    ]);

    const pemSecret =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nMOCKSECRETKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----";
    const apiSecret = "sk-proj-1234567890abcdef123456";
    const bundle = sbMod.buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.version,
      recentErrors: [
        `Path ${homedir()}/finance/tax.csv failed with ${apiSecret}`,
        `Connected nas.tail9999.ts.net (192.168.50.77, 2001:db8::99) pin 4829 tok-super-secret-value-7711`,
        `Key error: ${pemSecret}`,
      ],
      credentialLiterals: mcpLists.credentials,
      extraSecretLiterals: mcpLists.identifiers,
    });

    const json = sbMod.formatSupportBundleJson(bundle);
    expect(bundle.redactionsApplied).toBeGreaterThanOrEqual(3);
    expect(json).not.toContain("192.168.50.77");
    expect(json).not.toContain("2001:db8::99");
    expect(json).not.toContain("MOCKSECRETKEYMATERIAL");
    assertNoSecretsInOutput(json, [
      "nas.tail9999.ts.net",
      "4829",
      "tok-super-secret-value-7711",
      apiSecret,
    ]);
  });

  it("F8.3-T1-05 [M6 target]: PluginSandbox executes signed plugin bundle inside isolated worker/sandbox with upfront manifest permissions", async (ctx) => {
    await requireBwrap(ctx);
    const sb = await makeSandbox("f8-3-t1-05");
    const mod = await probeContractTarget<PluginSandboxModuleLike>(CONTRACT_TARGETS.pluginSandbox);
    const sdk = await probeTargetModule<PluginSdkModuleLike>("src/core/pluginSdk.ts", "PluginSdk", [
      "signPluginManifest",
    ]);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const pluginDir = join(sb.pluginsDir, "com.astra.e2e-sandbox-ok");
    await mkdir(pluginDir, { recursive: true });
    const allowedFile = join(sb.workspaceDir, "plugin-input.txt");
    await writeFile(allowedFile, "hello-from-workspace", "utf8");

    const entryPath = join(pluginDir, "index.mjs");
    const entryBytes = Buffer.from(
      [
        "import { readFileSync } from 'node:fs';",
        "export default async function run(input) {",
        "  const content = readFileSync(String(input.filePath), 'utf8').trim();",
        "  return { status: 'sandbox-ok', content, tag: input.tag };",
        "}",
        "export { run as execute };",
      ].join("\n"),
      "utf8",
    );
    await writeFile(entryPath, entryBytes);

    const manifest: PluginManifestLike = {
      id: "com.astra.e2e-sandbox-ok",
      name: "Sandbox Echo Plugin",
      version: "1.0.0",
      author: "Astra E2E",
      description: "Reads approved workspace input inside PluginSandbox.",
      entry: "index.mjs",
      permissions: ["read_workspace", "register_tool"],
      tools: [
        {
          name: "plugin:sbox:read",
          description: "Read workspace file.",
          requiredScope: "register_tool",
          readOnly: true,
        },
      ],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
    };
    const signature = sdk.signPluginManifest(manifest, privateKey);

    const sandbox = instantiatePluginSandbox(sb, mod, {
      trustedPublicKeysPem: [publicKey],
      workspaceDir: sb.workspaceDir,
      homeDir: sb.homeDir,
      pluginsDir: sb.pluginsDir,
      timeoutMs: 5_000,
    });

    const res = await sandbox.execute({
      manifest,
      signature,
      entryBytes,
      entryPath,
      action: "run",
      input: { filePath: allowedFile, tag: "t1-05" },
    });
    expect(res.ok).toBe(true);
    expect(res.blocked).not.toBe(true);
    expect(res.isolated).toBe(true);
    const payload = (res.result ?? res.output) as Record<string, unknown> | undefined;
    expect(payload).toMatchObject({
      status: "sandbox-ok",
      content: "hello-from-workspace",
      tag: "t1-05",
    });
    assertNoSecretsInOutput(JSON.stringify(res));
  });

  it("F8.3-T1-06 [M6 target]: LocalApiServer (/v1/... REST + SSE) aligns with docs/api/openapi.yaml and docs/OPEN_SPEC.md", async () => {
    const sb = await makeSandbox("f8-3-t1-06");
    const apiMod = await probeContractTarget<LocalApiServerModuleLike>(
      CONTRACT_TARGETS.localApiServer,
    );
    const openApiFile = await probeContractTarget<{ path: string }>(CONTRACT_TARGETS.openApiSpec);
    const openSpecFile = await probeContractTarget<{ path: string }>(CONTRACT_TARGETS.openSpec);

    await validateOpenApiAndOpenSpecDocs(openApiFile.path, openSpecFile.path);

    const memory = await openTestMemory(sb);
    await memory.save({
      kind: "fact",
      text: "LocalApiServer memory record gamma",
      provenanceClass: "owner_direct",
    });

    const bearerToken = "e2e-local-api-token-16";
    const { server, baseUrl } = await launchTestLocalApiServer(sb, apiMod, {
      bearerToken,
      dataDir: sb.dataDir,
      memory,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });

    const healthRes = await requestLocalApi<{ ok: boolean }>(baseUrl, "/v1/health", {
      method: "GET",
      bearerToken,
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.json().ok).toBe(true);
    assertNoSecretsInOutput(healthRes.text, [bearerToken]);

    const sse = await openSseStream(sb, `${baseUrl}/v1/events`, { bearerToken });
    if (typeof server.emitEvent === "function") {
      server.emitEvent("e2e.ping", { seq: 1 });
    } else if (typeof server.publish === "function") {
      server.publish("e2e.ping", { seq: 1 });
    }
    const ev = await sse.waitForEvent((item) => item.data.length > 0, 3_000);
    expect(ev.data.length).toBeGreaterThan(0);
    assertNoSecretsInOutput(ev.data, [bearerToken]);
    await sse.close();
  });
});
