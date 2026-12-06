import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import {
  hasRoutableNetworkInterface,
  OfflineCoordinator,
} from "../src/core/offlineCoordinator.ts";
import { AnthropicAdapter, LocalLlamaAdapter } from "../src/core/providers/index.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { expectMode } from "./helpers/posixModes.ts";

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
      // Auto-detection is off unless asked for; this coordinator probes.
      autoDetect: true,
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
    await expectMode(outboxFile, 0o600);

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
      autoDetect: true,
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

  it("auto-detects NIC-down offline_reduced on daemon boot with zero fetch calls, transitions on offline.check, and enables Brain lexical fallback", async () => {
    expect(
      hasRoutableNetworkInterface(() => ({
        lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
        eth0: [{ address: "169.254.1.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "169.254.1.2/16" }],
      })),
    ).toBe(false);
    expect(
      hasRoutableNetworkInterface(() => ({
        eth0: [{ address: "192.168.1.10", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "192.168.1.10/24" }],
      })),
    ).toBe(true);

    const dir = await makeTempDir();
    let fetchCalls = 0;
    let nicUp = false;
    let probeReachable = false;
    // Auto-detection is off unless the user turns it on.
    const optIn = new ConfigStore(join(dir, "config.json"));
    await optIn.load();
    await optIn.update({ offline: { ...optIn.value.offline, autoDetect: true } });

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("Should not fetch during passive NIC boot check");
      },
      networkInterfaces: () =>
        nicUp
          ? {
              eth0: [
                {
                  address: "192.168.1.42",
                  netmask: "255.255.255.0",
                  family: "IPv4",
                  mac: "00:00:00:00:00:02",
                  internal: false,
                  cidr: "192.168.1.42/24",
                },
              ],
            }
          : {
              lo: [
                {
                  address: "127.0.0.1",
                  netmask: "255.0.0.0",
                  family: "IPv4",
                  mac: "00:00:00:00:00:00",
                  internal: true,
                  cidr: "127.0.0.1/8",
                },
              ],
            },
      offlineProbe: async () => probeReachable,
    });
    await daemon.start();
    try {
      expect(fetchCalls).toBe(0);
      const bootState = daemon.getOfflineCoordinator()?.getState();
      expect(bootState?.mode).toBe("offline_reduced");
      expect(bootState?.autoDetect).toBe(true);
      expect(typeof bootState?.lastCheckedAt).toBe("string");
      expect((bootState?.lastCheckedAt ?? "").length).toBeGreaterThan(0);

      // Reconnect NIC + probe -> offline.check transitions back to normal.
      nicUp = true;
      probeReachable = true;
      const checkRpc = daemon.getRegisteredRpcHandler("offline.check");
      const checked = (await checkRpc?.({}, { emitEvent: () => undefined })) as {
        online: boolean;
        mode: string;
      };
      expect(checked.online).toBe(true);
      expect(checked.mode).toBe("normal");

      const autoRpc = daemon.getRegisteredRpcHandler("offline.setAutoDetect");
      const autoOff = (await autoRpc?.({ autoDetect: false }, { emitEvent: () => undefined })) as {
        autoDetect: boolean;
      };
      expect(autoOff.autoDetect).toBe(false);
    } finally {
      await daemon.stop();
    }

    // Brain.notesFor() uses lexical fallback when OfflineCoordinator is offline and embedder is broken.
    const brainDir = await makeTempDir();
    const cfg = new ConfigStore(join(brainDir, "cfg.json"));
    await cfg.load();
    const db = new HerStore(join(brainDir, "her.db"));
    const mem = new MemoryStore(join(brainDir, "mem.json"), db);
    await mem.save({
      kind: "project",
      text: "The offline fallback note mentions ZFS scrub schedule for tank pool.",
    });
    const recall = new Recall(
      mem,
      {
        embed: async () => {
          throw new Error("embedder offline");
        },
      },
      db,
    );
    const offlineCoord = new OfflineCoordinator({ initialOnline: false });
    let capturedPrompt = "";
    let hist: ChatHistoryItem[] = [];
    const env: EnvironmentFacts = {
      userName: "user",
      home: brainDir,
      workspace: brainDir,
      osName: "Linux",
      desktop: "KDE",
      commands: new Set(),
    };
    const brain = new Brain({
      config: cfg,
      memory: mem,
      recall,
      offlineCoordinator: offlineCoord,
      environment: env,
      historyFile: join(brainDir, "hist.json"),
      emit: () => undefined,
      engine: {
        getHistory: () => hist,
        setHistory: (items: ChatHistoryItem[]) => {
          hist = items;
        },
        meter: () => null,
        hooks: () => null,
        refresh: () => undefined,
        anchor: async () => undefined,
        wordBias: () => null,
        restingNow: () => undefined,
        dispose: async () => undefined,
        brainInfo: async () => ({ label: "stub", fileName: null, onDisk: true, loaded: true }),
        session: async () => ({
          prompt: async (text: string) => {
            capturedPrompt = text;
            return "[[calm]] Noted.";
          },
          decide: async () => ({ claimed: { value: 0 } }),
        }),
      } as unknown as LocalEngine,
    });
    brain.send("Tell me about the ZFS scrub schedule for tank pool");
    await brain.whenIdle();
    await brain.dispose();
    db.close();
    expect(capturedPrompt).toContain("ZFS scrub schedule for tank pool");
    // Words only the saved note has: the note itself, found by the lexical fallback, went in.
    expect(capturedPrompt).toContain("offline fallback note");

    // CLI `astra offline check` & `astra offline auto off`
    const cliDir = await makeTempDir();
    let cliOut = "";
    const code = await runCli(["offline", "auto", "off", "--standalone", "--json"], {
      stdout: { write: (s) => { cliOut += s; } },
      stderr: { write: () => undefined },
      createDaemon: () =>
        new AstraDaemon({
          dataDirOverride: cliDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        }),
    });
    expect(code).toBe(0);
    expect(JSON.parse(cliOut)).toMatchObject({ autoDetect: false });
  });

  it("leaves 'skip' outbox jobs queued with failed=0 and preserves attempts while counting false as failed", async () => {
    const dir = await makeTempDir();
    const outboxFile = join(dir, "skip-outbox.json");
    const coord = new OfflineCoordinator({
      outboxFile,
      initialOnline: true,
      onReplayJob: async (job) => {
        if (job.kind === "web_request") return "skip";
        if (job.kind === "remote_mcp") return false;
        return true;
      },
    });
    await coord.enqueueDeferredJob({ kind: "web_request", idempotencyKey: "skip-1", payload: {} });
    await coord.enqueueDeferredJob({ kind: "remote_mcp", idempotencyKey: "fail-1", payload: {} });
    await coord.enqueueDeferredJob({ kind: "cloud_sync", idempotencyKey: "ok-1", payload: {} });

    const res = await coord.replayOutbox();
    expect(res).toEqual({ replayed: 1, failed: 1, remaining: 2, skippedOffline: false });
    const list = await coord.listOutbox();
    expect(list.find((j) => j.idempotencyKey === "skip-1")?.attempts).toBe(0);
    expect(list.find((j) => j.idempotencyKey === "fail-1")?.attempts).toBe(1);
  });
});
