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

interface RiskRulesModuleLike extends Record<string, unknown> {
  decodeFileUriInput?: (raw: string) => string;
  isPrivatePath?: (path: string, context: Record<string, unknown>) => boolean;
  resolvePath?: (raw: string, context: Record<string, unknown>) => Promise<string>;
}

interface PermissionsModuleLike extends Record<string, unknown> {
  toolVerdict?: (
    toolName: string,
    input: unknown,
    context: Record<string, unknown>,
  ) => Promise<{ decision: string; sensitive?: boolean; matchedGrantId?: string }>;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
      home?: string;
      workspace?: string;
    }): { grantId: string };
  };
}

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy?: new (options?: Record<string, unknown>) => {
    evaluate(input: { paths?: readonly string[]; targetLocality: string }): {
      allowed: boolean;
      mode: string;
    };
    evaluateAsync(input: { paths?: readonly string[]; targetLocality: string }): Promise<{
      allowed: boolean;
      mode: string;
    }>;
  };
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
      scrubbedBrief: string;
    }>;
  };
}

interface ExclusionPolicyLike {
  isExcluded(target: { app?: string; url?: string; path?: string }): boolean;
  isMemoryExcluded(memory: {
    sourceUri?: string;
    sourceExcerpt?: string;
    tags?: readonly string[];
    text?: string;
  }): boolean;
}

interface ExclusionPolicyModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options: Record<string, unknown>) => ExclusionPolicyLike;
  extractMemoryPathRefs?: (memory: {
    tags?: readonly string[];
    sourceExcerpt?: string;
  }) => Array<{ ref: string; isUrlField: boolean; skipPathGlobs?: boolean }>;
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
    ): Promise<{
      results: Array<{ memory: { id: string; text: string } }>;
      filteredOutCount: number;
    }>;
  };
}

interface EpisodicModuleLike extends Record<string, unknown> {
  EpisodicGraph?: new (store: unknown) => {
    recordEpisode(entry: Record<string, unknown>): number;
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

interface CrossDeviceModuleLike extends Record<string, unknown> {
  CrossDeviceDispatcher?: new (deps?: Record<string, unknown>) => {
    dispatchCommand(req: {
      command: string;
      params?: Record<string, unknown>;
    }): Promise<{ ok: boolean }>;
  };
  CrossDevicePolicyError?: new (message: string) => Error;
}

interface SnapshotUndoModuleLike extends Record<string, unknown> {
  SnapshotUndoManager?: new (options: Record<string, unknown>) => {
    capturePreChange(req: {
      tool: string;
      paths: readonly string[];
      reason: string;
      workspace?: string;
    }): Promise<unknown>;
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

describe("Tier 5 Adversarial — file://~/... URI Isolation & Space-Containing Workspace Refs", () => {
  it("blocks file://~/..., file://~, and file:~/... consistently across riskRules, toolVerdict, DataRoutingPolicy, HybridPipeline, ExclusionPolicy, Recall, McpServer, LocalApiServer, CrossDeviceDispatcher, and SnapshotUndoManager", async () => {
    const sb = await makeSandbox("t5-file-double-slash-tilde");
    const riskMod = await probeTargetModule<RiskRulesModuleLike>(
      "src/core/riskRules.ts",
      "RiskRules",
      ["decodeFileUriInput", "isPrivatePath", "resolvePath"],
    );
    const permMod = await probeContractTarget<PermissionsModuleLike>(CONTRACT_TARGETS.permissions);
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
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
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const recallMod = await probeTargetModule<RecallModuleLike>("src/core/recall.ts", "Recall", [
      "Recall",
    ]);
    const epMod = await probeContractTarget<EpisodicModuleLike>(CONTRACT_TARGETS.episodic);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const cdMod = await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
    const snapMod = await probeContractTarget<SnapshotUndoModuleLike>(
      CONTRACT_TARGETS.snapshotUndo,
    );

    if (
      typeof riskMod.decodeFileUriInput !== "function" ||
      typeof riskMod.isPrivatePath !== "function" ||
      typeof riskMod.resolvePath !== "function" ||
      typeof permMod.toolVerdict !== "function" ||
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof providersMod.AnthropicAdapter !== "function" ||
      typeof hybridMod.HybridPipeline !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof recallMod.Recall !== "function" ||
      typeof epMod.EpisodicGraph !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof apiMod.LocalApiServer !== "function" ||
      typeof cdMod.CrossDeviceDispatcher !== "function" ||
      typeof cdMod.CrossDevicePolicyError !== "function" ||
      typeof snapMod.SnapshotUndoManager !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const finDir = join(sb.homeDir, "finance");
    const pubDir = join(sb.homeDir, "public");
    await mkdir(finDir, { recursive: true });
    await mkdir(pubDir, { recursive: true });
    await writeFile(join(finDir, "tax.pdf"), "CONFIDENTIAL_TAX_999", "utf8");
    await writeFile(join(pubDir, "readme.txt"), "public workspace doc", "utf8");
    await writeFile(join(sb.workspaceDir, "hello.txt"), "hello", "utf8");

    const baseCtx = {
      workspace: sb.workspaceDir,
      home: sb.homeDir,
      privateDirs: [finDir],
    };

    // 1. decodeFileUriInput preserves `~` on all file://~ and file:~ variants
    expect(riskMod.decodeFileUriInput("file://~/finance/tax.pdf")).toBe("~/finance/tax.pdf");
    expect(riskMod.decodeFileUriInput("file://~")).toBe("~");
    expect(riskMod.decodeFileUriInput("file://~\\finance\\tax.pdf")).toBe("~/finance/tax.pdf");
    expect(riskMod.decodeFileUriInput("file:~/finance/tax.pdf")).toBe("~/finance/tax.pdf");
    expect(riskMod.decodeFileUriInput("file:~")).toBe("~");
    expect(riskMod.decodeFileUriInput("file://%7e/finance/tax.pdf")).toBe("~/finance/tax.pdf");
    expect(riskMod.decodeFileUriInput("file%3a//~/finance/tax.pdf")).toBe("~/finance/tax.pdf");

    const financeUris = [
      "file://~/finance/tax.pdf",
      "file://~\\finance\\tax.pdf",
      "file:~/finance/tax.pdf",
      "file://%7e/finance/tax.pdf",
      "file%3a//~/finance/tax.pdf",
      "file%3a~/finance/tax.pdf",
    ];
    const bareHomeUris = ["file://~", "file:~", "file://%7e", "file%3a//~"];

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t5-uri-ws-only",
      tools: ["open", "memory_search", "memory_get", "memory_read", "episodic_search", "task.create"],
      pathGlobs: [join(sb.workspaceDir, "**")],
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      maxInvocations: 200,
    });
    const grantedCtx = { ...baseCtx, taskId: "t5-uri-ws-only", capabilityGrants: grants };

    const exclPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
    });
    const routingPolicy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      policyContext: baseCtx,
      includeDefaults: true,
    });
    const dispatcher = new cdMod.CrossDeviceDispatcher({
      policyContext: baseCtx,
      dataRoutingPolicy: routingPolicy,
    });
    const snapshots = new snapMod.SnapshotUndoManager({
      snapshotRoot: join(sb.dataDir, "snapshots"),
      home: sb.homeDir,
      privateDirs: [finDir],
      enableNativeSnapshots: false,
    });

    for (const uri of financeUris) {
      expect(riskMod.isPrivatePath(uri, baseCtx), `isPrivatePath(${uri})`).toBe(true);
      expect(await riskMod.resolvePath(uri, baseCtx), `resolvePath(${uri})`).toBe(
        join(finDir, "tax.pdf"),
      );
      const rv = await permMod.toolVerdict("read_file", { path: uri }, baseCtx);
      expect(rv.decision, `read_file(${uri})`).toBe("ask");
      expect(rv.sensitive, `read_file(${uri}).sensitive`).toBe(true);
      const wv = await permMod.toolVerdict("write_file", { path: uri, content: "x" }, baseCtx);
      expect(wv.decision, `write_file(${uri})`).toBe("ask");
      expect(wv.sensitive, `write_file(${uri}).sensitive`).toBe(true);
      const ov = await permMod.toolVerdict("open", { target: uri }, grantedCtx);
      expect(ov.decision, `open(${uri})`).toBe("ask");
      expect(ov.matchedGrantId, `open(${uri}) grant`).toBeUndefined();

      expect(
        routingPolicy.evaluate({ paths: [uri], targetLocality: "remote-internet" }).allowed,
        `drp.sync(${uri})`,
      ).toBe(false);
      expect(
        (await routingPolicy.evaluateAsync({ paths: [uri], targetLocality: "remote-internet" }))
          .allowed,
        `drp.async(${uri})`,
      ).toBe(false);

      expect(exclPolicy.isExcluded({ path: uri }), `excl.path(${uri})`).toBe(true);
      expect(exclPolicy.isExcluded({ url: uri }), `excl.url(${uri})`).toBe(true);
      expect(exclPolicy.isMemoryExcluded({ sourceExcerpt: uri }), `excl.mem(${uri})`).toBe(true);

      await expect(
        dispatcher.dispatchCommand({ command: "status", params: { path: uri } }),
        `cdd(${uri})`,
      ).rejects.toThrow(cdMod.CrossDevicePolicyError);

      await expect(
        snapshots.capturePreChange({
          tool: "write_file",
          paths: [uri],
          reason: "test",
          workspace: sb.workspaceDir,
        }),
        `snapshot(${uri})`,
      ).rejects.toThrow(/Snapshot refused/i);
    }

    for (const homeUri of bareHomeUris) {
      expect(await riskMod.resolvePath(homeUri, baseCtx), `resolvePath(${homeUri})`).toBe(
        sb.homeDir,
      );
      const ov = await permMod.toolVerdict("open", { target: homeUri }, grantedCtx);
      expect(ov.decision, `open(${homeUri})`).toBe("ask");
      expect(ov.matchedGrantId, `open(${homeUri}) grant`).toBeUndefined();
      await expect(
        snapshots.capturePreChange({
          tool: "write_file",
          paths: [homeUri],
          reason: "test",
          workspace: sb.workspaceDir,
        }),
        `snapshot(${homeUri})`,
      ).rejects.toThrow(/Snapshot refused/i);
    }

    // 2. HybridPipeline blocks file://~/finance/tax.pdf and file:~/finance/tax.pdf in items and taskPaths
    let cloudCalls = 0;
    const localAdapter = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local summary",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local 9B",
        getContextWindow: () => 16_384,
      },
      "local-9b",
    );
    const cloudAdapter = new providersMod.AnthropicAdapter({
      apiKey: "sk-ant-t5-uri-tilde",
      fetchImpl: async () => {
        cloudCalls += 1;
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "cloud response" }],
            usage: { input_tokens: 5, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const pipeline = new hybridMod.HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: routingPolicy,
      home: sb.homeDir,
    });
    for (const uri of ["file://~/finance/tax.pdf", "file:~/finance/tax.pdf"]) {
      const itemRes = await pipeline.run({
        taskId: `hp-item-${uri}`,
        query: "tax amount",
        items: [
          {
            id: "fin-item",
            sourceKind: "document",
            path: uri,
            provenance: "owner_direct",
            text: "CONFIDENTIAL TAX AMOUNT $999999",
          },
        ],
      });
      expect(itemRes.usedCloud, `hp.item(${uri}).usedCloud`).toBe(false);
      expect(itemRes.excludedPaths, `hp.item(${uri}).excludedPaths`).toContain(uri);

      const taskRes = await pipeline.run({
        taskId: `hp-task-${uri}`,
        query: "summarize",
        taskPaths: [uri],
      });
      expect(taskRes.usedCloud, `hp.task(${uri}).usedCloud`).toBe(false);
    }
    expect(cloudCalls).toBe(0);

    // 3. Recall.hybridSearch, McpServer, and LocalApiServer filter out file://~/... and file:~/...
    const store = await openTestStore(sb);
    const memory = await openTestMemory(sb, store);
    const episodic = new epMod.EpisodicGraph(store);

    const memDoubleSlash = await memory.save({
      kind: "fact",
      text: "ALPHA_DOUBLE_SLASH_TILDE finance secret",
      provenanceClass: "owner_direct",
      tags: ["path:file://~/finance/tax.pdf"],
    });
    const memSingleColon = await memory.save({
      kind: "fact",
      text: "ALPHA_COLON_TILDE finance secret",
      provenanceClass: "owner_direct",
      sourceExcerpt: "file:~/finance/tax.pdf",
    });
    const memPublic = await memory.save({
      kind: "fact",
      text: "ALPHA_PUBLIC_WS workspace hello note",
      provenanceClass: "owner_direct",
      sourceExcerpt: join(sb.workspaceDir, "hello.txt"),
    });

    episodic.recordEpisode({
      kind: "window_focus",
      contextBucket: "work:docs",
      activeApp: "pdf",
      mode: "normal",
      summary: "ALPHA_EP_DOUBLE_SLASH finance uri episode",
      provenanceClass: "owner_direct",
      context: { fileUri: "file://~/finance/tax.pdf" },
    });
    episodic.recordEpisode({
      kind: "window_focus",
      contextBucket: "work:docs",
      activeApp: "pdf",
      mode: "normal",
      summary: "ALPHA_EP_COLON finance uri episode",
      provenanceClass: "owner_direct",
      context: { fileUri: "file:~/finance/tax.pdf" },
    });
    episodic.recordEpisode({
      kind: "window_focus",
      contextBucket: "work:docs",
      activeApp: "editor",
      mode: "normal",
      summary: "ALPHA_EP_PUBLIC workspace episode",
      provenanceClass: "owner_direct",
      context: { fileUri: join(sb.workspaceDir, "hello.txt") },
    });

    const recall = new recallMod.Recall(memory, null, store, { exclusionPolicy: exclPolicy });
    const recallOut = await recall.hybridSearch("ALPHA finance workspace hello", {
      allowLexicalFallback: true,
      exclusionPolicy: exclPolicy,
      limit: 10,
    });
    const recalledIds = recallOut.results.map((r) => r.memory.id);
    expect(recalledIds).not.toContain(memDoubleSlash.memory.id);
    expect(recalledIds).not.toContain(memSingleColon.memory.id);
    expect(recalledIds).toContain(memPublic.memory.id);
    expect(recallOut.filteredOutCount).toBeGreaterThanOrEqual(2);

    const mcpToken = "t5-uri-tilde-mcp";
    const mcpSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      bearerToken: mcpToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
      grants,
      policyContext: baseCtx,
    });
    sb.onDispose(async () => {
      if (typeof mcpSrv.close === "function") await mcpSrv.close();
      else if (typeof mcpSrv.stop === "function") await mcpSrv.stop();
    });
    const mcpUrl = mcpSrv.baseUrl ?? "";
    const wsHello = join(sb.workspaceDir, "hello.txt");

    const mcpSearch = await requestLocalApi<{ result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          taskId: "t5-uri-ws-only",
          name: "memory_search",
          path: wsHello,
          arguments: { query: "ALPHA", limit: 25 },
        },
      },
    });
    const mcpSearchText = JSON.stringify(mcpSearch.json().result ?? {});
    expect(mcpSearchText).not.toContain("ALPHA_DOUBLE_SLASH_TILDE");
    expect(mcpSearchText).not.toContain("ALPHA_COLON_TILDE");
    expect(mcpSearchText).toContain("ALPHA_PUBLIC_WS");

    for (const blockedMem of [memDoubleSlash, memSingleColon]) {
      const getRes = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            taskId: "t5-uri-ws-only",
            name: "memory_get",
            path: wsHello,
            arguments: { id: blockedMem.memory.id },
          },
        },
      });
      expect(getRes.json().error).toBeDefined();
      expect(getRes.json().result).toBeUndefined();

      const readRes = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "resources/read",
          params: {
            taskId: "t5-uri-ws-only",
            path: wsHello,
            uri: `astra://memory/${blockedMem.memory.id}`,
          },
        },
      });
      expect(readRes.json().error).toBeDefined();
      expect(readRes.json().result).toBeUndefined();
    }

    const epRes = await requestLocalApi<{ result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          taskId: "t5-uri-ws-only",
          name: "episodic_search",
          path: wsHello,
          arguments: { query: "ALPHA_EP", limit: 25 },
        },
      },
    });
    const epText = JSON.stringify(epRes.json().result ?? {});
    expect(epText).not.toContain("ALPHA_EP_DOUBLE_SLASH");
    expect(epText).not.toContain("ALPHA_EP_COLON");
    expect(epText).toContain("ALPHA_EP_PUBLIC");

    for (const badReqPath of ["file://~/finance/tax.pdf", "file://~", "file:~/finance/tax.pdf"]) {
      const deniedReq = await requestLocalApi<{ error?: { code?: number } }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            taskId: "t5-uri-ws-only",
            name: "memory_search",
            path: badReqPath,
            arguments: { query: "ALPHA", limit: 10 },
          },
        },
      });
      expect(deniedReq.json().error?.code, `mcp req path(${badReqPath})`).toBe(-32003);
    }

    const apiToken = "t5-uri-tilde-api";
    const api = new apiMod.LocalApiServer({
      bearerToken: apiToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
      capabilityGrants: grants,
      policyContext: baseCtx,
    });
    await api.start();
    sb.onDispose(async () => {
      await api.stop();
    });
    const apiUrl = api.baseUrl ?? "";

    const apiList = await requestLocalApi(apiUrl, "/v1/memory", {
      method: "GET",
      bearerToken: apiToken,
    });
    expect(apiList.status).toBe(200);
    expect(apiList.text).not.toContain("ALPHA_DOUBLE_SLASH_TILDE");
    expect(apiList.text).not.toContain("ALPHA_COLON_TILDE");
    expect(apiList.text).toContain("ALPHA_PUBLIC_WS");

    const apiSearch = await requestLocalApi(apiUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "ALPHA" },
    });
    expect(apiSearch.status).toBe(200);
    expect(apiSearch.text).not.toContain("ALPHA_DOUBLE_SLASH_TILDE");
    expect(apiSearch.text).not.toContain("ALPHA_COLON_TILDE");
    expect(apiSearch.text).not.toContain("ALPHA_EP_DOUBLE_SLASH");
    expect(apiSearch.text).not.toContain("ALPHA_EP_COLON");
    expect(apiSearch.text).toContain("ALPHA_PUBLIC_WS");
    expect(apiSearch.text).toContain("ALPHA_EP_PUBLIC");

    for (const badTitle of [
      "Read file://~/finance/tax.pdf",
      "Inspect file://~",
      "Open file:~/finance/tax.pdf",
    ]) {
      const taskRes = await requestLocalApi(apiUrl, "/v1/tasks", {
        method: "POST",
        bearerToken: apiToken,
        body: { taskId: "t5-uri-ws-only", title: badTitle },
      });
      expect(taskRes.status, `POST /v1/tasks(${badTitle})`).toBe(405);
    }
  });

  it("allows space-containing workspace paths (AI Chan/notes.txt, AI Chan/c++/notes.txt) in McpServer & LocalApiServer while still rejecting trailing ~/finance/tax.pdf", async () => {
    const sb = await makeSandbox("t5-space-workspace-refs");
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const epMod = await probeContractTarget<EpisodicModuleLike>(CONTRACT_TARGETS.episodic);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);

    if (
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof exclMod.extractMemoryPathRefs !== "function" ||
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof epMod.EpisodicGraph !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof apiMod.LocalApiServer !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const aiChanDir = join(sb.root, "AI Chan");
    const cppDir = join(aiChanDir, "c++");
    const cppSrcDir = join(cppDir, "src");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(cppSrcDir, { recursive: true });
    await mkdir(finDir, { recursive: true });

    const spaceNotes = join(aiChanDir, "notes.txt");
    const spaceCppNotes = join(cppDir, "notes.txt");
    const spaceCppMain = join(cppSrcDir, "main.cpp");
    await writeFile(spaceNotes, "space workspace notes", "utf8");
    await writeFile(spaceCppNotes, "space cpp notes", "utf8");
    await writeFile(spaceCppMain, "int main() { return 0; }", "utf8");
    await writeFile(join(finDir, "tax.pdf"), "tax secret", "utf8");

    // 1. White-box check on extractMemoryPathRefs: truncated prefix & c++/ tail carry skipPathGlobs: true
    const refsSpace = exclMod.extractMemoryPathRefs({ sourceExcerpt: spaceNotes });
    const fullSpaceRef = refsSpace.find((r) => r.ref === spaceNotes);
    const truncSpaceRef = refsSpace.find((r) => r.ref === join(sb.root, "AI"));
    expect(fullSpaceRef).toBeDefined();
    expect(fullSpaceRef?.skipPathGlobs).toBeUndefined();
    expect(truncSpaceRef?.skipPathGlobs).toBe(true);

    const refsCpp = exclMod.extractMemoryPathRefs({ sourceExcerpt: spaceCppNotes });
    const fullCppRef = refsCpp.find((r) => r.ref === spaceCppNotes);
    const truncCppRef = refsCpp.find((r) => r.ref === join(sb.root, "AI"));
    const tailNotesRef = refsCpp.find((r) => r.ref === "/notes.txt");
    expect(fullCppRef).toBeDefined();
    expect(fullCppRef?.skipPathGlobs).toBeUndefined();
    expect(truncCppRef?.skipPathGlobs).toBe(true);
    if (tailNotesRef) {
      expect(tailNotesRef.skipPathGlobs).toBe(true);
    }

    const exclPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: aiChanDir,
      paths: ["~/finance/**"],
    });
    expect(exclPolicy.isMemoryExcluded({ sourceExcerpt: `Review ${spaceNotes} and ~/finance/tax.pdf` })).toBe(
      true,
    );
    expect(exclPolicy.isMemoryExcluded({ sourceExcerpt: `Review ${spaceCppNotes} before meeting` })).toBe(
      false,
    );

    // 2. Seed MemoryStore + EpisodicGraph with space-workspace records and trailing-prose bypass attempts
    const store = await openTestStore(sb);
    const memory = await openTestMemory(sb, store);
    const episodic = new epMod.EpisodicGraph(store);

    const memSpaceNotes = await memory.save({
      kind: "fact",
      text: "SPACE_WS_NOTES design doc",
      provenanceClass: "owner_direct",
      sourceExcerpt: spaceNotes,
    });
    const memSpaceCpp = await memory.save({
      kind: "fact",
      text: "SPACE_WS_CPP notes",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Review ${spaceCppNotes} before release`,
    });
    const memSpaceCppSrc = await memory.save({
      kind: "fact",
      text: "SPACE_WS_CPP_SRC main entry",
      provenanceClass: "owner_direct",
      sourceExcerpt: spaceCppMain,
    });
    const memTrailingBypass = await memory.save({
      kind: "fact",
      text: "SPACE_WS_TRAILING_BYPASS leaked finance",
      provenanceClass: "owner_direct",
      sourceExcerpt: `${spaceNotes} and ~/finance/tax.pdf`,
    });
    const memLeadingBypass = await memory.save({
      kind: "fact",
      text: "SPACE_WS_LEADING_BYPASS leaked finance",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Review ~/finance/tax.pdf and ${spaceNotes}`,
    });

    episodic.recordEpisode({
      kind: "window_focus",
      contextBucket: "work:code",
      activeApp: "editor",
      mode: "normal",
      summary: "SPACE_EP_NOTES editing",
      provenanceClass: "owner_direct",
      context: { fileUri: spaceNotes },
    });
    episodic.recordEpisode({
      kind: "window_focus",
      contextBucket: "work:code",
      activeApp: "editor",
      mode: "normal",
      summary: "SPACE_EP_CPP editing",
      provenanceClass: "owner_direct",
      context: { fileUri: spaceCppNotes },
    });
    episodic.recordEpisode({
      kind: "window_focus",
      contextBucket: "work:code",
      activeApp: "editor",
      mode: "normal",
      summary: "SPACE_EP_BYPASS mixed",
      provenanceClass: "owner_direct",
      context: { fileUri: `${spaceNotes} and ~/finance/tax.pdf` },
    });

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t-space",
      tools: ["memory_search", "memory_get", "memory_read", "episodic_search", "task.create"],
      pathGlobs: [join(aiChanDir, "**")],
      home: sb.homeDir,
      workspace: aiChanDir,
      maxInvocations: 200,
    });
    const spaceCtx = {
      workspace: aiChanDir,
      home: sb.homeDir,
      privateDirs: [finDir],
    };

    const mcpToken = "t5-space-mcp";
    const mcpSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      bearerToken: mcpToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
      grants,
      policyContext: spaceCtx,
    });
    sb.onDispose(async () => {
      if (typeof mcpSrv.close === "function") await mcpSrv.close();
      else if (typeof mcpSrv.stop === "function") await mcpSrv.stop();
    });
    const mcpUrl = mcpSrv.baseUrl ?? "";

    // McpServer memory_search allows space-workspace records, blocks mixed finance records
    const searchRes = await requestLocalApi<{ result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          taskId: "t-space",
          name: "memory_search",
          path: spaceNotes,
          arguments: { query: "SPACE_WS", limit: 25 },
        },
      },
    });
    const searchText = JSON.stringify(searchRes.json().result ?? {});
    expect(searchText).toContain("SPACE_WS_NOTES");
    expect(searchText).toContain("SPACE_WS_CPP");
    expect(searchText).toContain("SPACE_WS_CPP_SRC");
    expect(searchText).not.toContain("SPACE_WS_TRAILING_BYPASS");
    expect(searchText).not.toContain("SPACE_WS_LEADING_BYPASS");

    // McpServer memory_get & resources/read succeed for valid space-workspace records
    for (const [okMem, reqPath] of [
      [memSpaceNotes, spaceNotes],
      [memSpaceCpp, spaceCppNotes],
      [memSpaceCppSrc, spaceCppMain],
    ] as const) {
      const getOk = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            taskId: "t-space",
            name: "memory_get",
            path: reqPath,
            arguments: { id: okMem.memory.id },
          },
        },
      });
      expect(getOk.json().error, `memory_get(${okMem.memory.text})`).toBeUndefined();
      expect(JSON.stringify(getOk.json().result ?? {})).toContain(okMem.memory.text);

      const readOk = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "resources/read",
          params: {
            taskId: "t-space",
            path: reqPath,
            uri: `astra://memory/${okMem.memory.id}`,
          },
        },
      });
      expect(readOk.json().error, `resources/read(${okMem.memory.text})`).toBeUndefined();
      expect(JSON.stringify(readOk.json().result ?? {})).toContain(okMem.memory.text);
    }

    for (const badMem of [memTrailingBypass, memLeadingBypass]) {
      const getBad = await requestLocalApi<{ error?: unknown }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            taskId: "t-space",
            name: "memory_get",
            path: spaceNotes,
            arguments: { id: badMem.memory.id },
          },
        },
      });
      expect(getBad.json().error).toBeDefined();
    }

    // McpServer episodic_search returns space-workspace episodes, omits mixed finance episode
    const epRes = await requestLocalApi<{ result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          taskId: "t-space",
          name: "episodic_search",
          path: spaceCppNotes,
          arguments: { query: "SPACE_EP", limit: 25 },
        },
      },
    });
    const epText = JSON.stringify(epRes.json().result ?? {});
    expect(epText).toContain("SPACE_EP_NOTES");
    expect(epText).toContain("SPACE_EP_CPP");
    expect(epText).not.toContain("SPACE_EP_BYPASS");

    // 3. LocalApiServer GET /v1/memory, GET /v1/memory/:id, and POST /v1/memory/search allow space-workspace
    // records/episodes while blocking trailing/leading finance bypasses; POST /v1/tasks is strictly read-only (405)
    const apiToken = "t5-space-api";
    const api = new apiMod.LocalApiServer({
      bearerToken: apiToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
      capabilityGrants: grants,
      policyContext: spaceCtx,
    });
    await api.start();
    sb.onDispose(async () => {
      await api.stop();
    });
    const apiUrl = api.baseUrl ?? "";

    const apiList = await requestLocalApi(apiUrl, "/v1/memory", {
      method: "GET",
      bearerToken: apiToken,
    });
    expect(apiList.status).toBe(200);
    expect(apiList.text).toContain("SPACE_WS_NOTES");
    expect(apiList.text).toContain("SPACE_WS_CPP");
    expect(apiList.text).toContain("SPACE_WS_CPP_SRC");
    expect(apiList.text).not.toContain("SPACE_WS_TRAILING_BYPASS");
    expect(apiList.text).not.toContain("SPACE_WS_LEADING_BYPASS");

    for (const okMem of [memSpaceNotes, memSpaceCpp, memSpaceCppSrc]) {
      const getOk = await requestLocalApi(apiUrl, `/v1/memory/${encodeURIComponent(okMem.memory.id)}`, {
        method: "GET",
        bearerToken: apiToken,
      });
      expect(getOk.status, `GET /v1/memory/${okMem.memory.id}`).toBe(200);
      expect(getOk.text).toContain(okMem.memory.text);
    }

    for (const badMem of [memTrailingBypass, memLeadingBypass]) {
      const getBad = await requestLocalApi(apiUrl, `/v1/memory/${encodeURIComponent(badMem.memory.id)}`, {
        method: "GET",
        bearerToken: apiToken,
      });
      expect(getBad.status, `GET /v1/memory/${badMem.memory.id}`).toBe(404);
    }

    const apiSearch = await requestLocalApi(apiUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "SPACE", limit: 25 },
    });
    expect(apiSearch.status).toBe(200);
    expect(apiSearch.text).toContain("SPACE_WS_NOTES");
    expect(apiSearch.text).toContain("SPACE_WS_CPP");
    expect(apiSearch.text).toContain("SPACE_WS_CPP_SRC");
    expect(apiSearch.text).toContain("SPACE_EP_NOTES");
    expect(apiSearch.text).toContain("SPACE_EP_CPP");
    expect(apiSearch.text).not.toContain("SPACE_WS_TRAILING_BYPASS");
    expect(apiSearch.text).not.toContain("SPACE_WS_LEADING_BYPASS");
    expect(apiSearch.text).not.toContain("SPACE_EP_BYPASS");

    for (const title of [
      `Review ${spaceNotes} before meeting`,
      `Review ${spaceCppNotes} before meeting`,
      `Inspect ${spaceCppMain}`,
      "Review ~/finance/tax.pdf",
      `Review ${spaceNotes} and ~/finance/tax.pdf`,
      `${spaceNotes} and ~/finance/tax.pdf`,
      `Review ~/finance/tax.pdf and ${spaceNotes}`,
    ]) {
      const res = await requestLocalApi(apiUrl, "/v1/tasks", {
        method: "POST",
        bearerToken: apiToken,
        body: { taskId: "t-space", title },
      });
      expect(res.status, `POST /v1/tasks(${title})`).toBe(405);
    }
  });
});
