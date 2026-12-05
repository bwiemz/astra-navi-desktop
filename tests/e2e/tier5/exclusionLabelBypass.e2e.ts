import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  measureCpuTime,
  openTestMemory,
  openTestStore,
  probeContractTarget,
  probeTargetModule,
  requestLocalApi,
  type E2eSandbox,
} from "../harness.ts";
import { consentGivenGate } from "../../helpers/consentGate.ts";

interface LocalApiServerLike {
  readonly baseUrl: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface McpServerLike {
  readonly baseUrl?: string;
  close?(): Promise<void>;
  stop?(): Promise<void>;
}

// The DoS checks guard against CPU exhaustion: their payloads are built to make the exclusion
// scans do super-linear work (regex backtracking, or the O(n^3) path scan that used about 6 s of
// CPU per request at n = 1000 before its fix), which blocks the event loop. The servers run in
// this process, so the bound is on the CPU time of the thread serving them: a wall-clock bound
// of the same size also counts time the machine spent on other work, and failed under load
// (260 ms) with nothing wrong.
const DOS_CPU_BUDGET_MS = 250;
// The CPU bound does not see work moved off this thread (a worker, libuv's pool), so a loose
// wall-clock backstop stays as well: far above load noise (at most about 700 ms seen with every
// core oversubscribed twice over) and far below the seconds the O(n^3) scan took.
const DOS_WALL_BACKSTOP_MS = 2_000;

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

describe("Tier 5 Adversarial — Arbitrary label:/%2f... URL Exclusion Bypass Defense", () => {
  it("blocks target/link/href/note:/%2fchase.com/login across CascadeAwareSession, LocalApiServer, and McpServer", async () => {
    const sb = await makeSandbox("t5-label-bypass");

    const apiMod = await probeContractTarget<{
      LocalApiServer?: new (opts: Record<string, unknown>) => LocalApiServerLike;
    }>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<{
      createMcpServer?: (opts: Record<string, unknown>) => Promise<McpServerLike>;
    }>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (opts: Record<string, unknown>) => unknown;
    }>(CONTRACT_TARGETS.exclusionPolicy);
    const routerMod = await probeTargetModule<{
      ModelRouter?: new (opts: Record<string, unknown>) => {
        createSessionForTask(opts: Record<string, unknown>): {
          session: { prompt(text: string): Promise<string> };
        };
      };
    }>("src/core/modelRouter.ts", "ModelRouter", ["ModelRouter"]);
    const drpMod = await probeContractTarget<{
      DataRoutingPolicy?: new () => unknown;
    }>(CONTRACT_TARGETS.dataRoutingPolicy);
    const cascadeMod = await probeTargetModule<{
      DEFAULT_CASCADE_CONFIG?: Record<string, unknown>;
    }>("src/core/cascade.ts", "Cascade", ["DEFAULT_CASCADE_CONFIG"]);
    const providersMod = await probeTargetModule<{
      LocalLlamaAdapter?: new (opts: Record<string, unknown>) => unknown;
      AnthropicAdapter?: new (opts: Record<string, unknown>) => unknown;
    }>("src/core/providers/index.ts", "Providers", ["LocalLlamaAdapter", "AnthropicAdapter"]);
    const epMod = await probeTargetModule<{
      EpisodicGraph?: new (store: unknown) => {
        recordEpisode(input: Record<string, unknown>): void;
      };
    }>("src/core/episodic.ts", "EpisodicGraph", ["EpisodicGraph"]);

    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof routerMod.ModelRouter !== "function" ||
      typeof drpMod.DataRoutingPolicy !== "function" ||
      !cascadeMod.DEFAULT_CASCADE_CONFIG ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof providersMod.AnthropicAdapter !== "function" ||
      typeof epMod.EpisodicGraph !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    // 1. CascadeAwareSession must refuse cloud escalation for arbitrary <label>:/%2fchase.com/login
    const cloudFetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ type: "text", text: "cloud-escalated" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const cloud = new providersMod.AnthropicAdapter({
      apiKey: "sk-ant-t5-e2e",
      fetchImpl: cloudFetchSpy,
    });
    const local = new providersMod.LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local-draft",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const router = new routerMod.ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, cloud],
      dataRoutingPolicy: new drpMod.DataRoutingPolicy(),
      initialBindings: [
        {
          taskId: "default",
          provider: "local-llama",
          modelId: "local-9b",
          pinnedAt: new Date().toISOString(),
        },
      ],
      escalationTarget: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
      cascadeConfig: { ...cascadeMod.DEFAULT_CASCADE_CONFIG, enabled: true, escalateOnMultiStep: true },
    });

    for (const label of ["target", "link", "href", "note"]) {
      const { session } = router.createSessionForTask({
        taskId: `t5-e2e-${label}`,
        systemPrompt: "sys",
      });
      await session.prompt(`First check ${label}:/%2fchase.com/login and then report step by step`);
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();

    // Positive control: benign multi-step prompt with target:/%2fexample.com/docs escalates
    const { session: benignSession } = router.createSessionForTask({
      taskId: "t5-e2e-benign",
      systemPrompt: "sys",
    });
    const escalated = await benignSession.prompt("First check target:/%2fexample.com/docs and then report step by step");
    expect(escalated).toBe("cloud-escalated");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(1);

    // 2. LocalApiServer and McpServer filter arbitrary <label>:/%2fchase.com/login records
    const store = await openTestStore(sb);
    sb.onDispose(async () => {
      store.close();
    });
    const memory = await openTestMemory(sb);
    const episodic = new epMod.EpisodicGraph(store);
    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    await memory.save({
      kind: "fact",
      text: "T5_E2E_SAFE_FACT",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: "T5_E2E_BYPASS_TARGET target:/%2fchase.com/login",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:t5-e2e",
      activeApp: "browser",
      mode: "active",
      summary: "T5_E2E_BYPASS_LINK link:/%2fchase.com/login",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:t5-e2e-safe",
      activeApp: "browser",
      mode: "active",
      summary: "T5_E2E_SAFE_EPISODE href:/%2fexample.com/docs",
    });

    const apiToken = "t5-label-api-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const apiRes = await requestLocalApi<{
      memories: Array<{ text: string }>;
      episodes: Array<{ summary: string }>;
    }>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "T5_E2E_", limit: 20 },
    });
    expect(apiRes.status).toBe(200);
    const apiBody = JSON.stringify(apiRes.json());
    expect(apiBody).toContain("T5_E2E_SAFE_FACT");
    expect(apiBody).toContain("T5_E2E_SAFE_EPISODE");
    expect(apiBody).not.toContain("T5_E2E_BYPASS_TARGET");
    expect(apiBody).not.toContain("T5_E2E_BYPASS_LINK");

    const mcpToken = "t5-label-mcp-token";
    const mcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      bearerToken: mcpToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof mcp.close === "function") await mcp.close();
      else if (typeof mcp.stop === "function") await mcp.stop();
    });

    const mcpMemRes = await requestLocalApi<Record<string, unknown>>(mcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "T5_E2E_" } },
      },
    });
    const mcpMemText = JSON.stringify(mcpMemRes.json());
    expect(mcpMemText).toContain("T5_E2E_SAFE_FACT");
    expect(mcpMemText).not.toContain("T5_E2E_BYPASS_TARGET");
    expect(mcpMemText).not.toContain("T5_E2E_BYPASS_LINK");
  });

  it("blocks multi-slash & encoded-slash banking URL prefixes across ExclusionPolicy, DataRoutingPolicy, MemoryStore, LocalApiServer, McpServer, MemorySyncBridge, and CascadeAwareSession without benign false positives or ReDoS", async () => {
    const sb = await makeSandbox("t5-gap2-multi-slash");

    const apiMod = await probeContractTarget<{
      LocalApiServer?: new (opts: Record<string, unknown>) => LocalApiServerLike;
    }>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<{
      createMcpServer?: (opts: Record<string, unknown>) => Promise<McpServerLike>;
    }>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (opts: Record<string, unknown>) => {
        isExcluded(target: { url?: string }): boolean;
        isMemoryExcluded(mem: { text?: string }): boolean;
      };
    }>(CONTRACT_TARGETS.exclusionPolicy);
    const drpMod = await probeContractTarget<{
      DataRoutingPolicy?: new (opts?: Record<string, unknown>) => {
        evaluate(input: Record<string, unknown>): { allowed: boolean; matchedRuleId?: string };
        evaluateAsync(input: Record<string, unknown>): Promise<{ allowed: boolean; matchedRuleId?: string }>;
      };
    }>(CONTRACT_TARGETS.dataRoutingPolicy);
    const memMod = await probeTargetModule<{
      MemoryStore?: new (
        file: string,
        store?: unknown,
        opts?: Record<string, unknown>,
      ) => {
        load(): Promise<void>;
        save(input: Record<string, unknown>): Promise<{ memory: { id: string } }>;
      };
    }>("src/core/memory.ts", "MemoryStore", ["MemoryStore"]);
    const syncMod = await probeContractTarget<{
      MemorySyncBridge?: new (opts: Record<string, unknown>) => {
        pushLocalChanges(): Promise<{ exported: number; skipped: number; tombstones: number }>;
      };
      loadOrCreateUserSyncIdentity?: (nodeId: string, dataDir: string) => {
        ed25519PrivateKeyPem: string;
        ed25519PublicKeyPem: string;
      };
    }>(CONTRACT_TARGETS.memorySyncBridge);
    const peerMod = await probeTargetModule<{
      PeerStateSyncEngine?: new (opts: Record<string, unknown>) => {
        allRecords(includeDeleted?: boolean): unknown[];
      };
    }>("src/core/peerSync.ts", "PeerStateSyncEngine", ["PeerStateSyncEngine"]);
    const routerMod = await probeTargetModule<{
      ModelRouter?: new (opts: Record<string, unknown>) => {
        createSessionForTask(opts: Record<string, unknown>): {
          session: { prompt(text: string): Promise<string> };
        };
      };
    }>("src/core/modelRouter.ts", "ModelRouter", ["ModelRouter"]);
    const cascadeMod = await probeTargetModule<{
      DEFAULT_CASCADE_CONFIG?: Record<string, unknown>;
    }>("src/core/cascade.ts", "Cascade", ["DEFAULT_CASCADE_CONFIG"]);
    const providersMod = await probeTargetModule<{
      LocalLlamaAdapter?: new (opts: Record<string, unknown>) => unknown;
      OpenAiAdapter?: new (opts: Record<string, unknown>) => unknown;
    }>("src/core/providers/index.ts", "Providers", ["LocalLlamaAdapter", "OpenAiAdapter"]);

    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof drpMod.DataRoutingPolicy !== "function" ||
      typeof memMod.MemoryStore !== "function" ||
      typeof syncMod.MemorySyncBridge !== "function" ||
      typeof syncMod.loadOrCreateUserSyncIdentity !== "function" ||
      typeof peerMod.PeerStateSyncEngine !== "function" ||
      typeof routerMod.ModelRouter !== "function" ||
      !cascadeMod.DEFAULT_CASCADE_CONFIG ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof providersMod.OpenAiAdapter !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });
    const drp = new drpMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    const bypassVectors = [
      "target:/%2f%2fchase.com/login",
      "url:/%2f%2fchase.com/login",
      "href:/%2f%2fchase.com/login",
      "target:/%2f%5cchase.com/login",
      "target:%2f%2f%2fchase.com/login",
      "target:/%252f%252fchase.com/login",
      "https:/%2f%2fchase.com/login",
      "https://%2fchase.com/login",
      "target:https:/%2f%2fchase.com/login",
      "https:/%2fchase.com/login",
      "http:/%2f%2fchase.com/login",
      "https://%5cchase.com/login",
    ];
    const benignControls = [
      "//usr/bin/env",
      "/%2fusr/bin/env",
      "/var/www/README.md",
      "%2fvar%2fwww%2fREADME.md",
    ];

    // 1. Direct ExclusionPolicy & DataRoutingPolicy checks
    for (const u of bypassVectors) {
      expect(exclusionPolicy.isExcluded({ url: u }), `isExcluded:${u}`).toBe(true);
      expect(exclusionPolicy.isMemoryExcluded({ text: `note ${u}` }), `isMemoryExcluded:${u}`).toBe(true);
      expect(drp.evaluate({ urls: [u], targetLocality: "remote-internet" }).allowed, `drpSync:${u}`).toBe(false);
      expect(
        (await drp.evaluateAsync({ urls: [u], targetLocality: "remote-internet" })).allowed,
        `drpAsync:${u}`,
      ).toBe(false);
    }
    for (const b of benignControls) {
      expect(exclusionPolicy.isExcluded({ url: b }), `benignUrl:${b}`).toBe(false);
      expect(exclusionPolicy.isMemoryExcluded({ text: `see ${b}` }), `benignMem:${b}`).toBe(false);
      expect(drp.evaluate({ urls: [b], targetLocality: "remote-internet" }).allowed, `benignDrp:${b}`).toBe(true);
    }

    // 2. CascadeAwareSession must refuse cloud escalation on all vectors while allowing benign POSIX paths
    const cloudFetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "cloud-escalated" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const cloud = new providersMod.OpenAiAdapter({
      apiKey: "sk-oai-t5-gap2",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      fetchImpl: cloudFetchSpy,
    });
    const local = new providersMod.LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local-draft",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const router = new routerMod.ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, cloud],
      dataRoutingPolicy: drp,
      initialBindings: [
        { taskId: "default", provider: "local-llama", modelId: "local-9b", pinnedAt: new Date().toISOString() },
      ],
      escalationTarget: { provider: "openai", modelId: "gpt-4o" },
      cascadeConfig: { ...cascadeMod.DEFAULT_CASCADE_CONFIG, enabled: true, escalateOnMultiStep: true },
    });
    for (const [idx, u] of bypassVectors.entries()) {
      const { session } = router.createSessionForTask({
        taskId: `t5-gap2-cascade-${idx}`,
        systemPrompt: "sys",
      });
      await session.prompt(`First check ${u} and then report step by step`);
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();

    const { session: okSession } = router.createSessionForTask({
      taskId: "t5-gap2-benign",
      systemPrompt: "sys",
    });
    expect(
      await okSession.prompt("First check /%2fusr/bin/env and /var/www/README.md and then report step by step"),
    ).toBe("cloud-escalated");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(1);

    // 3. Save-time MemoryStore rejection + retroactive LocalApiServer/McpServer/MemorySyncBridge filtering
    const store = await openTestStore(sb);
    sb.onDispose(async () => {
      store.close();
    });
    const policiedMem = new memMod.MemoryStore(join(sb.dataDir, "policied-memory.json"), store, {
      exclusionPolicy,
    });
    await policiedMem.load();
    await expect(
      policiedMem.save({
        kind: "fact",
        text: "GAP2_SAVE_BLOCK target:/%2f%2fchase.com/login",
        provenanceClass: "owner_direct",
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });

    // Seed un-policied store for retroactive filtering across API, MCP, and MemorySyncBridge
    const rawMemory = await openTestMemory(sb);
    await rawMemory.save({
      kind: "fact",
      text: "GAP2_SAFE_FACT //usr/bin/env /%2fusr/bin/env /var/www/README.md",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    for (const [idx, u] of bypassVectors.entries()) {
      await rawMemory.save({
        kind: "fact",
        text: `GAP2_BYPASS_${idx} ${u}`,
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }

    const apiToken = "t5-gap2-api-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      memory: rawMemory,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const apiRes = await requestLocalApi<Record<string, unknown>>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "GAP2_", limit: 50 },
    });
    expect(apiRes.status).toBe(200);
    const apiText = JSON.stringify(apiRes.json());
    expect(apiText).toContain("GAP2_SAFE_FACT");
    expect(apiText).not.toContain("GAP2_BYPASS_");

    const dosTimed = await measureCpuTime(() =>
      requestLocalApi<Record<string, unknown>>(api.baseUrl, "/v1/memory/search", {
        method: "POST",
        bearerToken: apiToken,
        body: { query: ":/a".repeat(1000), limit: 10 },
      }),
    );
    expect(dosTimed.value.status).toBe(200);
    expect(
      dosTimed.cpuMs,
      `DoS search CPU ms (wall ${dosTimed.wallMs.toFixed(0)} ms)`,
    ).toBeLessThan(DOS_CPU_BUDGET_MS);
    expect(dosTimed.wallMs, "wall ms").toBeLessThan(DOS_WALL_BACKSTOP_MS);

    const mcpToken = "t5-gap2-mcp-token";
    const mcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      bearerToken: mcpToken,
      memory: rawMemory,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof mcp.close === "function") await mcp.close();
      else if (typeof mcp.stop === "function") await mcp.stop();
    });

    const mcpRes = await requestLocalApi<Record<string, unknown>>(mcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "GAP2_" } },
      },
    });
    const mcpText = JSON.stringify(mcpRes.json());
    expect(mcpText).toContain("GAP2_SAFE_FACT");
    expect(mcpText).not.toContain("GAP2_BYPASS_");

    const id = syncMod.loadOrCreateUserSyncIdentity("node-gap2", sb.dataDir);
    const syncEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-gap2",
      sharedSecret: new Uint8Array(32).fill(7),
      privateKeyPem: id.ed25519PrivateKeyPem,
      publicKeyPem: id.ed25519PublicKeyPem,
    });
    const syncBridge = new syncMod.MemorySyncBridge({
      dataDir: sb.dataDir,
      store,
      memoryStore: rawMemory,
      syncEngine,
      exclusionPolicy,
    });
    const pushed = await syncBridge.pushLocalChanges();
    expect(pushed.exported).toBe(1);
    expect(pushed.skipped).toBe(bypassVectors.length);
    const exportedStr = JSON.stringify(syncEngine.allRecords(false));
    expect(exportedStr).toContain("GAP2_SAFE_FACT");
    expect(exportedStr).not.toContain("GAP2_BYPASS_");
  });

  it("blocks GAP-3 (%25%32%66, multi-label) and GAP-4 (WHATWG \\t/\\n/\\r inside URLs) across ExclusionPolicy, DataRoutingPolicy, MemoryStore, MemorySyncBridge, LocalApiServer, McpServer, CascadeAwareSession, and LocalEngine.sideQuestion", async () => {
    const sb = await makeSandbox("t5-gap3-gap4");

    const apiMod = await probeContractTarget<{
      LocalApiServer?: new (opts: Record<string, unknown>) => LocalApiServerLike;
    }>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<{
      createMcpServer?: (opts: Record<string, unknown>) => Promise<McpServerLike>;
    }>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (opts: Record<string, unknown>) => {
        isExcluded(target: { url?: string }): boolean;
        isMemoryExcluded(mem: { text?: string; sourceExcerpt?: string }): boolean;
      };
    }>(CONTRACT_TARGETS.exclusionPolicy);
    const drpMod = await probeContractTarget<{
      DataRoutingPolicy?: new (opts?: Record<string, unknown>) => {
        evaluate(input: Record<string, unknown>): { allowed: boolean; matchedRuleId?: string };
        evaluateAsync(input: Record<string, unknown>): Promise<{ allowed: boolean; matchedRuleId?: string }>;
      };
    }>(CONTRACT_TARGETS.dataRoutingPolicy);
    const memMod = await probeTargetModule<{
      MemoryStore?: new (
        file: string,
        store?: unknown,
        opts?: Record<string, unknown>,
      ) => {
        load(): Promise<void>;
        save(input: Record<string, unknown>): Promise<{ memory: { id: string } }>;
        get(id: string): unknown;
      };
    }>("src/core/memory.ts", "MemoryStore", ["MemoryStore"]);
    const syncMod = await probeContractTarget<{
      MemorySyncBridge?: new (opts: Record<string, unknown>) => {
        pushLocalChanges(): Promise<{ exported: number; skipped: number; tombstones: number }>;
        applyRemoteChanges(): Promise<{ applied: number; rejected: number }>;
      };
      loadOrCreateUserSyncIdentity?: (nodeId: string, dataDir: string) => {
        ed25519PrivateKeyPem: string;
        ed25519PublicKeyPem: string;
      };
    }>(CONTRACT_TARGETS.memorySyncBridge);
    const peerMod = await probeTargetModule<{
      PeerStateSyncEngine?: new (opts: Record<string, unknown>) => {
        put(key: string, namespace: string, value: unknown, updatedAtMs?: number): void;
        allRecords(includeDeleted?: boolean): unknown[];
        exportEncryptedEnvelope(): unknown;
      };
      generatePeerKeypair?: (nodeId: string) => { privateKeyPem: string; publicKeyPem: string };
    }>("src/core/peerSync.ts", "PeerStateSyncEngine", ["PeerStateSyncEngine", "generatePeerKeypair"]);
    const engineMod = await probeTargetModule<{
      LocalEngine?: new (opts: Record<string, unknown>) => {
        sideQuestion(instructions: string, text: string): Promise<string | null>;
      };
    }>("src/core/engine.ts", "LocalEngine", ["LocalEngine"]);
    const privMod = await probeTargetModule<{
      extractHostnameFromUrlLike?: (raw: string) => string | null;
      isBankingUrl?: (raw: string) => boolean;
    }>("src/core/privacyDefaults.ts", "privacyDefaults", [
      "extractHostnameFromUrlLike",
      "isBankingUrl",
    ]);

    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof drpMod.DataRoutingPolicy !== "function" ||
      typeof memMod.MemoryStore !== "function" ||
      typeof syncMod.MemorySyncBridge !== "function" ||
      typeof peerMod.PeerStateSyncEngine !== "function" ||
      typeof peerMod.generatePeerKeypair !== "function" ||
      typeof engineMod.LocalEngine !== "function" ||
      typeof privMod.extractHostnameFromUrlLike !== "function" ||
      typeof privMod.isBankingUrl !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });
    const drp = new drpMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    // 1. GAP-3 direct URL vectors
    const gap3Vectors = [
      "https://%25%32%66chase.com/login",
      "https://%25%35%63chase.com/login",
      "target:/%25%32%66%25%32%66chase.com/login",
      "target:url://chase.com/login",
      "target:url:/%2f%2fchase.com/login",
      "a:b:https://chase.com/login",
    ];
    for (const u of gap3Vectors) {
      expect(privMod.extractHostnameFromUrlLike(u), `host:${u}`).toBe("chase.com");
      expect(privMod.isBankingUrl(u), `bank:${u}`).toBe(true);
      expect(exclusionPolicy.isExcluded({ url: u }), `excl:${u}`).toBe(true);
      expect(drp.evaluate({ urls: [u], targetLocality: "remote-internet" }).allowed, `drp:${u}`).toBe(false);
      expect(
        (await drp.evaluateAsync({ urls: [u], targetLocality: "remote-internet" })).allowed,
        `drpAsync:${u}`,
      ).toBe(false);
    }

    // 2. GAP-4 MemoryStore.save + MemorySyncBridge push/apply + LocalApiServer/McpServer filtering
    const store = await openTestStore(sb);
    sb.onDispose(async () => {
      store.close();
    });
    const policiedMem = new memMod.MemoryStore(join(sb.dataDir, "gap34-policied.json"), store, {
      exclusionPolicy,
    });
    await policiedMem.load();

    const gap4Prompts = [
      "Login at https://cha\tse.com/login",
      "Login at https://cha\nse.com/login",
      "Login at https://cha\r\nse.com/login",
      "Login at http://cha\tse.com/login",
      "Login at target://cha\tse.com/login",
      "Login at //cha\tse.com/login",
    ];
    for (const txt of gap4Prompts) {
      expect(exclusionPolicy.isMemoryExcluded({ text: txt }), `memExcl:${JSON.stringify(txt)}`).toBe(true);
      await expect(
        policiedMem.save({ kind: "fact", text: txt, provenanceClass: "owner_direct" }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }

    const rawMemory = await openTestMemory(sb);
    await rawMemory.save({
      kind: "fact",
      text: "GAP34_SAFE_FACT Visit https://example.com\nand read docs",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    for (const [idx, u] of [...gap3Vectors, ...gap4Prompts].entries()) {
      await rawMemory.save({
        kind: "fact",
        text: `GAP34_BYPASS_${idx} ${u}`,
        tags: [u],
        sourceExcerpt: u,
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }

    const apiToken = "t5-gap34-api-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      memory: rawMemory,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const apiRes = await requestLocalApi<Record<string, unknown>>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "GAP34_", limit: 50 },
    });
    expect(apiRes.status).toBe(200);
    const apiText = JSON.stringify(apiRes.json());
    expect(apiText).toContain("GAP34_SAFE_FACT");
    expect(apiText).not.toContain("GAP34_BYPASS_");

    const mcpToken = "t5-gap34-mcp-token";
    const mcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      bearerToken: mcpToken,
      memory: rawMemory,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof mcp.close === "function") await mcp.close();
      else if (typeof mcp.stop === "function") await mcp.stop();
    });

    const mcpRes = await requestLocalApi<Record<string, unknown>>(mcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "GAP34_" } },
      },
    });
    const mcpText = JSON.stringify(mcpRes.json());
    expect(mcpText).toContain("GAP34_SAFE_FACT");
    expect(mcpText).not.toContain("GAP34_BYPASS_");

    // MemorySyncBridge pushLocalChanges & applyRemoteChanges
    const kpLocal = peerMod.generatePeerKeypair("node-gap34-local");
    const kpPeer = peerMod.generatePeerKeypair("node-gap34-peer");
    const shared = new Uint8Array(32).fill(9);
    const localSync = new peerMod.PeerStateSyncEngine({
      nodeId: "node-gap34-local",
      sharedSecret: shared,
      privateKeyPem: kpLocal.privateKeyPem,
      publicKeyPem: kpLocal.publicKeyPem,
      trustedPeers: { "node-gap34-peer": kpPeer.publicKeyPem },
    });
    const remoteSync = new peerMod.PeerStateSyncEngine({
      nodeId: "node-gap34-peer",
      sharedSecret: shared,
      privateKeyPem: kpPeer.privateKeyPem,
      publicKeyPem: kpPeer.publicKeyPem,
      trustedPeers: { "node-gap34-local": kpLocal.publicKeyPem },
    });
    const syncBridge = new syncMod.MemorySyncBridge({
      dataDir: sb.dataDir,
      store,
      memoryStore: rawMemory,
      syncEngine: localSync,
      exclusionPolicy,
    });
    const pushed = await syncBridge.pushLocalChanges();
    expect(pushed.exported).toBe(1);
    expect(pushed.skipped).toBe(gap3Vectors.length + gap4Prompts.length);

    remoteSync.put("remote-gap4-tab", "memory", {
      id: "remote-gap4-tab",
      kind: "fact",
      text: "Login https://cha\tse.com/login",
    });
    remoteSync.put("remote-gap3-hex", "memory", {
      id: "remote-gap3-hex",
      kind: "fact",
      text: "Check https://%25%32%66chase.com/login",
    });
    remoteSync.put("remote-benign-tab", "memory", {
      id: "remote-benign-tab",
      kind: "fact",
      text: "https://safe.com\tnotes",
    });
    (localSync as unknown as { importEncryptedEnvelope(env: unknown): { ok: boolean } }).importEncryptedEnvelope(
      remoteSync.exportEncryptedEnvelope(),
    );
    const pulled = await syncBridge.applyRemoteChanges();
    expect(pulled.applied).toBe(1);
    expect(pulled.rejected).toBe(2);
    const allIds = new Set(
      rawMemory.all(undefined, { includeExcluded: true }).map((m) => m.id),
    );
    expect(allIds.has("remote-benign-tab")).toBe(true);
    expect(allIds.has("remote-gap4-tab")).toBe(false);
    expect(allIds.has("remote-gap3-hex")).toBe(false);

    // 3. LocalEngine.sideQuestion blocks GAP-3 & GAP-4 while allowing benign multi-line/tabbed prose
    const cloudFetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "cloud-ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const engine = new engineMod.LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(sb.dataDir, "models"),
      dataRoutingPolicy: drp,
      exclusionPolicy,
      inference: {
        provider: "openai-compatible",
        baseUrl: "https://api.example.invalid/v1",
        model: "gpt-test",
        apiKey: "sk-test-t5-gap34",
      },
      home: sb.homeDir,
      userName: "alice",
      fetchImpl: cloudFetchSpy,
    });
    for (const payload of [...gap3Vectors, ...gap4Prompts]) {
      await expect(engine.sideQuestion("Summarize", `Check ${payload}`)).rejects.toMatchObject({
        name: "DataRoutingPolicyViolationError",
      });
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();
    expect(await engine.sideQuestion("Summarize", "Visit https://example.com\nand read docs")).toBe(
      "cloud-ok",
    );
    expect(await engine.sideQuestion("Summarize", "https://safe.com\tnotes")).toBe("cloud-ok");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(2);
  });

  it("blocks GAP-5 (WHATWG whitespace, wrapper labels, and nested hex-encoded file: URIs) across ExclusionPolicy, DataRoutingPolicy, MemoryStore.save, LocalEngine.sideQuestion, LocalApiServer, and McpServer while preserving file:///tmp/pub/readme.md", async () => {
    const sb = await makeSandbox("t5-gap5-file-uri");

    const apiMod = await probeContractTarget<{
      LocalApiServer?: new (opts: Record<string, unknown>) => LocalApiServerLike;
    }>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<{
      createMcpServer?: (opts: Record<string, unknown>) => Promise<McpServerLike>;
    }>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (opts: Record<string, unknown>) => {
        isExcluded(target: { url?: string; path?: string }): boolean;
        isMemoryExcluded(mem: { text?: string; sourceExcerpt?: string; tags?: readonly string[] }): boolean;
      };
    }>(CONTRACT_TARGETS.exclusionPolicy);
    const drpMod = await probeContractTarget<{
      DataRoutingPolicy?: new (opts?: Record<string, unknown>) => {
        evaluate(input: Record<string, unknown>): { allowed: boolean; matchedRuleId?: string };
        evaluateAsync(input: Record<string, unknown>): Promise<{ allowed: boolean; matchedRuleId?: string }>;
      };
    }>(CONTRACT_TARGETS.dataRoutingPolicy);
    const memMod = await probeTargetModule<{
      MemoryStore?: new (
        file: string,
        store?: unknown,
        opts?: Record<string, unknown>,
      ) => {
        load(): Promise<void>;
        save(input: Record<string, unknown>): Promise<{ memory: { id: string } }>;
      };
    }>("src/core/memory.ts", "MemoryStore", ["MemoryStore"]);
    const engineMod = await probeTargetModule<{
      LocalEngine?: new (opts: Record<string, unknown>) => {
        sideQuestion(instructions: string, text: string): Promise<string | null>;
      };
    }>("src/core/engine.ts", "LocalEngine", ["LocalEngine"]);

    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof drpMod.DataRoutingPolicy !== "function" ||
      typeof memMod.MemoryStore !== "function" ||
      typeof engineMod.LocalEngine !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
    });
    const drp = new drpMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    const homeNoSlash = sb.homeDir.replace(/^\/+/, "");
    const homeBs = homeNoSlash.replace(/\//g, "\\");
    const gap5Vectors = [
      `f\tile://${sb.homeDir}/.ssh/id_rsa`,
      `f\rile://${sb.homeDir}/.ssh/id_rsa`,
      `f\nile://${sb.homeDir}/.ssh/id_rsa`,
      `file://${sb.homeDir}/fi\tnance/q4.csv`,
      `target:file://${sb.homeDir}/.ssh/id_rsa`,
      `a:b:file://${sb.homeDir}/.ssh/id_rsa`,
      `file%3a///${homeNoSlash}/.ssh/id_rsa`,
      `file%253a///${homeNoSlash}/.ssh/id_rsa`,
      `file%25%33%61///${homeNoSlash}/.ssh/id_rsa`,
      `file:/%2f%2f${homeNoSlash}/.ssh/id_rsa`,
      `file:\\${homeNoSlash}/.ssh/id_rsa`,
      `file:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      `f\tile:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      `target:file:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      `file:%5c%5c%5c${homeNoSlash}/.ssh/id_rsa`,
      `file:%25%35%63%25%35%63%25%35%63${homeNoSlash}/.ssh/id_rsa`,
      `file:\\\\\\${homeBs}\\.ssh\\id_rsa`,
      `file:/\\${homeNoSlash}/.ssh/id_rsa`,
    ];

    // 1. Direct ExclusionPolicy & DataRoutingPolicy
    for (const v of gap5Vectors) {
      expect(exclusionPolicy.isExcluded({ url: v }), `exclUrl:${JSON.stringify(v)}`).toBe(true);
      expect(exclusionPolicy.isExcluded({ path: v }), `exclPath:${JSON.stringify(v)}`).toBe(true);
      expect(
        exclusionPolicy.isMemoryExcluded({ text: `Check ${v}` }),
        `exclMem:${JSON.stringify(v)}`,
      ).toBe(true);
      expect(
        drp.evaluate({ urls: [v], targetLocality: "remote-internet" }).allowed,
        `drpSync:${JSON.stringify(v)}`,
      ).toBe(false);
      expect(
        (await drp.evaluateAsync({ urls: [v], targetLocality: "remote-internet" })).allowed,
        `drpAsync:${JSON.stringify(v)}`,
      ).toBe(false);
    }

    // Benign controls
    expect(exclusionPolicy.isExcluded({ url: "file:///tmp/pub/readme.md" })).toBe(false);
    expect(exclusionPolicy.isExcluded({ url: "file:\\\\\\tmp\\pub\\readme.md" })).toBe(false);
    expect(exclusionPolicy.isExcluded({ url: "\\\\server\\share\\public.txt" })).toBe(false);
    expect(exclusionPolicy.isExcluded({ path: "\\\\server\\share\\public.txt" })).toBe(false);
    expect(exclusionPolicy.isMemoryExcluded({ text: "See\nfile:///tmp/pub/readme.md" })).toBe(false);
    expect(exclusionPolicy.isMemoryExcluded({ text: "See\nfile:\\\\\\tmp\\pub\\readme.md" })).toBe(false);
    expect(
      (await drp.evaluateAsync({ urls: ["file:///tmp/pub/readme.md"], targetLocality: "remote-internet" }))
        .allowed,
    ).toBe(true);
    expect(
      (
        await drp.evaluateAsync({
          urls: ["file:\\\\\\tmp\\pub\\readme.md"],
          targetLocality: "remote-internet",
        })
      ).allowed,
    ).toBe(true);

    // 2. MemoryStore.save rejects GAP-5 vectors
    const store = await openTestStore(sb);
    sb.onDispose(async () => {
      store.close();
    });
    const policiedMem = new memMod.MemoryStore(join(sb.dataDir, "gap5-policied.json"), store, {
      exclusionPolicy,
    });
    await policiedMem.load();
    for (const v of gap5Vectors) {
      await expect(
        policiedMem.save({ kind: "fact", text: `Save ${v}`, provenanceClass: "owner_direct" }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }

    // 3. LocalEngine.sideQuestion blocks all GAP-5 vectors while allowing benign file:///tmp/pub/readme.md and file:\\\tmp\pub\readme.md
    const cloudFetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "cloud-ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const engine = new engineMod.LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(sb.dataDir, "models"),
      dataRoutingPolicy: drp,
      exclusionPolicy,
      inference: {
        provider: "openai-compatible",
        baseUrl: "https://api.example.invalid/v1",
        model: "gpt-test",
        apiKey: "sk-test-t5-gap5",
      },
      home: sb.homeDir,
      userName: "alice",
      fetchImpl: cloudFetchSpy,
    });
    for (const v of [
      ...gap5Vectors,
      `See!\nf\tile://${sb.homeDir}/.ssh/id_rsa`,
      `See\nf\tile:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
    ]) {
      await expect(engine.sideQuestion("Summarize", `Check ${v}`)).rejects.toMatchObject({
        name: "DataRoutingPolicyViolationError",
      });
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();
    expect(await engine.sideQuestion("Summarize", "See\nfile:///tmp/pub/readme.md")).toBe("cloud-ok");
    expect(await engine.sideQuestion("Summarize", "See\nfile:\\\\\\tmp\\pub\\readme.md")).toBe("cloud-ok");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(2);

    // 4. LocalApiServer & McpServer retroactively filter seeded GAP-5 records
    const rawMemory = await openTestMemory(sb);
    await rawMemory.save({
      kind: "fact",
      text: "GAP5_E2E_SAFE See\nfile:///tmp/pub/readme.md and file:\\\\\\tmp\\pub\\readme.md",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    for (const [idx, v] of gap5Vectors.entries()) {
      await rawMemory.save({
        kind: "fact",
        text: `GAP5_E2E_BYPASS_${idx}`,
        tags: [v],
        sourceExcerpt: v,
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }

    const apiToken = "t5-gap5-api-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      memory: rawMemory,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const apiRes = await requestLocalApi<Record<string, unknown>>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "GAP5_E2E_", limit: 50 },
    });
    expect(apiRes.status).toBe(200);
    const apiText = JSON.stringify(apiRes.json());
    expect(apiText).toContain("GAP5_E2E_SAFE");
    expect(apiText).not.toContain("GAP5_E2E_BYPASS_");

    const dosTimed = await measureCpuTime(async () => {
      const dosRes = await requestLocalApi<Record<string, unknown>>(
        api.baseUrl,
        "/v1/memory/search",
        {
          method: "POST",
          bearerToken: apiToken,
          body: { query: `file://${"a\tb".repeat(1000)}`, limit: 10 },
        },
      );
      expect(dosRes.status).toBe(200);
      const dosBsRes = await requestLocalApi<Record<string, unknown>>(
        api.baseUrl,
        "/v1/memory/search",
        {
          method: "POST",
          bearerToken: apiToken,
          body: { query: `file:\\\\\\${"a\tb".repeat(1000)}`, limit: 10 },
        },
      );
      expect(dosBsRes.status).toBe(200);
    });
    expect(
      dosTimed.cpuMs,
      `DoS searches CPU ms (wall ${dosTimed.wallMs.toFixed(0)} ms)`,
    ).toBeLessThan(DOS_CPU_BUDGET_MS);
    expect(dosTimed.wallMs, "wall ms").toBeLessThan(DOS_WALL_BACKSTOP_MS);

    const mcpToken = "t5-gap5-mcp-token";
    const mcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      bearerToken: mcpToken,
      memory: rawMemory,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof mcp.close === "function") await mcp.close();
      else if (typeof mcp.stop === "function") await mcp.stop();
    });

    const mcpRes = await requestLocalApi<Record<string, unknown>>(mcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "GAP5_E2E_" } },
      },
    });
    const mcpText = JSON.stringify(mcpRes.json());
    expect(mcpText).toContain("GAP5_E2E_SAFE");
    expect(mcpText).not.toContain("GAP5_E2E_BYPASS_");
  });

  it("blocks mixed-case HomeMixed/finance/q4.csv backslash/obfuscated file: URI tags across MemoryStore.save, MemorySyncBridge, LocalApiServer, and McpServer while allowing benign controls", async () => {
    const sb = await makeSandbox("t5-mixed-case-tags");
    const homeMixed = join(sb.homeDir, "HomeMixed");
    const homeNoSlash = homeMixed.replace(/^\/+/, "");
    const homeBs = homeNoSlash.replace(/\//g, "\\");

    const apiMod = await probeContractTarget<{
      LocalApiServer?: new (opts: Record<string, unknown>) => LocalApiServerLike;
    }>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<{
      createMcpServer?: (opts: Record<string, unknown>) => Promise<McpServerLike>;
    }>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (opts: Record<string, unknown>) => {
        isMemoryExcluded(mem: { text?: string; sourceExcerpt?: string; tags?: readonly string[] }): boolean;
      };
    }>(CONTRACT_TARGETS.exclusionPolicy);
    const memMod = await probeTargetModule<{
      MemoryStore?: new (
        file: string,
        store?: unknown,
        opts?: Record<string, unknown>,
      ) => {
        load(): Promise<void>;
        save(input: Record<string, unknown>): Promise<{ memory: { id: string; tags: string[] } }>;
      };
    }>("src/core/memory.ts", "MemoryStore", ["MemoryStore"]);
    const syncMod = await probeContractTarget<{
      MemorySyncBridge?: new (opts: Record<string, unknown>) => {
        pushLocalChanges(): Promise<{ exported: number; skipped: number; tombstones: number }>;
      };
      loadOrCreateUserSyncIdentity?: (nodeId: string, dataDir: string) => {
        ed25519PrivateKeyPem: string;
        ed25519PublicKeyPem: string;
      };
    }>(CONTRACT_TARGETS.memorySyncBridge);
    const peerMod = await probeTargetModule<{
      PeerStateSyncEngine?: new (opts: Record<string, unknown>) => {
        allRecords(includeDeleted?: boolean): unknown[];
      };
    }>("src/core/peerSync.ts", "PeerStateSyncEngine", ["PeerStateSyncEngine"]);

    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof memMod.MemoryStore !== "function" ||
      typeof syncMod.MemorySyncBridge !== "function" ||
      typeof syncMod.loadOrCreateUserSyncIdentity !== "function" ||
      typeof peerMod.PeerStateSyncEngine !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: homeMixed,
      workspace: homeMixed,
      paths: ["~/finance/**"],
    });

    const mixedVectors = [
      `file:\\\\\\${homeBs}\\finance\\q4.csv`,
      `f\tile:///${homeNoSlash}/finance/q4.csv`,
      `f\tile:\\\\\\${homeBs}\\finance\\q4.csv`,
      `target:file:///${homeNoSlash}/finance/q4.csv`,
      `target:file:\\\\\\${homeBs}\\finance\\q4.csv`,
      `file%3a///${homeNoSlash}/finance/q4.csv`,
      `file:%5c%5c%5c${homeNoSlash}/finance/q4.csv`,
    ];
    const benignControls = [
      "file:///tmp/pub/readme.md",
      "file:\\\\\\tmp\\pub\\readme.md",
      "\\\\server\\share\\public.txt",
      "\\\\?\\C:\\Users\\Public\\readme.txt",
    ];

    const store = await openTestStore(sb);
    sb.onDispose(async () => {
      store.close();
    });
    const policiedMem = new memMod.MemoryStore(join(sb.dataDir, "mixed-policied.json"), store, {
      exclusionPolicy,
    });
    await policiedMem.load();

    for (const tag of mixedVectors) {
      expect(exclusionPolicy.isMemoryExcluded({ text: "Saved bookmark", tags: [tag] }), `direct:${tag}`).toBe(
        true,
      );
      await expect(
        policiedMem.save({
          kind: "fact",
          text: "Saved bookmark",
          tags: [tag],
          provenanceClass: "owner_direct",
        }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }
    for (const [idx, tag] of benignControls.entries()) {
      const res = await policiedMem.save({
        kind: "fact",
        text: `Saved benign bookmark ${idx}`,
        tags: [tag, "Project"],
        provenanceClass: "owner_direct",
      });
      expect(res.memory.tags).toEqual([tag, "project"]);
    }

    // Seed un-policied store with tag-only mixed-case vectors for retroactive LocalApiServer, McpServer, and MemorySyncBridge
    const rawMemory = await openTestMemory(sb);
    for (const [idx, tag] of benignControls.entries()) {
      await rawMemory.save({
        kind: "fact",
        text: `MIXED_E2E_SAFE_${idx}`,
        tags: [tag, "Project"],
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }
    for (const [idx, tag] of mixedVectors.entries()) {
      await rawMemory.save({
        kind: "fact",
        text: `MIXED_E2E_BLOCK_${idx}`,
        tags: [tag],
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }

    const apiToken = "t5-mixed-api-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      memory: rawMemory,
      exclusionPolicy,
      policyContext: { workspace: homeMixed, home: homeMixed },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const apiRes = await requestLocalApi<Record<string, unknown>>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "MIXED_E2E_", limit: 50 },
    });
    expect(apiRes.status).toBe(200);
    const apiText = JSON.stringify(apiRes.json());
    for (let idx = 0; idx < benignControls.length; idx += 1) {
      expect(apiText).toContain(`MIXED_E2E_SAFE_${idx}`);
    }
    for (let idx = 0; idx < mixedVectors.length; idx += 1) {
      expect(apiText).not.toContain(`MIXED_E2E_BLOCK_${idx}`);
    }

    const mcpToken = "t5-mixed-mcp-token";
    const mcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      bearerToken: mcpToken,
      memory: rawMemory,
      exclusionPolicy,
      policyContext: { workspace: homeMixed, home: homeMixed },
    });
    sb.onDispose(async () => {
      if (typeof mcp.close === "function") await mcp.close();
      else if (typeof mcp.stop === "function") await mcp.stop();
    });

    const mcpRes = await requestLocalApi<Record<string, unknown>>(mcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "MIXED_E2E_" } },
      },
    });
    const mcpText = JSON.stringify(mcpRes.json());
    for (let idx = 0; idx < benignControls.length; idx += 1) {
      expect(mcpText).toContain(`MIXED_E2E_SAFE_${idx}`);
    }
    for (let idx = 0; idx < mixedVectors.length; idx += 1) {
      expect(mcpText).not.toContain(`MIXED_E2E_BLOCK_${idx}`);
    }

    const id = syncMod.loadOrCreateUserSyncIdentity("node-mixed-e2e", sb.dataDir);
    const syncEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-mixed-e2e",
      sharedSecret: new Uint8Array(32).fill(11),
      privateKeyPem: id.ed25519PrivateKeyPem,
      publicKeyPem: id.ed25519PublicKeyPem,
    });
    const syncBridge = new syncMod.MemorySyncBridge({
      dataDir: sb.dataDir,
      store,
      memoryStore: rawMemory,
      syncEngine,
      exclusionPolicy,
    });
    const pushed = await syncBridge.pushLocalChanges();
    expect(pushed.exported).toBe(benignControls.length);
    expect(pushed.skipped).toBe(mixedVectors.length);
    const exportedStr = JSON.stringify(syncEngine.allRecords(false));
    for (let idx = 0; idx < benignControls.length; idx += 1) {
      expect(exportedStr).toContain(`MIXED_E2E_SAFE_${idx}`);
    }
    for (let idx = 0; idx < mixedVectors.length; idx += 1) {
      expect(exportedStr).not.toContain(`MIXED_E2E_BLOCK_${idx}`);
    }
  });
});
