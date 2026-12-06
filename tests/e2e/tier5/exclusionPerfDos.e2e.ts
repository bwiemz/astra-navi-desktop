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
  type CpuTimed,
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
// loop. The bound is how a search's cost grows from a payload of n = 250 to one of n = 1000 on
// the same server, not a budget in ms: a fixed 250 ms measured the machine as well, and a slower
// Windows PC used 312 ms with nothing wrong. A search may grow no faster than its payload, 4
// times (it grows less than 2 times here: much of it does not depend on the payload); the O(n^3)
// scan grew 64 times. The servers run in this process, so what is compared is the CPU time of
// the thread serving them: wall-clock time also counts the machine's other work.
// Windows counts a thread's CPU time in steps of 15.6 ms, so either reading can be a step off.
const CPU_CLOCK_SLACK_MS = 32;
// The CPU bound does not see work moved off this thread (a worker, libuv's pool), so a loose
// wall-clock backstop stays as well: far above load noise (at most about 700 ms seen with every
// core oversubscribed twice over) and far below the seconds the O(n^3) scan took.
const DOS_WALL_BACKSTOP_MS = 2_000;

/** The search with the larger payload grew no faster than linearly from the smaller one's. */
function expectLinearGrowth(
  server: string,
  control: CpuTimed<unknown>,
  timed: CpuTimed<unknown>,
  sizeRatio: number,
): void {
  const limitMs = sizeRatio * control.cpuMs + CPU_CLOCK_SLACK_MS;
  expect(
    timed.cpuMs,
    `${server} search CPU ms, against ${control.cpuMs.toFixed(0)} ms for a payload ` +
      `${sizeRatio.toFixed(1)} times shorter (wall ${timed.wallMs.toFixed(0)} ms)`,
  ).toBeLessThan(limitMs);
  expect(timed.wallMs, "wall ms").toBeLessThan(DOS_WALL_BACKSTOP_MS);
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

describe("Tier 5 Adversarial — extractMemoryPathRefs O(n^3) CPU DoS Resistance", () => {
  it("handles `:/a`.repeat(1000) payloads in LocalApiServer and McpServer at about the cost of short ones, without stalling the event loop", async () => {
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

    const { LocalApiServer } = apiMod;
    const { createMcpServer } = mcpMod;
    const { EpisodicGraph } = epMod;
    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    /**
     * One server, on a store of its own. `save` puts under `tag` a memory with `payload`, one
     * like it naming a bank's login (which must never be returned), and an episode; `search`
     * asks the server what `query` finds.
     */
    const openServer = async (server: "API" | "MCP") => {
      const store = await openTestStore(sb, `her-${server}.db`);
      sb.onDispose(async () => {
        store.close();
      });
      const memory = await openTestMemory(sb, undefined, `memory-${server}.json`);
      const episodic = new EpisodicGraph(store);
      const save = async (tag: string, payload: string): Promise<void> => {
        await memory.save({
          kind: "fact",
          text: `${tag}_SAFE ${payload}`,
          provenanceClass: "owner_direct",
          visibility: "public",
        });
        await memory.save({
          kind: "fact",
          text: `${tag}_HIDDEN_BANK ${payload}:target:/%2fchase.com/login`,
          provenanceClass: "owner_direct",
          visibility: "public",
        });
        episodic.recordEpisode({
          kind: "contextual_event",
          contextBucket: "work:t5-dos",
          activeApp: "editor",
          mode: "active",
          summary: `${tag}_EP_SAFE ${payload}`,
        });
      };
      const options = {
        host: "127.0.0.1",
        port: 0,
        memory,
        episodicGraph: episodic,
        exclusionPolicy,
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      };
      if (server === "API") {
        const bearerToken = "t5-dos-api-token";
        const api = new LocalApiServer({ ...options, bearerToken });
        await api.start();
        sb.onDispose(() => api.stop());
        const search = (query: string) =>
          requestLocalApi<Record<string, unknown>>(api.baseUrl, "/v1/memory/search", {
            method: "POST",
            bearerToken,
            body: { query, limit: 20 },
          });
        return { save, search };
      }
      const bearerToken = "t5-dos-mcp-token";
      const mcp = await createMcpServer({ ...options, transport: "http", bearerToken });
      sb.onDispose(async () => {
        if (typeof mcp.close === "function") await mcp.close();
        else if (typeof mcp.stop === "function") await mcp.stop();
      });
      const search = (query: string) =>
        requestLocalApi<Record<string, unknown>>(mcp.baseUrl ?? "", "", {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "memory_search", arguments: { query } },
          },
        });
      return { save, search };
    };

    // The MCP server's payloads are one repeat longer than the API server's, so that the
    // exclusion checks' memo of what the API server's search met cannot answer the MCP's.
    for (const [server, small, large] of [
      ["API", 250, 1000],
      ["MCP", 251, 1001],
    ] as const) {
      const { save, search } = await openServer(server);
      // A server's first request also pays one-time costs that have nothing to do with the
      // payload (compiling the exclusion code, loading modules: about 50 ms here).
      await save("T5_WARM", ":/a".repeat(10));
      expect((await search("T5_WARM_")).status).toBe(200);

      // Each measured search is the first to meet its payload, as the O(n^3) scan's every
      // request was: a second one could be answered in part from that memo.
      await save("T5_CTL", ":/a".repeat(small));
      const control = await measureCpuTime(() => search("T5_CTL_"));
      expect(control.value.status).toBe(200);
      await save("T5_DOS", ":/a".repeat(large));
      const timed = await measureCpuTime(() => search("T5_DOS_"));
      expect(timed.value.status).toBe(200);
      expectLinearGrowth(server, control, timed, large / small);

      const found = JSON.stringify(timed.value.json());
      expect(found).toContain("T5_DOS_SAFE");
      if (server === "API") expect(found).toContain("T5_DOS_EP_SAFE");
      expect(found).not.toContain("T5_DOS_HIDDEN_BANK");
      expect(JSON.stringify(control.value.json())).not.toContain("T5_CTL_HIDDEN_BANK");
    }
  });
});
