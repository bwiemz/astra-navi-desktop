import { afterEach, describe, expect, it, vi } from "vitest";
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
});
