import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import { AnthropicAdapter, LocalLlamaAdapter } from "../src/core/providers/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astranavi-offline-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("OfflineCoordinator reduced mode & outbox replay", () => {
  it("switches to offline_reduced, downgrades cloud bindings to local, enables lexical fallback, and blocks remote web/HTTP MCP", async () => {
    const dir = await makeTempDir();
    const outboxFile = join(dir, "offline-outbox.json");
    let reachable = false;

    const offline = new OfflineCoordinator({
      outboxFile,
      initialOnline: false,
      probeConnectivity: async () => reachable,
    });

    expect(offline.getState().mode).toBe("offline_reduced");
    expect(offline.shouldUseLexicalFallback()).toBe(true);
    expect(offline.shouldSkipRemoteMcp("http")).toBe(true);
    expect(offline.shouldSkipRemoteMcp("sse")).toBe(true);
    expect(offline.shouldSkipRemoteMcp("stdio")).toBe(false);
    expect(offline.guardExternalWebCall("web_search").allowed).toBe(false);

    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "offline local reply",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "offline local reply",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloud = new AnthropicAdapter({ apiKey: "sk-ant-offline-test" });

    const router = new ModelRouter({
      providers: [local, cloud],
      offlineCoordinator: offline,
    });
    router.bindTask({ taskId: "writing", provider: "anthropic", modelId: "claude-sonnet-4-5" });

    // Non-strict resolution degrades gracefully to local-llama.
    const route = router.resolveForTask("writing");
    expect(route.adapter.id).toBe("local-llama");
    expect(route.downgradedFrom?.provider).toBe("anthropic");

    // Enqueue deferred jobs with idempotency and verify 0o600 persistence.
    await offline.enqueueDeferredJob({
      kind: "cloud_sync",
      idempotencyKey: "sync-1",
      payload: { doc: "notes" },
    });
    await offline.enqueueDeferredJob({
      kind: "cloud_sync",
      idempotencyKey: "sync-1",
      payload: { doc: "notes" },
    });
    expect(offline.getState().queuedJobs).toBe(1);
    const st = await stat(outboxFile);
    expect(st.mode & 0o777).toBe(0o600);

    // Replaying while offline skips safely.
    const skipped = await offline.replayOutbox(async () => true);
    expect(skipped.skippedOffline).toBe(true);
    expect(skipped.remaining).toBe(1);

    // Reconnect triggers replay and empties outbox.
    const replayedKeys: string[] = [];
    offline.setReplayHandler(async (job) => {
      replayedKeys.push(job.idempotencyKey);
      return true;
    });
    reachable = true;
    const afterState = await offline.checkConnectivity();
    expect(afterState.mode).toBe("normal");
    expect(afterState.queuedJobs).toBe(0);
    expect(replayedKeys).toEqual(["sync-1"]);
  });

  it("loads and replays persisted outbox jobs on cold-start checkConnectivity() without prior load()", async () => {
    const dir = await makeTempDir();
    const outboxFile = join(dir, "cold-outbox.json");

    // Seed persisted outbox while offline
    const first = new OfflineCoordinator({
      outboxFile,
      initialOnline: false,
    });
    await first.enqueueDeferredJob({
      kind: "cloud_sync",
      idempotencyKey: "cold-job-1",
      payload: { step: 1 },
    });
    await first.enqueueDeferredJob({
      kind: "remote_mcp",
      idempotencyKey: "cold-job-2",
      payload: { step: 2 },
    });

    // Fresh instance after restart: call checkConnectivity() directly without calling load()
    const replayed: string[] = [];
    const cold = new OfflineCoordinator({
      outboxFile,
      initialOnline: false,
      probeConnectivity: async () => true,
      onReplayJob: async (job) => {
        replayed.push(job.idempotencyKey);
        return true;
      },
    });
    const state = await cold.checkConnectivity();
    expect(state.online).toBe(true);
    expect(state.mode).toBe("normal");
    expect(state.queuedJobs).toBe(0);
    expect(replayed).toEqual(["cold-job-1", "cold-job-2"]);
  });
});
