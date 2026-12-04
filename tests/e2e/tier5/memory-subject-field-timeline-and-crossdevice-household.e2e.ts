import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  openTestMemory,
  openTestStore,
  probeContractTarget,
  probeTargetModule,
  requestLocalApi,
  type E2eSandbox,
} from "../harness.ts";

interface ExclusionPolicyLike {
  addRule(input: Record<string, unknown>): unknown;
  isMemoryExcluded(memory: {
    sourceUri?: string;
    sourceExcerpt?: string;
    tags?: readonly string[];
    text?: string;
    points?: readonly string[];
    reason?: string;
    value?: string;
    subject?: string;
    field?: string;
  }): boolean;
}

interface ExclusionPolicyModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options: Record<string, unknown>) => ExclusionPolicyLike;
}

interface RecallModuleLike extends Record<string, unknown> {
  Recall?: new (
    memory: unknown,
    embedder: unknown,
    store: unknown,
    options?: Record<string, unknown>,
  ) => {
    hybridSearch(
      query: string,
      options?: Record<string, unknown>,
    ): Promise<{ results: Array<{ memory: { id: string; text: string } }> }>;
  };
}

interface McpServerLike {
  readonly baseUrl?: string;
  close?(): Promise<void>;
  stop?(): Promise<void>;
}

interface McpServerModuleLike extends Record<string, unknown> {
  createMcpServer?: (options: Record<string, unknown>) => Promise<McpServerLike>;
}

interface LocalApiServerLike {
  readonly baseUrl?: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface LocalApiModuleLike extends Record<string, unknown> {
  LocalApiServer?: new (options: Record<string, unknown>) => LocalApiServerLike;
}

interface PeerSyncModuleLike extends Record<string, unknown> {
  generatePeerKeypair?: (nodeId: string) => { publicKeyPem: string; privateKeyPem: string };
  PeerStateSyncEngine?: new (options: Record<string, unknown>) => {
    put(key: string, namespace: string, value: unknown, updatedAtMs?: number): void;
    allRecords(includeDeleted?: boolean): Array<{ key: string; namespace: string; value: unknown }>;
    exportEncryptedEnvelope(): unknown;
    importEncryptedEnvelope(envelope: unknown): { ok: boolean };
  };
}

interface MemorySyncBridgeModuleLike extends Record<string, unknown> {
  MemorySyncBridge?: new (options: Record<string, unknown>) => {
    pushLocalChanges(): Promise<{ exported: number; skipped: number }>;
    applyRemoteChanges(): Promise<{ applied: number; rejected: number }>;
  };
}

interface MemoryExportModuleLike extends Record<string, unknown> {
  exportMemoryBundle?: (options: Record<string, unknown>) => Promise<{
    memories: Array<{ id: string; text: string; subject?: string; field?: string }>;
  }>;
}

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy?: new (options?: Record<string, unknown>) => unknown;
}

interface ProvidersModuleLike extends Record<string, unknown> {
  LocalLlamaAdapter?: new (bridge: Record<string, unknown>, defaultModelId?: string) => unknown;
  AnthropicAdapter?: new (options: Record<string, unknown>) => unknown;
}

interface HybridPipelineModuleLike extends Record<string, unknown> {
  HybridPipeline?: new (options: Record<string, unknown>) => {
    run(request: Record<string, unknown>): Promise<{
      usedCloud: boolean;
      excludedPaths: string[];
      scrubbedItemsCount: number;
      scrubbedBrief: string;
      answer: string;
    }>;
  };
}

interface ScreenTimelineModuleLike extends Record<string, unknown> {
  ScreenTimelineConnector?: new (options: Record<string, unknown>) => {
    start(): Promise<void>;
    stop(): Promise<void>;
    recordActivity(entry: {
      app: string;
      title: string;
      timestamp: string;
      url?: string;
      path?: string;
    }): Promise<{ persisted: boolean }>;
    entries(): Array<{ app: string; title: string; timestamp: string; url?: string; path?: string }>;
  };
}

interface HouseholdModuleLike extends Record<string, unknown> {
  HouseholdIsolationManager?: new (options?: Record<string, unknown>) => {
    enabled: boolean;
    registerProfile(profile: Record<string, unknown>): void;
  };
}

interface CrossDeviceModuleLike extends Record<string, unknown> {
  CrossDeviceDispatcher?: new (deps?: Record<string, unknown>) => {
    dispatchCommand(req: Record<string, unknown>): Promise<{ ok: boolean; status: string }>;
    borrowCamera(req: Record<string, unknown>): Promise<{ ok: boolean }>;
    handoff(req: Record<string, unknown>): Promise<{ ok: boolean; ticketId: string }>;
  };
  CrossDevicePolicyError?: new (message: string) => Error;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
    }): { grantId: string };
    match(query: {
      taskId: string;
      toolName: string;
      paths?: readonly string[];
      requiresPathMatch?: boolean;
      home?: string;
      workspace?: string;
    }): { grantId: string } | null;
  };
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
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — Memory.subject/field, ScreenTimeline title/ordering, CrossDeviceDispatcher fail-closed household & CapabilityGrant @/+", () => {
  it("enforces ExclusionPolicy, secret scrubbing, private-path blocks, and DataRoutingPolicy on Memory.subject and Memory.field across all memory gates", async () => {
    const sb = await makeSandbox("t5-subj-field");
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const recallMod = await probeTargetModule<RecallModuleLike>("src/core/recall.ts", "Recall", [
      "Recall",
    ]);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const peerMod = await probeTargetModule<PeerSyncModuleLike>(
      "src/core/peerSync.ts",
      "PeerSync",
      ["generatePeerKeypair", "PeerStateSyncEngine"],
    );
    const syncMod = await probeContractTarget<MemorySyncBridgeModuleLike>(
      CONTRACT_TARGETS.memorySyncBridge,
    );
    const expMod = await probeContractTarget<MemoryExportModuleLike>(
      CONTRACT_TARGETS.memoryExport,
    );
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const providersMod = await probeContractTarget<ProvidersModuleLike>(
      CONTRACT_TARGETS.providersIndex,
    );
    const hybridMod = await probeContractTarget<HybridPipelineModuleLike>(
      CONTRACT_TARGETS.hybridPipeline,
    );

    if (
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof recallMod.Recall !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof apiMod.LocalApiServer !== "function" ||
      typeof peerMod.generatePeerKeypair !== "function" ||
      typeof peerMod.PeerStateSyncEngine !== "function" ||
      typeof syncMod.MemorySyncBridge !== "function" ||
      typeof expMod.exportMemoryBundle !== "function" ||
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof providersMod.AnthropicAdapter !== "function" ||
      typeof hybridMod.HybridPipeline !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const finDir = join(sb.homeDir, "finance");
    const pubDir = join(sb.homeDir, "public");
    const privDir = join(sb.homeDir, "vault-private");
    await mkdir(finDir, { recursive: true });
    await mkdir(pubDir, { recursive: true });
    await mkdir(privDir, { recursive: true });

    const exclPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
      urls: ["https://bank.example.com/*"],
    });

    // 1. Direct ExclusionPolicy.isMemoryExcluded on subject & field
    expect(exclPolicy.isMemoryExcluded({ text: "S1", subject: "~/finance/tax.pdf" })).toBe(true);
    expect(exclPolicy.isMemoryExcluded({ text: "S2", subject: "%7e/finance/tax.pdf" })).toBe(true);
    expect(exclPolicy.isMemoryExcluded({ text: "S3", field: "https://bank.example.com/login" })).toBe(
      true,
    );
    expect(exclPolicy.isMemoryExcluded({ text: "S4", field: "bank.example.com" })).toBe(true);
    expect(exclPolicy.isMemoryExcluded({ text: "S5", subject: "~/.ssh/id_rsa" })).toBe(true);
    expect(exclPolicy.isMemoryExcluded({ text: "S6", field: "~/.env" })).toBe(true);
    expect(
      exclPolicy.isMemoryExcluded({
        text: "S_POS_1",
        subject: "owner",
        field: "editor",
        value: "Neovim",
      }),
    ).toBe(false);
    expect(
      exclPolicy.isMemoryExcluded({
        text: "S_POS_2",
        subject: "C++/Rust",
        field: "Yes / No",
      }),
    ).toBe(false);
    expect(
      exclPolicy.isMemoryExcluded({
        text: "S_POS_3",
        subject: join(pubDir, "notes.txt"),
        field: "summary",
      }),
    ).toBe(false);

    // 2. MemoryStore with ExclusionPolicy attached blocks save() and applyExternalRecord()
    const gatedStore = await openTestStore(sb);
    sb.onDispose(() => gatedStore.close());
    const gatedMem = await openTestMemory(sb, gatedStore);
    (gatedMem as unknown as { setExclusionPolicy?: (p: unknown) => void }).setExclusionPolicy?.(
      exclPolicy,
    );

    await expect(
      gatedMem.save({
        kind: "fact",
        text: "GATED_SUBJ_FIN",
        subject: "~/finance/tax.pdf",
        provenanceClass: "owner_direct",
      }),
    ).rejects.toThrow(/ExclusionPolicy/i);
    await expect(
      gatedMem.save({
        kind: "fact",
        text: "GATED_FIELD_DOMAIN",
        field: "bank.example.com",
        provenanceClass: "owner_direct",
      }),
    ).rejects.toThrow(/ExclusionPolicy/i);
    await expect(
      (
        gatedMem as unknown as {
          applyExternalRecord(rec: Record<string, unknown>): Promise<unknown>;
        }
      ).applyExternalRecord({
        id: "ext-subj-blocked",
        kind: "fact",
        text: "EXT_SUBJ_BLOCKED",
        points: [],
        tags: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        hits: 0,
        provenanceClass: "peer_synced",
        subject: "~/finance/tax.pdf",
        field: "https://bank.example.com/login",
      }),
    ).rejects.toThrow(/ExclusionPolicy/i);

    // 3. Downstream filtering across Recall, Sync, Export, McpServer, LocalApiServer, HybridPipeline
    const sb2 = await makeSandbox("t5-subj-field-downstream");
    const store = await openTestStore(sb2);
    sb2.onDispose(() => store.close());
    const memory = await openTestMemory(sb2, store);

    const mSubFin = await memory.save({
      kind: "fact",
      text: "SUBJ_FLD_FIN_PATH owner tax summary",
      subject: "~/finance/tax.pdf",
      provenanceClass: "owner_direct",
    });
    const mSubPriv = await memory.save({
      kind: "fact",
      text: "SUBJ_FLD_PRIV_PATH vault key summary",
      subject: "~/vault-private/secret.txt",
      provenanceClass: "owner_direct",
    });
    const mFldBank = await memory.save({
      kind: "fact",
      text: "SUBJ_FLD_BANK_DOMAIN account summary",
      field: "bank.example.com",
      provenanceClass: "owner_direct",
    });
    const extRec = await (
      memory as unknown as {
        applyExternalRecord(rec: Record<string, unknown>): Promise<{ id: string; text: string }>;
      }
    ).applyExternalRecord({
      id: "ext-fld-url",
      kind: "fact",
      text: "SUBJ_FLD_EXT_URL portal login summary",
      points: [],
      tags: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      hits: 0,
      provenanceClass: "peer_synced",
      field: "https://bank.example.com/login",
    });
    const mFldSsh = await (
      memory as unknown as {
        applyExternalRecord(rec: Record<string, unknown>): Promise<{ id: string; text: string }>;
      }
    ).applyExternalRecord({
      id: "ext-fld-ssh",
      kind: "fact",
      text: "SUBJ_FLD_SSH_PATH ssh key summary",
      points: [],
      tags: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      hits: 0,
      provenanceClass: "peer_synced",
      field: "~/.ssh/id_rsa",
    });
    const mSubShadow = await (
      memory as unknown as {
        applyExternalRecord(rec: Record<string, unknown>): Promise<{ id: string; text: string }>;
      }
    ).applyExternalRecord({
      id: "ext-subj-shadow",
      kind: "fact",
      text: "SUBJ_FLD_SHADOW_PATH shadow summary",
      points: [],
      tags: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      hits: 0,
      provenanceClass: "peer_synced",
      subject: "/etc/shadow",
    });

    const rawSecret = "sk-proj-1234567890abcdefghijklmnop";
    const mSafeWithSecretRes = await memory.save({
      kind: "fact",
      text: "SUBJ_FLD_SAFE_POS public project preference",
      provenanceClass: "owner_direct",
      subject: `owner-${rawSecret}`,
      field: rawSecret,
      value: "TypeScript",
    });
    const mSafeWithSecret = mSafeWithSecretRes.memory;

    const blockedIds = [
      mSubFin.memory.id,
      mSubPriv.memory.id,
      mFldBank.memory.id,
      extRec.id,
      mFldSsh.id,
      mSubShadow.id,
    ];
    const exclBlockedTexts = [
      "SUBJ_FLD_FIN_PATH",
      "SUBJ_FLD_BANK_DOMAIN",
      "SUBJ_FLD_EXT_URL",
      "SUBJ_FLD_SSH_PATH",
    ];
    const allBlockedTexts = [...exclBlockedTexts, "SUBJ_FLD_PRIV_PATH", "SUBJ_FLD_SHADOW_PATH"];

    // Recall.hybridSearch
    const recall = new recallMod.Recall(memory, null, store, { exclusionPolicy: exclPolicy });
    const recallRes = await recall.hybridSearch("SUBJ_FLD", {
      allowLexicalFallback: true,
      limit: 20,
      exclusionPolicy: exclPolicy,
    });
    const recallJoined = recallRes.results.map((r) => r.memory.text).join("\n");
    for (const blk of exclBlockedTexts) {
      expect(recallJoined).not.toContain(blk);
    }
    expect(recallJoined).toContain("SUBJ_FLD_SAFE_POS");

    // exportMemoryBundle
    const exported = await expMod.exportMemoryBundle({
      dataDir: sb2.dataDir,
      store,
      memoryStore: memory,
      exclusionPolicy: exclPolicy,
    });
    const exportedDump = JSON.stringify(exported);
    for (const blk of exclBlockedTexts) {
      expect(exportedDump).not.toContain(blk);
    }
    expect(exportedDump).toContain("SUBJ_FLD_SAFE_POS");
    expect(exportedDump).not.toContain(rawSecret);

    // MemorySyncBridge pushLocalChanges (exclusion + scrubField on subject/field)
    const nodeAKeys = peerMod.generatePeerKeypair("node-a");
    const syncEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: nodeAKeys.privateKeyPem,
      publicKeyPem: nodeAKeys.publicKeyPem,
      sharedSecret: Buffer.alloc(32, 7),
    });
    const syncBridge = new syncMod.MemorySyncBridge({
      store,
      memoryStore: memory,
      syncEngine,
      exclusionPolicy: exclPolicy,
    });
    await syncBridge.pushLocalChanges();
    const syncedRecs = syncEngine.allRecords(false);
    const syncedDump = JSON.stringify(syncedRecs);
    for (const blk of exclBlockedTexts) {
      expect(syncedDump).not.toContain(blk);
    }
    expect(syncedDump).toContain("SUBJ_FLD_SAFE_POS");
    expect(syncedDump).not.toContain(rawSecret);
    const safeSynced = syncedRecs.find((r) => r.key === mSafeWithSecret.id);
    expect(safeSynced).toBeDefined();

    // Remote peer pushing excluded subject/field must be rejected by applyRemoteChanges
    const nodeBKeys = peerMod.generatePeerKeypair("node-b");
    const remoteEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-b",
      privateKeyPem: nodeBKeys.privateKeyPem,
      publicKeyPem: nodeBKeys.publicKeyPem,
      trustedPeers: { "node-a": nodeAKeys.publicKeyPem },
      sharedSecret: Buffer.alloc(32, 7),
    });
    const localWithPeerEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: nodeAKeys.privateKeyPem,
      publicKeyPem: nodeAKeys.publicKeyPem,
      trustedPeers: { "node-b": nodeBKeys.publicKeyPem },
      sharedSecret: Buffer.alloc(32, 7),
    });
    remoteEngine.put("remote-subj-fin", "memory", {
      id: "remote-subj-fin",
      kind: "fact",
      text: "REMOTE_SUBJ_FIN",
      points: [],
      tags: [],
      subject: "~/finance/tax.pdf",
    });
    remoteEngine.put("remote-field-bank", "memory", {
      id: "remote-field-bank",
      kind: "fact",
      text: "REMOTE_FIELD_BANK",
      points: [],
      tags: [],
      field: "bank.example.com",
    });
    expect(localWithPeerEngine.importEncryptedEnvelope(remoteEngine.exportEncryptedEnvelope()).ok).toBe(
      true,
    );
    const peerBridge = new syncMod.MemorySyncBridge({
      store,
      memoryStore: memory,
      syncEngine: localWithPeerEngine,
      exclusionPolicy: exclPolicy,
    });
    const pullRes = await peerBridge.applyRemoteChanges();
    expect(pullRes.rejected).toBeGreaterThanOrEqual(2);
    expect(memory.all().some((m) => m.text === "REMOTE_SUBJ_FIN")).toBe(false);
    expect(memory.all().some((m) => m.text === "REMOTE_FIELD_BANK")).toBe(false);

    // McpServer (with ExclusionPolicy & privateDirs)
    const mcpToken = "t5-subj-mcp-token";
    const mcpSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb2.dataDir,
      bearerToken: mcpToken,
      memory,
      exclusionPolicy: exclPolicy,
      policyContext: { workspace: sb2.workspaceDir, home: sb.homeDir, privateDirs: [privDir] },
    });
    sb2.onDispose(async () => {
      if (typeof mcpSrv.close === "function") await mcpSrv.close();
      else if (typeof mcpSrv.stop === "function") await mcpSrv.stop();
    });
    const mcpSearch = await requestLocalApi<{ result?: unknown }>(mcpSrv.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "SUBJ_FLD", limit: 25 } },
      },
    });
    const mcpDump = JSON.stringify(mcpSearch.json().result ?? {});
    for (const blk of allBlockedTexts) {
      expect(mcpDump).not.toContain(blk);
    }
    expect(mcpDump).toContain("SUBJ_FLD_SAFE_POS");
    for (const blkId of blockedIds) {
      const mcpGet = await requestLocalApi<{ error?: unknown }>(mcpSrv.baseUrl ?? "", "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "memory_get", arguments: { id: blkId } },
        },
      });
      expect(mcpGet.json().error).toBeDefined();
    }

    // McpServer WITHOUT ExclusionPolicy still blocks privateDir / .ssh in subject & field
    const noExclMcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb2.dataDir,
      bearerToken: mcpToken,
      memory,
      policyContext: { workspace: sb2.workspaceDir, home: sb.homeDir, privateDirs: [privDir] },
    });
    sb2.onDispose(async () => {
      if (typeof noExclMcp.close === "function") await noExclMcp.close();
      else if (typeof noExclMcp.stop === "function") await noExclMcp.stop();
    });
    const noExclMcpSearch = await requestLocalApi<{ result?: unknown }>(noExclMcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "SUBJ_FLD", limit: 25 } },
      },
    });
    const noExclMcpDump = JSON.stringify(noExclMcpSearch.json().result ?? {});
    expect(noExclMcpDump).not.toContain("SUBJ_FLD_PRIV_PATH");
    expect(noExclMcpDump).not.toContain("SUBJ_FLD_SSH_PATH");
    expect(noExclMcpDump).not.toContain("SUBJ_FLD_SHADOW_PATH");
    expect(noExclMcpDump).toContain("SUBJ_FLD_SAFE_POS");
    expect(mSubShadow.id).toBe("ext-subj-shadow");

    // LocalApiServer (with ExclusionPolicy & without)
    const apiToken = "t5-subj-api-token";
    const apiSrv = new apiMod.LocalApiServer({
      bearerToken: apiToken,
      memory,
      exclusionPolicy: exclPolicy,
      policyContext: { workspace: sb2.workspaceDir, home: sb.homeDir, privateDirs: [privDir] },
    });
    await apiSrv.start();
    sb2.onDispose(async () => {
      await apiSrv.stop();
    });
    const apiSearch = await requestLocalApi(apiSrv.baseUrl ?? "", "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "SUBJ_FLD", limit: 25 },
    });
    expect(apiSearch.status).toBe(200);
    for (const blk of allBlockedTexts) {
      expect(apiSearch.text).not.toContain(blk);
    }
    expect(apiSearch.text).toContain("SUBJ_FLD_SAFE_POS");

    const noExclApi = new apiMod.LocalApiServer({
      bearerToken: apiToken,
      memory,
      policyContext: { workspace: sb2.workspaceDir, home: sb.homeDir, privateDirs: [privDir] },
    });
    await noExclApi.start();
    sb2.onDispose(async () => {
      await noExclApi.stop();
    });
    const noExclApiSearch = await requestLocalApi(noExclApi.baseUrl ?? "", "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "SUBJ_FLD", limit: 25 },
    });
    expect(noExclApiSearch.status).toBe(200);
    expect(noExclApiSearch.text).not.toContain("SUBJ_FLD_PRIV_PATH");
    expect(noExclApiSearch.text).not.toContain("SUBJ_FLD_SSH_PATH");
    expect(noExclApiSearch.text).not.toContain("SUBJ_FLD_SHADOW_PATH");
    expect(noExclApiSearch.text).toContain("SUBJ_FLD_SAFE_POS");

    // HybridPipeline (even when Recall has NO ExclusionPolicy, DataRoutingPolicy blocks ~/finance/** in subject/field)
    const recallNoExcl = new recallMod.Recall(memory, null, store);
    const cloudPayloads: string[] = [];
    const localAdapter = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local ok",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local ok",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local 9B",
        getContextWindow: () => 16_384,
      },
      "local-9b",
    );
    const cloudAdapter = new providersMod.AnthropicAdapter({
      apiKey: "sk-ant-t5-subj-fld",
      fetchImpl: async (_url: string, init?: { body?: unknown }) => {
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud ok." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const routingPolicy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb2.workspaceDir,
      includeDefaults: true,
    });
    const pipeline = new hybridMod.HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: routingPolicy,
      recall: recallNoExcl,
      home: sb.homeDir,
    });
    const hpRes = await pipeline.run({
      taskId: "t5-hp-subj-fld",
      query: "SUBJ_FLD",
      useRecall: true,
      maxItemsForBrief: 10,
    });
    // No saved memory goes to an off-machine model, not even SUBJ_FLD_SAFE_POS (it used to):
    // the local model answers, and nothing is sent.
    expect(hpRes.usedCloud).toBe(false);
    expect(cloudPayloads).toHaveLength(0);
  });

  it("screens ScreenTimelineConnector.recordActivity title against ExclusionPolicy BEFORE mutating entries(), SQLite screen_timeline, or MemoryStore", async () => {
    const sb = await makeSandbox("t5-screen-timeline-excl");
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const stMod = await probeTargetModule<ScreenTimelineModuleLike>(
      "src/core/memoryConnectors/screenTimeline.ts",
      "ScreenTimelineConnector",
      ["ScreenTimelineConnector"],
    );
    if (
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof stMod.ScreenTimelineConnector !== "function"
    ) {
      throw new Error("Missing ExclusionPolicy or ScreenTimelineConnector exports.");
    }

    const store = await openTestStore(sb);
    sb.onDispose(() => store.close());
    const memory = await openTestMemory(sb, store);

    const policy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
      urls: ["https://bank.example.com/*"],
    });

    const timeline = new stMod.ScreenTimelineConnector({
      dataDir: sb.dataDir,
      memoryStore: memory,
      store,
      exclusionPolicy: policy,
      enabled: true,
    });
    await timeline.start();

    const blockedTitles = [
      "tax.pdf - ~/finance/tax.pdf",
      "Review %7e/finance/tax.pdf",
      "Account - https://bank.example.com/statements",
      "Bank Login - bank.example.com",
      "Key edit ~/.ssh/id_rsa",
    ];
    for (const badTitle of blockedTitles) {
      const res = await timeline.recordActivity({
        app: "org.kde.kate",
        title: badTitle,
        timestamp: "2026-12-02T01:00:00.000Z",
      });
      expect(res.persisted, `Expected persisted=false for title="${badTitle}"`).toBe(false);
    }

    expect(timeline.entries()).toEqual([]);
    const hasTable1 = Boolean(
      store.one<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'screen_timeline'",
      ),
    );
    expect(
      hasTable1 ? (store.one<{ n: number }>("SELECT COUNT(*) AS n FROM screen_timeline")?.n ?? 0) : 0,
    ).toBe(0);
    expect(memory.all()).toEqual([]);

    // Even when ScreenTimelineConnector itself has NO ExclusionPolicy, if MemoryStore carries an ExclusionPolicy,
    // neither timeline.entries() nor SQLite screen_timeline may retain the entry.
    const sbNoConnExcl = await makeSandbox("t5-screen-timeline-mem-excl");
    const store2 = await openTestStore(sbNoConnExcl);
    sbNoConnExcl.onDispose(() => store2.close());
    const memory2 = await openTestMemory(sbNoConnExcl, store2);
    (memory2 as unknown as { setExclusionPolicy?: (p: unknown) => void }).setExclusionPolicy?.(
      policy,
    );
    const timeline2 = new stMod.ScreenTimelineConnector({
      dataDir: sbNoConnExcl.dataDir,
      memoryStore: memory2,
      store: store2,
      enabled: true,
    });
    await timeline2.start();
    const blockedByMemPolicy = await timeline2.recordActivity({
      app: "org.kde.kate",
      title: "notes - ~/finance/tax.pdf",
      timestamp: "2026-12-02T01:05:00.000Z",
    });
    expect(blockedByMemPolicy.persisted).toBe(false);
    expect(timeline2.entries()).toEqual([]);
    const hasTable2 = Boolean(
      store2.one<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'screen_timeline'",
      ),
    );
    expect(
      hasTable2 ? (store2.one<{ n: number }>("SELECT COUNT(*) AS n FROM screen_timeline")?.n ?? 0) : 0,
    ).toBe(0);
    expect(memory2.all()).toEqual([]);

    // Positive control: benign title stays strictly in RAM entries() and NEVER writes to SQLite or MemoryStore (F18c)
    const okRes = await timeline.recordActivity({
      app: "org.kde.kate",
      title: "architecture-notes.md (C++ / Rust)",
      timestamp: "2026-12-02T01:10:00.000Z",
    });
    expect(okRes.persisted).toBe(false);
    expect(timeline.entries()).toHaveLength(1);
    const hasTableAfterOk = Boolean(
      store.one<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'screen_timeline'",
      ),
    );
    expect(
      hasTableAfterOk
        ? (store.one<{ n: number }>("SELECT COUNT(*) AS n FROM screen_timeline")?.n ?? 0)
        : 0,
    ).toBe(0);
    expect(memory.search("architecture-notes", 5)).toEqual([]);

    // Retroactive rule hides matching title from timeline.entries()
    const ok2 = await timeline.recordActivity({
      app: "org.kde.kate",
      title: "notes on secret-retro.local",
      timestamp: "2026-12-02T01:12:00.000Z",
    });
    expect(ok2.persisted).toBe(false);
    expect(timeline.entries()).toHaveLength(2);
    policy.addRule({ urls: ["secret-retro.local"] });
    expect(timeline.entries()).toHaveLength(1);
    expect(timeline.entries()[0]?.title).toContain("architecture-notes.md");
  });

  it("fails closed in CrossDeviceDispatcher when HouseholdIsolationManager is enabled and deviceId is unregistered spoofing role=owner", async () => {
    const sb = await makeSandbox("t5-crossdev-household-failclosed");
    const hhMod = await probeTargetModule<HouseholdModuleLike>(
      "src/core/household.ts",
      "HouseholdIsolationManager",
      ["HouseholdIsolationManager"],
    );
    const cdMod = await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
    if (
      typeof hhMod.HouseholdIsolationManager !== "function" ||
      typeof cdMod.CrossDeviceDispatcher !== "function" ||
      typeof cdMod.CrossDevicePolicyError !== "function"
    ) {
      throw new Error("Missing HouseholdIsolationManager or CrossDeviceDispatcher exports.");
    }

    const household = new hhMod.HouseholdIsolationManager({ enabled: true });
    household.registerProfile({
      userId: "owner-1",
      displayName: "Owner",
      role: "owner",
      deviceIds: ["dev-owner"],
      memoryNamespace: "owner",
      calendarIds: [],
    });
    household.registerProfile({
      userId: "member-1",
      displayName: "Alex",
      role: "member",
      deviceIds: ["dev-member"],
      memoryNamespace: "alex",
      calendarIds: [],
    });

    const dispatcher = new cdMod.CrossDeviceDispatcher({
      household,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      // Handlers, so what the gates let through runs (a command with none is refused).
      commandHandlers: { export_render: () => ({ rendered: true }) },
      cameraTransport: async (req: { purpose: string; requestId: string }) => ({
        ok: true,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary: "Captured scan",
      }),
    });

    // Unregistered / unpaired device spoofing role="owner" MUST be rejected across all 3 methods
    await expect(
      dispatcher.dispatchCommand({
        command: "export_render",
        params: { path: "out.png" },
        deviceId: "rogue-unpaired-dev",
        role: "owner",
        authSource: "paired_device",
      }),
    ).rejects.toThrow(cdMod.CrossDevicePolicyError);

    await expect(
      dispatcher.borrowCamera({
        purpose: "document_scan",
        deviceId: "rogue-unpaired-dev",
        role: "owner",
        authSource: "paired_device",
      }),
    ).rejects.toThrow(cdMod.CrossDevicePolicyError);

    await expect(
      dispatcher.handoff({
        from: "desktop",
        to: "mobile",
        summary: "Rogue handoff",
        deviceId: "rogue-unpaired-dev",
        role: "owner",
        authSource: "paired_device",
      }),
    ).rejects.toThrow(cdMod.CrossDevicePolicyError);

    // Registered member spoofing role="owner" MUST also be rejected
    await expect(
      dispatcher.dispatchCommand({
        command: "export_render",
        params: { path: "out.png" },
        deviceId: "dev-member",
        role: "owner",
      }),
    ).rejects.toThrow(cdMod.CrossDevicePolicyError);
    await expect(
      dispatcher.borrowCamera({
        purpose: "snapshot",
        deviceId: "dev-member",
        role: "owner",
      }),
    ).rejects.toThrow(cdMod.CrossDevicePolicyError);
    await expect(
      dispatcher.handoff({
        from: "desktop",
        to: "mobile",
        deviceId: "dev-member",
        role: "owner",
      }),
    ).rejects.toThrow(cdMod.CrossDevicePolicyError);

    // Genuinely registered owner device succeeds across all 3 methods
    const cmdOk = await dispatcher.dispatchCommand({
      command: "export_render",
      params: { path: "out.png" },
      deviceId: "dev-owner",
    });
    expect(cmdOk.ok).toBe(true);

    const camOk = await dispatcher.borrowCamera({
      purpose: "document_scan",
      deviceId: "dev-owner",
    });
    expect(camOk.ok).toBe(true);

    const handoffOk = await dispatcher.handoff({
      from: "desktop",
      to: "mobile",
      summary: "Legit owner handoff",
      deviceId: "dev-owner",
    });
    expect(handoffOk.ok).toBe(true);

    // Non-household (enabled: false) mode still permits unpaired deviceId (while still blocking voice_campp)
    const nonHouseholdDispatcher = new cdMod.CrossDeviceDispatcher({
      household: new hhMod.HouseholdIsolationManager({ enabled: false }),
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      commandHandlers: {
        status: () => ({ state: "idle" }),
        export_render: () => ({ rendered: true }),
      },
    });
    const nonHhOk = await nonHouseholdDispatcher.dispatchCommand({
      command: "status",
      deviceId: "local-unpaired-dev",
    });
    expect(nonHhOk.ok).toBe(true);
    await expect(
      nonHouseholdDispatcher.dispatchCommand({
        command: "export_render",
        deviceId: "local-unpaired-dev",
        authSource: "voice_campp",
      }),
    ).rejects.toThrow(cdMod.CrossDevicePolicyError);
  });

  it("blocks @/+ composite path-chains in CapabilityGrantStore.match while preserving c++ and @org paths", async () => {
    const sb = await makeSandbox("t5-grant-at-plus-chain");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    if (typeof grantsMod.CapabilityGrantStore !== "function") {
      throw new Error("Missing CapabilityGrantStore.");
    }

    const pubDir = join(sb.homeDir, "public");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(join(pubDir, "c++"), { recursive: true });
    await mkdir(join(pubDir, "@org"), { recursive: true });
    await mkdir(finDir, { recursive: true });
    await writeFile(join(pubDir, "a.txt"), "pub", "utf8");
    await writeFile(join(pubDir, "c++", "notes.txt"), "cpp", "utf8");
    await writeFile(join(pubDir, "@org", "notes.txt"), "org", "utf8");
    await writeFile(join(finDir, "tax.pdf"), "tax", "utf8");

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t5-at-plus",
      tools: ["files_read"],
      pathGlobs: ["~/public/**"],
      maxInvocations: 10,
    });

    const blockedChains = [
      `${pubDir}/a.txt@${finDir}/tax.pdf`,
      `${pubDir}/a.txt+~/finance/tax.pdf`,
      `${pubDir}/a.txt@%7e/finance/tax.pdf`,
      `${pubDir}/a.txt@file%3a/~/finance/tax.pdf`,
    ];
    for (const chained of blockedChains) {
      expect(
        grants.match({
          taskId: "t5-at-plus",
          toolName: "files_read",
          paths: [chained],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        }),
        `Expected null grant match for ${chained}`,
      ).toBeNull();
    }

    expect(
      grants.match({
        taskId: "t5-at-plus",
        toolName: "files_read",
        paths: [`${pubDir}/c++/notes.txt`],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).not.toBeNull();
    expect(
      grants.match({
        taskId: "t5-at-plus",
        toolName: "files_read",
        paths: [`${pubDir}/@org/notes.txt`],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).not.toBeNull();
  });
});
