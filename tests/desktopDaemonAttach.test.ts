import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { MASKED_SECRET } from "../src/core/configSecrets.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { planMission } from "../src/core/missionPlan.ts";
import {
  attachOrStartDaemon,
  isDaemonAlreadyActiveError,
} from "../src/daemon/attachedClient.ts";
import {
  DaemonAlreadyActiveError,
  DaemonIpcClient,
  DaemonIpcServer,
  DaemonNotRunningError,
  type DaemonIpcEvent,
} from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { ipcTokenFile, makeRig } from "./helpers/zpDataDir.ts";

const tempDirs: string[] = [];
const activeDaemons: AstraDaemon[] = [];
let prevDataDir: string | undefined;

async function makeTempDir(prefix = "astranavi-attach-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor<T>(
  check: () => T | undefined | null | false,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

beforeEach(() => {
  prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
});

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.stop().catch(() => undefined);
  }
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("P1-2: Electron attaches to existing headless AstraDaemon (shared runtime)", () => {
  it("attaches to a live headless AstraDaemon without bind error, shares runtime state/events/approvals with CLI, and detaches without stopping the daemon", async () => {
    const dir = await makeTempDir();
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const socketPath = join(dir, "shared-daemon.sock");
    const tokenFile = join(dir, "shared-daemon.token");

    // 1. Start a real headless AstraDaemon owning the temp IPC socket.
    const headless = new AstraDaemon({
      dataDirOverride: dir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    activeDaemons.push(headless);
    await headless.start();

    // 2. Verify a CLI client (DaemonIpcClient) connects and sees the live headless daemon.
    const cli = new DaemonIpcClient({ socketPath, tokenFile });
    const cliEvents: DaemonIpcEvent[] = [];
    cli.onEvent((ev) => {
      if (ev.requestId === undefined) cliEvents.push(ev);
    });
    await cli.connect();
    await cli.call("events.subscribe");
    const cliHealth = (await cli.call("health")) as { ok: boolean; pid: number };
    expect(cliHealth.ok).toBe(true);
    expect(cliHealth.pid).toBe(process.pid);

    try {
      // 3. Run the desktop attach-or-start controller against the SAME socket -> mode: "attached", zero bind error!
      const createEmbeddedDaemon = vi.fn(() => {
        throw new Error("Should not construct an embedded daemon when headless daemon is running.");
      });
      const desktop = await attachOrStartDaemon({
        socketPath,
        tokenFile,
        createEmbeddedDaemon,
      });

      expect(createEmbeddedDaemon).not.toHaveBeenCalled();
      expect(desktop.mode).toBe("attached");
      expect(desktop.attachedMode).toBe(true);
      if (desktop.mode !== "attached") throw new Error("Expected attached mode");
      expect(desktop.health.pid).toBe(cliHealth.pid);

      const desktopEvents: DaemonIpcEvent[] = [];
      desktop.client.onEvent((ev) => desktopEvents.push(ev));

      // 4. Shared config/settings state: CLI changes a setting -> desktop observes live event & snapshot.
      await cli.call("config.set", { path: "doNotDisturb", value: true });
      await waitFor(() => desktopEvents.find((e) => e.event === "config:changed"));
      const desktopCfg = await desktop.client.configShow(false);
      expect(desktopCfg.doNotDisturb).toBe(true);

      // Desktop toggles handsOff via shared daemon -> CLI immediately observes the same state.
      const handsRes = await desktop.client.setHandsOff(true);
      expect(handsRes).toEqual({ ok: true, handsOff: true });
      const cliHandsOff = (await cli.call("config.get", { path: "handsOff" })) as {
        value: boolean;
      };
      expect(cliHandsOff.value).toBe(true);
      await desktop.client.setHandsOff(false);

      // 5. Shared live conversation stream: CLI sends dry-run chat -> desktop observes live brain:event.
      const cliChatRes = (await cli.call("chat.send", {
        text: "What time is it?",
        dryRun: true,
      })) as { ok: boolean; reply: string; dryRun?: boolean };
      expect(cliChatRes.ok).toBe(true);
      expect(cliChatRes.dryRun).toBe(true);
      expect(cliChatRes.reply).toContain("[DRY-RUN]");
      expect(cliChatRes.reply).toContain("No AI model");
      expect(cliChatRes.reply).not.toContain("Shell command:");
      await waitFor(() =>
        desktopEvents.find(
          (e) =>
            e.event === "brain:event" &&
            typeof (e.params as { delta?: unknown })?.delta === "string" &&
            ((e.params as { delta: string }).delta).includes("[DRY-RUN]"),
        ),
      );

      // Reverse direction: Desktop sends dry-run chat -> CLI observes live brain:event on the same runtime.
      const cliEventsBeforeDesktop = cliEvents.length;
      const desktopChatRes = await desktop.client.sendChat({
        text: "Summarize today's notes",
        dryRun: true,
      });
      expect(desktopChatRes.ok).toBe(true);
      expect(desktopChatRes.dryRun).toBe(true);
      expect(desktopChatRes.reply).toContain("[DRY-RUN]");
      expect(desktopChatRes.reply).not.toContain("Shell command:");
      await waitFor(() =>
        cliEvents
          .slice(cliEventsBeforeDesktop)
          .find(
            (e) =>
              e.event === "brain:event" &&
              typeof (e.params as { delta?: unknown })?.delta === "string" &&
              ((e.params as { delta: string }).delta).includes("[DRY-RUN]"),
          ),
      );

      // 6. Shared approvals on the headless daemon: open an approval card -> both CLI and desktop see it,
      //    desktop approves it -> approval resolves and CLI immediately sees 0 pending approvals.
      const approvalDesk = headless.getApprovalDesk();
      expect(approvalDesk).not.toBeNull();
      if (!approvalDesk) throw new Error("Expected approval desk on headless daemon");
      const planned = planMission(
        {
          title: "Deploy build",
          goal: "Build release bundle",
          steps: [{ title: "Run deploy script", where: "here", command: "npm run build" }],
        },
        [],
        new Date(),
      );
      if ("problem" in planned) throw new Error(planned.problem);
      const firstStep = planned.mission.steps[0];
      if (!firstStep) throw new Error("Expected first mission step");

      const abortCtrl = new AbortController();
      const approvalPromise = approvalDesk.ask(
        {
          mission: planned.mission,
          step: firstStep,
          index: 0,
          reason: "Needs owner approval",
          sensitive: false,
        },
        abortCtrl.signal,
      );

      let pendingCards = await desktop.client.listPendingApprovals();
      if (pendingCards.length === 0) {
        await waitFor(async () => {
          pendingCards = await desktop.client.listPendingApprovals();
          return pendingCards.length > 0;
        });
      }
      expect(pendingCards).toHaveLength(1);
      const pendingCard = pendingCards[0];
      if (!pendingCard) throw new Error("Expected pending approval card");
      expect(pendingCard.missionId).toBe(planned.mission.id);

      const cliPending = (await cli.call("approval.pending")) as { cards: { id: string }[] };
      expect(cliPending.cards.map((c) => c.id)).toEqual([pendingCard.id]);

      const answerRes = await desktop.client.answerApproval({
        id: pendingCard.id,
        allowed: true,
      });
      expect(answerRes.ok).toBe(true);

      const approvalOutcome = await approvalPromise;
      expect(approvalOutcome.allowed).toBe(true);
      const cliPendingAfter = (await cli.call("approval.pending")) as { cards: unknown[] };
      expect(cliPendingAfter.cards).toHaveLength(0);

      // 7. Detach desktop (Electron quit in attachedMode) -> headless daemon MUST STAY ALIVE for CLI!
      await desktop.dispose();
      expect(desktop.client.isAttached()).toBe(false);

      const cliPingAfterDetach = (await cli.call("ping")) as { ok: boolean; pid: number };
      expect(cliPingAfterDetach.ok).toBe(true);
      expect(cliPingAfterDetach.pid).toBe(cliHealth.pid);

      const cliStatusAfterDetach = (await cli.call("status")) as { health: { ok: boolean } };
      expect(cliStatusAfterDetach.health.ok).toBe(true);
    } finally {
      await cli.close().catch(() => undefined);
    }
  });

  it("starts an embedded AstraDaemon when no daemon is listening and stops it cleanly on dispose", async () => {
    const dir = await makeTempDir("astranavi-embedded-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const socketPath = join(dir, "embedded.sock");
    const tokenFile = join(dir, "embedded.token");

    const desktop = await attachOrStartDaemon({
      socketPath,
      tokenFile,
      createEmbeddedDaemon: () => {
        const d = new AstraDaemon({
          dataDirOverride: dir,
          socketPath,
          tokenFile,
          skipBackgroundTimers: true,
        });
        activeDaemons.push(d);
        return d;
      },
    });

    expect(desktop.mode).toBe("embedded");
    expect(desktop.attachedMode).toBe(false);

    // CLI can connect to the embedded daemon while desktop is running.
    const cli = new DaemonIpcClient({ socketPath, tokenFile });
    try {
      const health = (await cli.call("health")) as { ok: boolean };
      expect(health.ok).toBe(true);
    } finally {
      await cli.close().catch(() => undefined);
    }

    // Disposing an embedded desktop handle shuts down the embedded daemon cleanly.
    await desktop.dispose();

    const probeAfter = new DaemonIpcClient({ socketPath, tokenFile });
    await expect(probeAfter.connect()).rejects.toBeInstanceOf(DaemonNotRunningError);
    await probeAfter.close().catch(() => undefined);
  });

  it("automatically falls back to attaching when embedded daemon start() loses a simultaneous bind race", async () => {
    const dir = await makeTempDir("astranavi-race-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const socketPath = join(dir, "race.sock");
    const tokenFile = join(dir, "race.token");

    // Start the "winner" headless daemon that actually owns the socket.
    const winner = new AstraDaemon({
      dataDirOverride: dir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    activeDaemons.push(winner);
    await winner.start();

    // Simulate a TOCTOU startup race: the initial probe sees DaemonNotRunningError,
    // so desktop tries to start an embedded AstraDaemon on the SAME socket, hits
    // DaemonAlreadyActiveError, and automatically attaches to the winner daemon.
    let probeCalls = 0;
    let constructedEmbedded = 0;
    const desktop = await attachOrStartDaemon({
      socketPath,
      tokenFile,
      createClient: (opts) => {
        probeCalls += 1;
        if (probeCalls === 1) {
          // Force the initial probe to report "not running" so we exercise the exact bind race path.
          return new DaemonIpcClient({ ...opts, socketPath: join(dir, "not-yet-bound.sock") });
        }
        return new DaemonIpcClient(opts);
      },
      createEmbeddedDaemon: () => {
        constructedEmbedded += 1;
        return new AstraDaemon({
          dataDirOverride: dir,
          socketPath,
          tokenFile,
          skipBackgroundTimers: true,
        });
      },
    });

    expect(constructedEmbedded).toBe(1);
    expect(desktop.mode).toBe("attached");
    expect(desktop.attachedMode).toBe(true);
    if (desktop.mode !== "attached") throw new Error("Expected fallback attached mode");

    const ping = await desktop.client.ping();
    expect(ping.ok).toBe(true);

    // Detaching after race fallback leaves the winner headless daemon alive.
    await desktop.dispose();
    const cli = new DaemonIpcClient({ socketPath, tokenFile });
    try {
      const after = (await cli.call("health")) as { ok: boolean };
      expect(after.ok).toBe(true);
    } finally {
      await cli.close().catch(() => undefined);
    }
  });

  it("proxies ConfigStore updates over IPC without writing plaintext config.json and preserves masked secrets", async () => {
    const dir = await makeTempDir("astranavi-cfg-proxy-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const socketPath = join(dir, "cfg.sock");
    const tokenFile = join(dir, "cfg.token");

    const headless = new AstraDaemon({
      dataDirOverride: dir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    activeDaemons.push(headless);
    await headless.start();

    // Seed a real secret on the headless daemon.
    const cli = new DaemonIpcClient({ socketPath, tokenFile });
    await cli.call("config.set", { path: "inference.apiKey", value: "sk-live-secret-999" });

    const desktop = await attachOrStartDaemon({
      socketPath,
      tokenFile,
      createEmbeddedDaemon: () => {
        throw new Error("Should attach to running headless daemon");
      },
    });
    expect(desktop.mode).toBe("attached");
    if (desktop.mode !== "attached") throw new Error("Expected attached mode");

    try {
      const desktopConfigFile = join(dir, "should-never-exist-config.json");
      const desktopConfig = new ConfigStore(desktopConfigFile);
      desktopConfig.setRemoteBacking({
        update: async (patch) => {
          await desktop.client.configPatch(patch);
        },
      });
      const maskedSnapshot = await desktop.client.configShow(false);
      expect(maskedSnapshot.inference.apiKey).toBe(MASKED_SECRET);
      expect(desktopConfig.applyRemoteSnapshot(maskedSnapshot)).toBe(true);

      // Update a sibling field inside `inference` while carrying the masked placeholder `apiKey`.
      await desktopConfig.update({
        inference: { ...desktopConfig.value.inference, model: "qwen3.5:9b" },
      });

      // Electron must NOT write any plaintext config file directly.
      expect(existsSync(desktopConfigFile)).toBe(false);

      // Headless daemon must have updated `model` AND preserved the real secret!
      const rawAfter = (await cli.call("config.show", { showSecrets: true })) as {
        inference: { model: string; apiKey: string };
      };
      expect(rawAfter.inference.model).toBe("qwen3.5:9b");
      expect(rawAfter.inference.apiKey).toBe("sk-live-secret-999");
    } finally {
      await desktop.dispose();
      await cli.close().catch(() => undefined);
    }
  });

  it("fails closed when socket ownership verification fails (never spawns a second daemon) and classifies already-active errors", async () => {
    expect(isDaemonAlreadyActiveError(new DaemonAlreadyActiveError("/tmp/x.sock"))).toBe(true);
    expect(
      isDaemonAlreadyActiveError(new Error("AstraDaemon IPC pipe already active at \\\\.\\pipe\\x")),
    ).toBe(true);
    expect(
      isDaemonAlreadyActiveError(Object.assign(new Error("in use"), { code: "EADDRINUSE" })),
    ).toBe(true);
    expect(isDaemonAlreadyActiveError(new Error("unrelated error"))).toBe(false);

    const createEmbeddedDaemon = vi.fn(() => {
      throw new Error("Must never start embedded daemon on security failure");
    });

    await expect(
      attachOrStartDaemon({
        createClient: () =>
          ({
            getSocketPath: () => "/tmp/evil.sock",
            isConnected: () => false,
            connect: async () => {
              throw new Error("IPC socket /tmp/evil.sock owned by uid 9999 (expected 1000)");
            },
            close: async () => undefined,
          }) as unknown as DaemonIpcClient,
        createEmbeddedDaemon,
      }),
    ).rejects.toThrow(/owned by uid 9999/);
    expect(createEmbeddedDaemon).not.toHaveBeenCalled();
  });

  it("matches mcp.servers strictly by stable id in config.patch so deleting/reordering never leaks secrets across servers and rejects prototype keys", async () => {
    const dir = await makeTempDir("astranavi-cfg-mcp-sec-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const socketPath = join(dir, "cfg-sec.sock");
    const tokenFile = join(dir, "cfg-sec.token");

    const headless = new AstraDaemon({
      dataDirOverride: dir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    activeDaemons.push(headless);
    await headless.start();

    const cli = new DaemonIpcClient({ socketPath, tokenFile });
    try {
      await cli.call("config.set", {
        path: "mcp.servers",
        value: [
          {
            id: "srv-a",
            name: "Server A",
            transport: "stdio",
            command: "node",
            args: ["--verbose", "--token", "secret-arg-a", "--api-key=inline-key-a"],
            env: { API_TOKEN: "env-secret-a" },
            headers: { Authorization: "Bearer hdr-secret-a" },
            enabled: true,
          },
          {
            id: "srv-b",
            name: "Server B",
            transport: "stdio",
            command: "node",
            args: ["--token", "secret-arg-b"],
            env: { API_TOKEN: "env-secret-b" },
            headers: { Authorization: "Bearer hdr-secret-b" },
            enabled: true,
          },
        ],
      });

      const masked = (await cli.call("config.show", { showSecrets: false })) as {
        mcp: {
          servers: Array<{
            id: string;
            name: string;
            transport: string;
            command: string;
            args: string[];
            env: Record<string, string>;
            headers: Record<string, string>;
            enabled: boolean;
          }>;
        };
      };
      expect(masked.mcp.servers).toHaveLength(2);
      expect(masked.mcp.servers[0]?.env["API_TOKEN"]).toBe(MASKED_SECRET);
      expect(masked.mcp.servers[1]?.env["API_TOKEN"]).toBe(MASKED_SECRET);

      // 1. Delete servers[0] ("srv-a") so "srv-b" moves into index 0 — srv-b MUST keep srv-b's
      //    own secrets and NEVER inherit srv-a's secrets!
      const rawSrvB = masked.mcp.servers[1];
      if (!rawSrvB) throw new Error("Expected second masked MCP server");
      const srvBMasked = structuredClone(rawSrvB);
      await cli.call("config.patch", {
        patch: {
          mcp: {
            servers: [srvBMasked],
          },
        },
      });
      const afterDelete = (await cli.call("config.show", { showSecrets: true })) as typeof masked;
      expect(afterDelete.mcp.servers).toHaveLength(1);
      expect(afterDelete.mcp.servers[0]?.id).toBe("srv-b");
      expect(afterDelete.mcp.servers[0]?.env["API_TOKEN"]).toBe("env-secret-b");
      expect(afterDelete.mcp.servers[0]?.headers["Authorization"]).toBe("Bearer hdr-secret-b");
      expect(afterDelete.mcp.servers[0]?.args).toEqual(["--token", "secret-arg-b"]);

      // 2. Reorder + add a brand-new server with masked placeholder + shift/swap flags inside args:
      //    - srv-b shifts a new flag in front of --token and STILL restores its own secret.
      //    - srv-b swapping --token to non-secret --host with MASKED_SECRET NEVER leaks secret-arg-b.
      //    - brand-new srv-c with MASKED_SECRET NEVER inherits any existing server's secret.
      await cli.call("config.patch", {
        patch: {
          mcp: {
            servers: [
              {
                id: "srv-c",
                name: "Server C",
                transport: "stdio",
                command: "node",
                args: ["--token", MASKED_SECRET],
                env: { API_TOKEN: MASKED_SECRET },
                headers: {},
                enabled: true,
              },
              {
                ...srvBMasked,
                args: ["--host", MASKED_SECRET, "--debug", "--token", MASKED_SECRET],
              },
            ],
          },
        },
      });
      const afterReorder = (await cli.call("config.show", { showSecrets: true })) as typeof masked;
      const srvC = afterReorder.mcp.servers.find((s) => s.id === "srv-c");
      const srvB = afterReorder.mcp.servers.find((s) => s.id === "srv-b");
      expect(srvC?.env["API_TOKEN"]).toBe(MASKED_SECRET);
      expect(srvC?.args).toEqual(["--token", MASKED_SECRET]);
      expect(srvB?.env["API_TOKEN"]).toBe("env-secret-b");
      expect(srvB?.args).toEqual(["--host", MASKED_SECRET, "--debug", "--token", "secret-arg-b"]);

      // 3. Prototype-pollution & inherited prototype keys MUST be rejected in config.patch!
      const protoPatch = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
      await expect(cli.call("config.patch", { patch: protoPatch })).rejects.toThrow(
        /Unknown config key "__proto__"/,
      );
      await expect(
        cli.call("config.patch", { patch: { constructor: { prototype: { polluted: true } } } }),
      ).rejects.toThrow(/Unknown config key "constructor"/);
      await expect(
        cli.call("config.patch", { patch: { toString: "evil" } }),
      ).rejects.toThrow(/Unknown config key "toString"/);

      // Nested prototype key inside a valid top-level key MUST also be rejected!
      const nestedProtoPatch = JSON.parse(
        '{"inference":{"__proto__":{"polluted":true}}}',
      ) as Record<string, unknown>;
      await expect(cli.call("config.patch", { patch: nestedProtoPatch })).rejects.toThrow(
        /Invalid config key "__proto__"/,
      );
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    } finally {
      await cli.close().catch(() => undefined);
    }
  });

  it("retries transient Unauthorized during stale daemon.token startup race and fails closed when retries exhaust", async () => {
    const createEmbeddedDaemon = vi.fn(() => {
      throw new Error("Must never start embedded daemon on auth failure");
    });

    // Case 1: Attempt 1 sees transient "Unauthorized" (stale token file during startup race),
    // attempt 2 connects cleanly after fresh daemon writes daemon.token.
    let transientAttempts = 0;
    const recovered = await attachOrStartDaemon({
      raceRetryDelayMs: 5,
      createClient: () =>
        ({
          getSocketPath: () => "/tmp/race-token.sock",
          isConnected: () => true,
          connect: async () => {
            transientAttempts += 1;
            if (transientAttempts === 1) {
              throw new Error("Unauthorized");
            }
          },
          call: async (method: string) => {
            if (method === "health") {
              return { ok: true, pid: 4242, uptimeMs: 12, safeMode: false, consecutiveCrashes: 0 };
            }
            return {};
          },
          onEvent: () => () => undefined,
          onReconnect: () => () => undefined,
          onDisconnect: () => () => undefined,
          close: async () => undefined,
        }) as unknown as DaemonIpcClient,
      createEmbeddedDaemon,
    });
    expect(transientAttempts).toBe(2);
    expect(recovered.mode).toBe("attached");
    expect(createEmbeddedDaemon).not.toHaveBeenCalled();
    await recovered.dispose();

    // Case 2: Persistent "Unauthorized" MUST still fail closed once retries exhaust (never spawns embedded).
    let persistentAttempts = 0;
    await expect(
      attachOrStartDaemon({
        raceRetryDelayMs: 5,
        createClient: () =>
          ({
            getSocketPath: () => "/tmp/bad-token.sock",
            isConnected: () => false,
            connect: async () => {
              persistentAttempts += 1;
              throw new Error("Unauthorized");
            },
            close: async () => undefined,
          }) as unknown as DaemonIpcClient,
        createEmbeddedDaemon,
      }),
    ).rejects.toThrow(/Unauthorized/);
    expect(persistentAttempts).toBe(3);
    expect(createEmbeddedDaemon).not.toHaveBeenCalled();
  });
});

describe("attaching while a daemon is still starting (its socket opens before start() finishes)", () => {
  const servers: DaemonIpcServer[] = [];

  afterEach(async () => {
    while (servers.length > 0)
      await servers
        .pop()
        ?.stop()
        .catch(() => undefined);
  });

  /** A real IPC server (socket, token, owner checks) whose `health` answers as the test says. */
  async function standInDaemon(
    health: () => Record<string, unknown>,
    { start = true }: { start?: boolean } = {},
  ) {
    const dir = await makeTempDir("astranavi-attach-window-");
    const socketPath = join(dir, "daemon.sock");
    const tokenFile = join(dir, "daemon.token");
    let healthCalls = 0;
    const server = new DaemonIpcServer({
      socketPath,
      tokenFile,
      handlers: {
        health: () => {
          healthCalls += 1;
          return health();
        },
      },
    });
    servers.push(server);
    if (start) await server.start();
    return { dir, socketPath, tokenFile, server, healthCalls: () => healthCalls };
  }

  const healthAnswer = (ok: boolean, extra: Record<string, unknown> = {}) => ({
    ok,
    pid: process.pid,
    startedAt: null,
    uptimeMs: 0,
    safeMode: false,
    offline: null,
    subsystems: {},
    ...extra,
  });

  const neverEmbedded = () =>
    vi.fn((): AstraDaemon => {
      throw new Error("A daemon is listening: the desktop must attach, never start a second one");
    });

  it("attaches once a daemon that is still starting reports healthy", async () => {
    const readyAt = Date.now() + 300;
    const daemon = await standInDaemon(() => healthAnswer(Date.now() >= readyAt));
    const createEmbeddedDaemon = neverEmbedded();

    const handle = await attachOrStartDaemon({
      socketPath: daemon.socketPath,
      tokenFile: daemon.tokenFile,
      createEmbeddedDaemon,
    });
    try {
      expect(handle.mode).toBe("attached");
      if (handle.mode !== "attached") throw new Error("expected to attach");
      expect(handle.health.ok).toBe(true);
      expect(Date.now()).toBeGreaterThanOrEqual(readyAt);
      expect(daemon.healthCalls()).toBeGreaterThan(1);
      expect(createEmbeddedDaemon).not.toHaveBeenCalled();
    } finally {
      await handle.dispose();
    }
  });

  it("gives up within its deadline, saying so, when the daemon never finishes starting", async () => {
    const daemon = await standInDaemon(() => healthAnswer(false));
    const createEmbeddedDaemon = neverEmbedded();

    const began = Date.now();
    await expect(
      attachOrStartDaemon({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
        notReadyWaitMs: 400,
        createEmbeddedDaemon,
      }),
    ).rejects.toThrow(/has not become ready after 0\.4 s/);
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(400);
    expect(took).toBeLessThan(3000);
    expect(daemon.healthCalls()).toBeGreaterThan(1);
    expect(createEmbeddedDaemon).not.toHaveBeenCalled();
  });

  it("starts its own daemon when the one answering not-ready shuts down instead", async () => {
    // A stand-in client, so the shutdown falls between two attempts rather than on a timer.
    let connects = 0;
    let healthCalls = 0;
    let embeddedStarts = 0;
    const handle = await attachOrStartDaemon({
      createClient: () =>
        ({
          getSocketPath: () => "/tmp/stopping-daemon.sock",
          isConnected: () => true,
          connect: async () => {
            connects += 1;
            // A stopping daemon answers "not ready" until its socket is gone.
            if (connects > 2) throw new DaemonNotRunningError("/tmp/stopping-daemon.sock");
          },
          call: async (method: string) => {
            if (method !== "health") return {};
            healthCalls += 1;
            return healthAnswer(false);
          },
          onEvent: () => () => undefined,
          close: async () => undefined,
        }) as unknown as DaemonIpcClient,
      createEmbeddedDaemon: () => ({
        start: async () => {
          embeddedStarts += 1;
        },
        stop: async () => undefined,
      }),
    });
    expect(handle.mode).toBe("embedded");
    expect(embeddedStarts).toBe(1);
    expect(healthCalls).toBe(2);
    await handle.dispose();
  });

  it("waits out the winner's start after losing a bind race to it", async () => {
    // The probe finds no daemon; as this desktop starts its own, another binds the socket first
    // and is still starting (not ready for 800 ms, longer than the race retries' 6 x 80 ms).
    let readyAt = Number.POSITIVE_INFINITY;
    const winner = await standInDaemon(() => healthAnswer(Date.now() >= readyAt), {
      start: false,
    });
    const handle = await attachOrStartDaemon({
      socketPath: winner.socketPath,
      tokenFile: winner.tokenFile,
      createEmbeddedDaemon: () => ({
        start: async () => {
          await winner.server.start();
          readyAt = Date.now() + 800;
          throw new DaemonAlreadyActiveError(winner.socketPath);
        },
        stop: async () => undefined,
      }),
    });
    try {
      expect(handle.mode).toBe("attached");
      if (handle.mode !== "attached") throw new Error("expected to attach to the winner");
      expect(handle.health.ok).toBe(true);
      expect(Date.now()).toBeGreaterThanOrEqual(readyAt);
    } finally {
      await handle.dispose();
    }
  });

  it("does not wait on a daemon whose data is locked: that will not pass by itself", async () => {
    const daemon = await standInDaemon(() => healthAnswer(false, { locked: true }));
    const createEmbeddedDaemon = neverEmbedded();

    const began = Date.now();
    await expect(
      attachOrStartDaemon({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
        notReadyWaitMs: 10_000,
        createEmbeddedDaemon,
      }),
    ).rejects.toThrow(/data is locked/);
    expect(Date.now() - began).toBeLessThan(2000);
    expect(daemon.healthCalls()).toBe(1);
    expect(createEmbeddedDaemon).not.toHaveBeenCalled();
  });

  it("tells a real daemon whose data is locked from one still starting, and attaches once unlocked", async () => {
    const rig = await makeRig("astranavi-attach-locked-", tempDirs);
    const passphrase = "attach-window-unlock-passphrase";
    const secretBackend = {
      platform: "linux" as const,
      safeStorageAvailable: false,
      hasSecretService: false,
    };
    new EncryptedStore({ dataDir: rig.dataDir, passphrase, secretBackend }).verifyKeyAccess();
    const socketPath = join(rig.dataDir, "daemon.sock");
    const tokenFile = ipcTokenFile(rig);
    const locked = new AstraDaemon({
      dataDirOverride: rig.dataDir,
      workspaceDirOverride: rig.workspace,
      runtimeDirOverride: join(rig.root, "runtime"),
      cacheDirOverride: join(rig.root, "cache"),
      socketPath,
      tokenFile,
      secretBackend,
      serveIpcWhileLocked: true,
      skipBackgroundTimers: true,
    });
    activeDaemons.push(locked);
    await locked.start();
    expect(locked.isLocked()).toBe(true);
    const createEmbeddedDaemon = neverEmbedded();

    const cli = new DaemonIpcClient({ socketPath, tokenFile });
    await cli.connect();
    try {
      expect(await cli.call("health")).toMatchObject({ ok: false, locked: true });
      const began = Date.now();
      await expect(
        attachOrStartDaemon({
          socketPath,
          tokenFile,
          notReadyWaitMs: 10_000,
          createEmbeddedDaemon,
        }),
      ).rejects.toThrow(/her data is locked\. Unlock it/);
      expect(Date.now() - began).toBeLessThan(2000);

      await cli.call("auth.unlockWithPassphrase", {
        passphraseBase64: Buffer.from(passphrase, "utf8").toString("base64"),
      });
    } finally {
      await cli.close();
    }
    const handle = await attachOrStartDaemon({ socketPath, tokenFile, createEmbeddedDaemon });
    try {
      expect(handle.mode).toBe("attached");
      if (handle.mode !== "attached") throw new Error("expected to attach");
      expect(handle.health).toMatchObject({ ok: true, locked: false });
    } finally {
      await handle.dispose();
    }
    expect(createEmbeddedDaemon).not.toHaveBeenCalled();
  });

  it("still fails fast on a real refusal: a wrong token, or a health check that is refused", async () => {
    const daemon = await standInDaemon(() => healthAnswer(false));
    const wrongToken = join(daemon.dir, "wrong.token");
    await writeFile(wrongToken, "not-the-daemons-token", { mode: 0o600 });
    const createEmbeddedDaemon = neverEmbedded();

    const began = Date.now();
    await expect(
      attachOrStartDaemon({
        socketPath: daemon.socketPath,
        tokenFile: wrongToken,
        notReadyWaitMs: 10_000,
        createEmbeddedDaemon,
      }),
    ).rejects.toThrow(/unauthorized/i);
    expect(Date.now() - began).toBeLessThan(2000);
    expect(daemon.healthCalls()).toBe(0);

    const refusing = await standInDaemon(() => {
      throw new Error("Refused: this client may not ask");
    });
    const refusedAt = Date.now();
    await expect(
      attachOrStartDaemon({
        socketPath: refusing.socketPath,
        tokenFile: refusing.tokenFile,
        notReadyWaitMs: 10_000,
        createEmbeddedDaemon,
      }),
    ).rejects.toThrow(/Refused: this client may not ask/);
    expect(Date.now() - refusedAt).toBeLessThan(2000);
    expect(refusing.healthCalls()).toBe(1);
    expect(createEmbeddedDaemon).not.toHaveBeenCalled();
  });
});
