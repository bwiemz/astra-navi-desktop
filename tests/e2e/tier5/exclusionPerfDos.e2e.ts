import { afterEach, describe, expect, it } from "vitest";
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

// The guard is against CPU exhaustion: before the fix, extractMemoryPathRefs scanned payloads
// like these in O(n^3), and one request used about 6 s of CPU at n = 1000, blocking the event
// loop. Fixed, a search here costs about 105-140 ms whatever the payload's length (the exclusion
// checks' work is capped). The servers run in this process, so the bound is on the CPU time of
// the thread serving them: a wall-clock bound of the same size also counts time the machine spent
// on other work, and failed under load (260 ms) with nothing wrong.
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

describe("Tier 5 Adversarial — extractMemoryPathRefs O(n^3) CPU DoS Resistance", () => {
  it("handles `:/a`.repeat(1000) payloads in LocalApiServer and McpServer in < 250 ms without stalling the event loop", async () => {
    const sb = await makeSandbox("t5-perf-dos");

    const apiMod = await probeContractTarget<{
      LocalApiServer?: new (opts: Record<string, unknown>) => LocalApiServerLike;
    }>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<{
      createMcpServer?: (opts: Record<string, unknown>) => Promise<McpServerLike>;
    }>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (opts: Record<string, unknown>) => unknown;
    }>(CONTRACT_TARGETS.exclusionPolicy);
    const epMod = await probeTargetModule<{
      EpisodicGraph?: new (store: unknown) => {
        recordEpisode(input: Record<string, unknown>): void;
      };
    }>("src/core/episodic.ts", "EpisodicGraph", ["EpisodicGraph"]);

    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof epMod.EpisodicGraph !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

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

    const dosPayload = ":/a".repeat(1000);
    await memory.save({
      kind: "fact",
      text: `T5_DOS_SAFE ${dosPayload}`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: `T5_DOS_HIDDEN_BANK ${dosPayload}:target:/%2fchase.com/login`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:t5-dos",
      activeApp: "editor",
      mode: "active",
      summary: `T5_DOS_EP_SAFE ${dosPayload}`,
    });

    const apiToken = "t5-dos-api-token";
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

    const searchApi = () =>
      requestLocalApi<Record<string, unknown>>(api.baseUrl, "/v1/memory/search", {
        method: "POST",
        bearerToken: apiToken,
        body: { query: "T5_DOS_", limit: 20 },
      });
    // A server's first request also pays one-time costs that have nothing to do with the payload
    // (compiling the exclusion code, loading modules: about 50 ms here). The O(n^3) scan cost its
    // seconds on every request, so the second request is the one measured.
    expect((await searchApi()).status).toBe(200);
    const apiTimed = await measureCpuTime(searchApi);
    const apiRes = apiTimed.value;
    expect(apiRes.status).toBe(200);
    expect(
      apiTimed.cpuMs,
      `API search CPU ms (wall ${apiTimed.wallMs.toFixed(0)} ms)`,
    ).toBeLessThan(DOS_CPU_BUDGET_MS);
    expect(apiTimed.wallMs, "wall ms").toBeLessThan(DOS_WALL_BACKSTOP_MS);
    const apiText = JSON.stringify(apiRes.json());
    expect(apiText).toContain("T5_DOS_SAFE");
    expect(apiText).toContain("T5_DOS_EP_SAFE");
    expect(apiText).not.toContain("T5_DOS_HIDDEN_BANK");

    const mcpToken = "t5-dos-mcp-token";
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

    const mcpTimed = await measureCpuTime(() =>
      requestLocalApi<Record<string, unknown>>(mcp.baseUrl ?? "", "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "T5_DOS_" } },
        },
      }),
    );
    const mcpRes = mcpTimed.value;
    expect(mcpRes.status).toBe(200);
    expect(
      mcpTimed.cpuMs,
      `MCP search CPU ms (wall ${mcpTimed.wallMs.toFixed(0)} ms)`,
    ).toBeLessThan(DOS_CPU_BUDGET_MS);
    expect(mcpTimed.wallMs, "wall ms").toBeLessThan(DOS_WALL_BACKSTOP_MS);
    const mcpText = JSON.stringify(mcpRes.json());
    expect(mcpText).toContain("T5_DOS_SAFE");
    expect(mcpText).not.toContain("T5_DOS_HIDDEN_BANK");
  });
});
