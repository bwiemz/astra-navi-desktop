import { readdir, readFile, rm, mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { startRecordingCloud } from "./helpers/recordingCloud.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

/**
 * Offline reduced mode through the daemon and the `astra` CLI: what `astra offline on` does
 * to a task bound to a cloud model, to recall, and to remote MCP servers, whose reconnection
 * waits in the sealed outbox until `astra offline replay`.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A remote (HTTP) MCP server on 127.0.0.1 with one tool; it can be made to fail. */
async function startMcpServer(): Promise<{
  url: string;
  initializes: () => number;
  setDown: (down: boolean) => void;
}> {
  let initializes = 0;
  let down = false;
  const srv: Server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      if (down) {
        res.writeHead(503);
        res.end();
        return;
      }
      const msg = JSON.parse(body || "{}") as { id?: number; method?: string };
      if (msg.method === "initialize") initializes += 1;
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
          : msg.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "ping_lights",
                    description: "Check lights",
                    annotations: { readOnlyHint: true },
                  },
                ],
              }
            : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(
    () =>
      new Promise<void>((resolveClose) => {
        srv.closeAllConnections();
        srv.close(() => resolveClose());
      }),
  );
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    initializes: () => initializes,
    setDown: (d) => {
      down = d;
    },
  };
}

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("astra offline on: the deferred outbox holds remote MCP servers until replay", () => {
  it("disconnects a remote MCP server and queues its reconnection, sealed across a restart; offline replay reconnects it once online", async () => {
    const mcp = await startMcpServer();
    const dir = await tempDir("astra-offline-outbox-");
    const socketPath = join(dir, "astra.sock");
    const tokenFile = join(dir, "astra.token");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    await cfg.update({
      mcp: {
        ...cfg.value.mcp,
        servers: [
          {
            id: "lan-tools",
            transport: "http",
            url: mcp.url,
            enabled: true,
            readOnlyAutoAllow: false,
          },
        ],
      },
    });
    let stdout = "";
    const io = {
      stdout: { write: (s: string) => ((stdout += s), true) },
      stderr: { write: () => true },
      createClient: () => new DaemonIpcClient({ socketPath, tokenFile }),
    };
    const cli = async (...args: string[]): Promise<unknown> => {
      stdout = "";
      expect(await runCli([...args, "--json"], io)).toBe(0);
      return JSON.parse(stdout) as unknown;
    };
    // Timers live, as the app starts: the remote MCP server is connected at start.
    const boot = async (): Promise<AstraDaemon> => {
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        config: new ConfigStore(join(dir, "config.json")),
        socketPath,
        tokenFile,
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());
      return daemon;
    };
    const tools = (d: AstraDaemon): string[] =>
      (d.getMcpHub()?.listPrefixedTools() ?? []).map((t) => t.fullName);

    const d1 = await boot();
    await until(() => tools(d1).includes("mcp:lan-tools.ping_lights"), "the MCP tool");
    expect(await cli("offline", "status")).toMatchObject({ mode: "normal", queuedJobs: 0 });

    // Going offline disconnects it and puts its reconnection in the outbox.
    expect(await cli("offline", "on")).toMatchObject({ mode: "offline_reduced", queuedJobs: 1 });
    expect(d1.getMcpHub()?.getClient("lan-tools")).toBeUndefined();
    expect(tools(d1)).toEqual([]);
    expect(await d1.getOfflineCoordinator()?.listOutbox()).toMatchObject([
      { kind: "remote_mcp", payload: { servers: ["lan-tools"] } },
    ]);
    // Replay does nothing while offline.
    expect(await cli("offline", "replay")).toMatchObject({
      skippedOffline: true,
      replayed: 0,
      remaining: 1,
    });
    await d1.stop();

    // Kept sealed on disk: no file names the server or the kind of job.
    const outboxFiles = (await readdir(dir)).filter((f) => f.startsWith("offline-outbox"));
    expect(outboxFiles).toEqual(["offline-outbox.enc"]);
    const sealed = await readFile(join(dir, "offline-outbox.enc"), "utf8");
    expect(sealed).not.toContain("lan-tools");
    expect(sealed).not.toContain("remote_mcp");

    // The next start (still offline) does not connect it, and the job is still there, once.
    const d2 = await boot();
    const initsBefore = mcp.initializes();
    expect(await cli("offline", "status")).toMatchObject({
      mode: "offline_reduced",
      queuedJobs: 1,
    });
    // Back online, nothing reconnects by itself ...
    expect(await cli("offline", "off")).toMatchObject({ mode: "normal", queuedJobs: 1 });
    expect(tools(d2)).toEqual([]);
    expect(mcp.initializes()).toBe(initsBefore);

    // ... a replay that cannot reach it keeps the job ...
    mcp.setDown(true);
    expect(await cli("offline", "replay")).toMatchObject({
      replayed: 0,
      failed: 1,
      remaining: 1,
    });
    expect(tools(d2)).toEqual([]);

    // ... and one that can reconnects it and empties the outbox.
    mcp.setDown(false);
    expect(await cli("offline", "replay")).toMatchObject({
      replayed: 1,
      failed: 0,
      remaining: 0,
    });
    expect(tools(d2)).toContain("mcp:lan-tools.ping_lights");
    expect(mcp.initializes()).toBeGreaterThan(initsBefore);
    expect(await cli("offline", "status")).toMatchObject({ mode: "normal", queuedJobs: 0 });
  }, 60_000);

  it("astra offline check that finds the network, back online, reconnects what the outbox holds", async () => {
    const mcp = await startMcpServer();
    const dir = await tempDir("astra-offline-outbox-check-");
    const socketPath = join(dir, "astra.sock");
    const tokenFile = join(dir, "astra.token");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    await cfg.update({
      mcp: {
        ...cfg.value.mcp,
        servers: [
          {
            id: "lan-tools",
            transport: "http",
            url: mcp.url,
            enabled: true,
            readOnlyAutoAllow: false,
          },
        ],
      },
    });
    // Timers live, so the server is connected at start; the check's answer is this one.
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      config: cfg,
      socketPath,
      tokenFile,
      offlineProbe: async () => true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const tools = (): string[] =>
      (daemon.getMcpHub()?.listPrefixedTools() ?? []).map((t) => t.fullName);
    let stdout = "";
    const cli = async (...args: string[]): Promise<unknown> => {
      stdout = "";
      const code = await runCli([...args, "--json"], {
        stdout: { write: (s: string) => ((stdout += s), true) },
        stderr: { write: () => true },
        createClient: () => new DaemonIpcClient({ socketPath, tokenFile }),
      });
      expect(code).toBe(0);
      return JSON.parse(stdout) as unknown;
    };
    await until(() => tools().includes("mcp:lan-tools.ping_lights"), "the MCP tool");

    expect(await cli("offline", "on")).toMatchObject({ queuedJobs: 1 });
    expect(await cli("offline", "off")).toMatchObject({ mode: "normal", queuedJobs: 1 });
    expect(tools()).toEqual([]);

    expect(await cli("offline", "check")).toMatchObject({
      reachable: true,
      mode: "normal",
      queuedJobs: 0,
    });
    expect(tools()).toContain("mcp:lan-tools.ping_lights");
  }, 60_000);

  it("queues nothing when no remote MCP server is configured", async () => {
    const dir = await tempDir("astra-offline-outbox-none-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    expect(await daemon.setForcedOffline(true)).toMatchObject({
      mode: "offline_reduced",
      queuedJobs: 0,
    });
  });
});

describe("astra offline on: cloud-bound turns run locally and recall falls back to words", () => {
  it("runs a turn bound to a cloud model on the local model, sends nothing, and recalls a note by its words", async () => {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const dir = await tempDir("astra-offline-turns-");
    const socketPath = join(dir, "astra.sock");
    const tokenFile = join(dir, "astra.token");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
      fetchImpl: cloud.fetchImpl,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const prompts: string[] = [];
    useScriptedLocalModel(daemon, (text) => {
      prompts.push(text);
      return [];
    });
    const memory = daemon.getMemoryStore();
    if (!memory) throw new Error("expected the daemon's memory");
    // The note's own words, "second Sunday of each month", are not in the question.
    await memory.save({
      kind: "project",
      text: "The tank pool scrub runs on the second Sunday of each month.",
      provenanceClass: "owner_direct",
    });
    const question = "When does the tank pool scrub run?";

    // Online, the user has allowed the recall model, but it cannot be had here (tests download
    // nothing): recall waits for it and nothing is recalled by words.
    await daemon.getConfigStore().update({ helperModels: { recall: true } });
    await daemon.sendChat({ taskId: "default", text: question });
    expect(prompts.at(-1)).toContain(question);
    expect(prompts.at(-1)).not.toContain("second Sunday of each month");

    // The task is bound to a cloud model the user has enabled.
    const store = daemon.getConfigStore();
    await store.update({
      providers: {
        ...store.value.providers,
        anthropic: {
          ...store.value.providers.anthropic,
          enabled: true,
          apiKey: "sk-ant-test-offline-0123456789",
        },
      },
      routing: {
        ...store.value.routing,
        bindings: { default: { provider: "anthropic", modelId: "claude-sonnet-4-5" } },
      },
    });
    daemon.syncRoutingAndOfflineFromConfig();

    let stdout = "";
    const io = {
      stdout: { write: (s: string) => ((stdout += s), true) },
      stderr: { write: () => true },
      createClient: () => new DaemonIpcClient({ socketPath, tokenFile }),
    };
    expect(await runCli(["offline", "on"], io)).toBe(0);
    expect(stdout).toContain("Offline reduced mode: ON");

    const reply = await daemon.sendChat({ taskId: "default", text: question, cloudConsent: true });
    expect(reply.reply).toContain("LOCAL-REPLY");
    // Nothing left the machine, and the held-back call is on record.
    expect(cloud.requests()).toEqual([]);
    expect(cloud.escapes()).toEqual([]);
    const blocked =
      daemon.getBrain()?.getSafetyServices().costAudit?.query({ kind: "model_call_blocked" }) ?? [];
    expect(blocked.map((e) => e.provider)).toEqual(["anthropic"]);
    // Recall found the note by its words: its text, not in the question, reached the model.
    expect(prompts.at(-1)).toContain(question);
    expect(prompts.at(-1)).toContain("second Sunday of each month");

    // The turn is not queued: back online, a replay sends nothing.
    expect(await daemon.getOfflineCoordinator()?.listOutbox()).toEqual([]);
    expect(await runCli(["offline", "off"], io)).toBe(0);
    expect(await runCli(["offline", "replay"], io)).toBe(0);
    expect(cloud.requests()).toEqual([]);
  }, 30_000);
});
