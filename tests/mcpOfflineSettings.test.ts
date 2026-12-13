import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { buildMcpServerViews, registerMcpIpc } from "../src/main/mcpIpc.ts";
import type { SettingsView } from "../src/shared/settings.ts";
import { startHttpMcpServer, type HttpMcpServer } from "./helpers/httpMcpServer.ts";
import { testLimit } from "./helpers/testLimit.ts";

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
const ipcHandlers = vi.hoisted(() => new Map<string, IpcHandler>());
// Settings' MCP handlers, registered as Electron would, without Electron.
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => ipcHandlers.set(channel, handler),
  },
}));

/**
 * Offline reduced mode holds remote (HTTP) MCP servers back until the user is online again.
 * Settings' MCP buttons go through the same rule: what they save waits, and its connection
 * is put in the outbox, instead of being made at once.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

async function startMcp(): Promise<HttpMcpServer> {
  const { server, close } = await startHttpMcpServer();
  cleanups.push(close);
  return server;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-mcp-offline-settings-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startDaemon(dataDir?: string): Promise<AstraDaemon> {
  const dir = dataDir ?? (await tempDir());
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return daemon;
}

/** Settings' MCP handlers, wired to the daemon as `src/main/index.ts` wires them. */
function settingsFor(
  daemon: AstraDaemon,
): (channel: string, ...args: unknown[]) => Promise<unknown> {
  const config = daemon.getConfigStore();
  registerMcpIpc({
    config,
    mcpHub: () => daemon.getMcpHub(),
    mcpServersToConnect: (servers) => daemon.mcpServersToConnect(servers),
    fromSettingsWindow: () => true,
    settingsView: () =>
      ({
        mcpServers: buildMcpServerViews(config.value.mcp.servers, daemon.getMcpHub()),
      }) as SettingsView,
  });
  return async (channel, ...args) => {
    const handler = ipcHandlers.get(channel);
    if (!handler) throw new Error(`${channel} is not registered`);
    return handler({}, ...args);
  };
}

function connected(daemon: AstraDaemon, id: string): boolean {
  return (daemon.getMcpHub()?.statusSnapshot() ?? []).some((s) => s.id === id && s.connected);
}

describe("Settings' MCP buttons while offline", () => {
  it("connect no remote server while offline, queue it instead, and replay connects it back online", async () => {
    const mcp = await startMcp();
    const daemon = await startDaemon();
    const settings = settingsFor(daemon);
    expect(await daemon.setForcedOffline(true)).toMatchObject({ mode: "offline_reduced" });

    const added = (await settings("mcp:add-server", {
      id: "lan-tools",
      transport: "http",
      url: mcp.url,
    })) as { ok: boolean; warning?: string };
    expect(added.ok).toBe(true);
    expect(added.warning).toMatch(/back online/);

    const toggledOff = (await settings("mcp:toggle-server", "lan-tools", false)) as {
      ok: boolean;
    };
    expect(toggledOff.ok).toBe(true);
    const toggledOn = (await settings("mcp:toggle-server", "lan-tools", true)) as {
      ok: boolean;
      note?: string;
    };
    expect(toggledOn).toMatchObject({ ok: true, note: expect.stringMatching(/back online/) });
    await settings("mcp:set-read-only-auto", "lan-tools", true);
    await settings("mcp:set-always-offer", "lan-tools", true);
    const reconnect = (await settings("mcp:reconnect-server", "lan-tools")) as {
      ok: boolean;
      error?: string;
    };
    expect(reconnect).toMatchObject({ ok: false, error: expect.stringMatching(/back online/) });

    // Nothing reached the server, and its connection waits in the outbox.
    expect(mcp.initializes()).toBe(0);
    expect(connected(daemon, "lan-tools")).toBe(false);
    const outbox = (await daemon.getOfflineCoordinator()?.listOutbox()) ?? [];
    expect(outbox.map((job) => job.kind)).toEqual(["remote_mcp"]);

    // Back online, the replay connects it.
    await daemon.setForcedOffline(false);
    const replay = daemon.getRegisteredRpcHandler("offline.replayOutbox");
    if (!replay) throw new Error("offline.replayOutbox is not registered");
    await replay({}, { emitEvent: () => undefined });
    expect(mcp.initializes()).toBeGreaterThan(0);
    expect(connected(daemon, "lan-tools")).toBe(true);
  }, testLimit(30_000));
});
