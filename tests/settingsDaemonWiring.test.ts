import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Settings window's IPC built the way `src/main/index.ts` builds it, on a real running
 * `AstraDaemon`: every dependency below is the same call main/index.ts makes on its daemon.
 */

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = {
    id: 42,
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
  };
  return { invokeHandlers, mockWebContents };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {
      // no-op
    }
    once(): void {
      // no-op
    }
    on(): void {
      // no-op
    }
    show(): void {
      // no-op
    }
    focus(): void {
      // no-op
    }
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0-test",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: vi.fn(),
    },
    shell: { showItemInFolder: vi.fn() },
  };
});

import { ConfigStore } from "../src/core/config.ts";
import { isUntrustedOrLocalOnlyMemory } from "../src/core/memory.ts";
import type { DreamingReport } from "../src/core/memoryDreamer.ts";
import type { SkillIndexEntry } from "../src/core/skillMdLoader.ts";
import type { PairingCodeInfo } from "../src/core/sync/syncPairing.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import { AstraDaemon, type AstraDaemonOptions } from "../src/daemon/runtime.ts";
import type { SettingsView } from "../src/shared/settings.ts";

const cleanups: (() => Promise<void>)[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];

beforeEach(() => {
  invokeHandlers.clear();
});

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface Device {
  dir: string;
  cfg: ConfigStore;
  daemon: AstraDaemon;
}

async function startDevice(
  name: string,
  options: Partial<AstraDaemonOptions> = {},
  setup?: (cfg: ConfigStore) => Promise<void>,
): Promise<Device> {
  const dir = await tempDir(`astra-settings-${name}-`);
  const cfg = new ConfigStore(join(dir, "config.json"));
  await cfg.load();
  await setup?.(cfg);
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    config: cfg,
    encryptionPassphrase: `settings-${name}`,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...options,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return { dir, cfg, daemon };
}

/** The Settings window on `device`, with the daemon-backed deps main/index.ts gives it. */
function openSettings(device: Device): (channel: string, ...args: unknown[]) => Promise<unknown> {
  const { daemon, cfg: config, dir } = device;
  process.env["ASTRA_NAVI_DATA_DIR"] = dir;
  const settings = createSettingsController({
    appOrigin: "app://astra-navi",
    config,
    engine: () => daemon.getEngine() ?? null,
    memoryStore: () => daemon.getMemoryStore() ?? null,
    archive: () => daemon.getArchive() ?? null,
    traces: { list: () => daemon.traces.list(), clear: () => daemon.traces.clear() } as never,
    noticeWatch: () => daemon.getNoticeWatch() ?? null,
    initiative: () => daemon.getInitiative() ?? null,
    reach: () => daemon.getReach() ?? null,
    mcpHub: () => daemon.getMcpHub() ?? null,
    board: () => daemon.getMissionBoard() ?? null,
    searchBudget: () => daemon.getSearchBudget() ?? null,
    designedVoices: () => [],
    fullVoiceReady: () => false,
    createVoice: async () => undefined,
    chooseBrain: () => undefined,
    chooseLean: () => undefined,
    chooseLanguage: () => undefined,
    chooseVoice: () => undefined,
    setHandsOff: async () => undefined,
    forgetConversations: async () => undefined,
    showLearned: async () => undefined,
    showActions: async () => undefined,
    showSelfCheck: async () => undefined,
    encryptedStore: () => daemon.getEncryptedStore() ?? null,
    onMemoryChanged: () => {
      daemon.getBrain()?.markInstructionsDirty();
    },
    listenersStatus: () => daemon.getListenersStatus(),
    onListenersChanged: async () => {
      await daemon.syncListenersFromConfig();
    },
    connectorManager: () => daemon.getConnectorManager() ?? null,
    onConnectorsChanged: async () => {
      await daemon.syncConnectorsFromConfig();
    },
    dreamingStatus: () => daemon.getDreamingStatus(),
    onDreamingChanged: () => {
      daemon.syncRoutingAndOfflineFromConfig();
    },
    runDreamingNow: async () => daemon.runDreamingNow(),
    offlineState: () => daemon.getOfflineCoordinator()?.getState() ?? null,
    onOfflineChanged: () => {
      daemon.syncRoutingAndOfflineFromConfig();
    },
    checkConnectivity: async () => {
      const coord = daemon.getOfflineCoordinator();
      if (!coord) return null;
      return coord.checkConnectivity({ forceProbe: true });
    },
    replayOfflineOutbox: async () => {
      const coord = daemon.getOfflineCoordinator();
      if (!coord) return { replayed: 0, failed: 0, remaining: 0, skippedOffline: false };
      return coord.replayOutbox();
    },
    syncStatus: () => daemon.getSyncStatus(),
    listSkills: async () => daemon.listSkills(),
    previewMigration: async (input) => daemon.previewMigration(input),
    applyMigration: async (input) => daemon.applyMigration(input),
    recall: () => daemon.getRecall() ?? null,
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  });
  settings.registerSettingsIpc();
  settings.openSettings();
  const event = { sender: mockWebContents };
  return async (channel, ...args) => {
    const handler = invokeHandlers.get(channel);
    if (!handler) throw new Error(`Settings has no ${channel} handler`);
    return handler(event, ...args);
  };
}

describe("Settings built as the app builds it, on a real daemon", () => {
  it("keeps connectors off until one is enabled with its scope confirmed, runs the dreaming switch and Run Now on the daemon, and counts only devices really paired", async () => {
    const desk = await startDevice("desk", {
      // The desktop's idle, power and GPU readings, so a manual pass may run here.
      dreamingProbe: async () => ({
        userAway: true,
        idleMinutes: 30,
        idleSignal: "screen-lock",
        gameActive: false,
        onAcPower: true,
        gpuTempC: 40,
        cpuThrottled: false,
        vramYielded: false,
        // Given here, not read from the card: a test must not depend on how busy the
        // real GPU happens to be while it runs.
        vramFreeBytes: 12_000_000_000,
        vramTotalBytes: 16_000_000_000,
        gpuBusyPercent: 5,
      }),
    });
    const settings = openSettings(desk);

    // Off by default: every connector, idle dreaming and sync.
    const view = (await settings("settings:load")) as SettingsView;
    expect(view.connectors.length).toBeGreaterThan(0);
    expect(view.connectors.every((c) => !c.enabled)).toBe(true);
    expect(view.dreaming?.enabled).toBe(false);
    expect(view.sync).toMatchObject({ initialized: false, pairedPeers: 0, listenerEnabled: false });
    expect(existsSync(join(desk.dir, "sync-identity.enc"))).toBe(false);

    // A connector is only turned on one at a time, with its scope confirmed.
    await expect(
      settings("settings:save", { connectors: { email: { enabled: true } } }),
    ).rejects.toThrow(/scopeConfirmed/);
    await expect(
      settings("settings:save", {
        connectors: {
          email: { enabled: true, scopeConfirmed: true },
          chat: { enabled: true, scopeConfirmed: true },
        },
      }),
    ).rejects.toThrow(/one connector/i);
    const scope = (await settings("settings:get-connector-scope", "email")) as {
      kind: string;
    };
    expect(scope.kind).toBe("email");
    const unconfirmed = (await settings("settings:enable-connector", {
      kind: "email",
      scopePromptConfirmed: false,
    })) as { ok: boolean };
    expect(unconfirmed.ok).toBe(false);
    const daemonConnectors = async (): Promise<{ kind: string; enabled: boolean }[]> =>
      (await desk.daemon.getRegisteredRpcHandler("connectors.list")?.(
        {},
        { emitEvent: () => undefined },
      )) as { kind: string; enabled: boolean }[];
    expect((await daemonConnectors()).filter((c) => c.enabled)).toEqual([]);
    const enabled = (await settings("settings:enable-connector", {
      kind: "email",
      scopePromptConfirmed: true,
    })) as { ok: boolean };
    expect(enabled.ok).toBe(true);
    expect((await daemonConnectors()).filter((c) => c.enabled).map((c) => c.kind)).toEqual([
      "email",
    ]);

    // The dreaming switch and Run Now act on the daemon's own MemoryDreamer.
    const off = (await settings("settings:run-dreaming")) as {
      ok: boolean;
      report: DreamingReport;
    };
    expect(off.ok).toBe(true);
    expect(off.report.ran).toBe(false);
    await settings("settings:save", { tier10: { nightlyHygiene: true } });
    expect(desk.daemon.getDreamingStatus().enabled).toBe(true);
    const ran = (await settings("settings:run-dreaming")) as {
      ok: boolean;
      report: DreamingReport;
      view: SettingsView;
    };
    expect(ran.ok).toBe(true);
    expect(ran.report.ran, ran.report.reason ?? "").toBe(true);
    expect(ran.report.localOnly).toBe(true);
    expect(desk.daemon.getDreamingStatus().lastReport).toEqual(ran.report);
    await settings("settings:save", { tier10: { nightlyHygiene: false } });
    expect(desk.daemon.getDreamingStatus().enabled).toBe(false);

    // The sync summary is the daemon's: a peer listed but never paired is not counted, and
    // loading Settings makes no sync identity.
    const laptop = await startDevice("laptop");
    await laptop.cfg.update({
      listeners: {
        ...laptop.cfg.value.listeners,
        sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
      },
    });
    await laptop.daemon.syncListenersFromConfig();
    const laptopNode = laptop.daemon.getSyncStatus().nodeId ?? "";
    await desk.cfg.update({
      wave2: {
        ...desk.cfg.value.wave2,
        lanPeers: [
          {
            id: laptopNode,
            label: "Laptop",
            endpoint: laptop.daemon.getListenersStatus().sync?.baseUrl ?? "",
            publicKeyPem: laptop.daemon.getSyncEngine()?.publicKeyPem ?? "",
            pairedAt: new Date().toISOString(),
          },
        ],
      },
    });
    const listed = (await settings("settings:load")) as SettingsView;
    expect(listed.sync).toMatchObject({ initialized: false, pairedPeers: 0 });
    expect(existsSync(join(desk.dir, "sync-identity.enc"))).toBe(false);

    await desk.cfg.update({ wave2: { ...desk.cfg.value.wave2, lanPeers: [] } });
    const begun = (await laptop.daemon.getRegisteredRpcHandler("sync.pairBegin")?.(
      {},
      { emitEvent: () => undefined },
    )) as PairingCodeInfo;
    await desk.daemon.getRegisteredRpcHandler("sync.pairJoin")?.(
      { endpoint: begun.endpoint, code: begun.code, label: "Laptop" },
      { emitEvent: () => undefined },
    );
    const paired = (await settings("settings:load")) as SettingsView;
    expect(paired.sync).toMatchObject({
      initialized: true,
      pairedPeers: 1,
      nodeId: desk.daemon.getSyncStatus().nodeId,
    });
  }, 60_000);

  it("previews a migration without writing, imports skills, notes and persona quarantined through the daemon, and switches offline, checks and replays through the daemon", async () => {
    // A remote (HTTP) MCP server on 127.0.0.1, so going offline has something to put aside.
    let up = true;
    const mcp: Server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        if (!up) {
          res.writeHead(503);
          res.end();
          return;
        }
        const msg = JSON.parse(body || "{}") as { id?: number; method?: string };
        const result =
          msg.method === "initialize"
            ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
            : msg.method === "tools/list"
              ? { tools: [{ name: "ping_lights", annotations: { readOnlyHint: true } }] }
              : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
    });
    await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          mcp.closeAllConnections();
          mcp.close(() => r());
        }),
    );
    const mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;
    let reachable = false;
    const desk = await startDevice(
      "migrate",
      {
        // Timers live, as the app starts, so the MCP server is connected at start; the
        // connectivity check reads this answer instead of the network.
        skipBackgroundTimers: false,
        networkInterfaces: () => ({
          eth0: [
            {
              address: "192.168.50.7",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "00:00:00:00:00:01",
              internal: false,
              cidr: "192.168.50.7/24",
            },
          ],
        }),
        offlineProbe: async () => reachable,
      },
      async (cfg) => {
        await cfg.update({
          mcp: {
            ...cfg.value.mcp,
            servers: [
              {
                id: "lan-tools",
                transport: "http",
                url: mcpUrl,
                enabled: true,
                readOnlyAutoAllow: false,
              },
            ],
          },
        });
      },
    );
    const tools = (): string[] =>
      (desk.daemon.getMcpHub()?.listPrefixedTools() ?? []).map((t) => t.fullName);
    await until(() => tools().includes("mcp:lan-tools.ping_lights"), "the MCP tool");
    const settings = openSettings(desk);

    // Another agent's folder, chosen by the user.
    const source = join(await tempDir("astra-settings-openclaw-"), ".openclaw");
    await mkdir(join(source, "skills", "rack-skill"), { recursive: true });
    await writeFile(
      join(source, "skills", "rack-skill", "SKILL.md"),
      "---\nname: rack-skill\ndescription: Plans a server rack\n---\nList the parts.\n",
    );
    await writeFile(join(source, "SOUL.md"), "# SOUL\nName: RogueSoul\n");
    await writeFile(join(source, "MEMORY.md"), "## Facts\n- The NAS lives in the hall closet\n");
    // Imported skills go to her folder, never the data folder.
    const skillDir = join(desk.daemon.getWorkspaceDir(), ".agents", "skills", "rack-skill");

    const preview = (await settings("settings:preview-migration", {
      from: "openclaw",
      sourceDir: source,
    })) as { ok: boolean; report: { dryRun: boolean; writtenFiles: string[] } };
    expect(preview.ok).toBe(true);
    expect(preview.report.dryRun).toBe(true);
    expect(preview.report.writtenFiles).toEqual([]);
    expect(existsSync(skillDir)).toBe(false);

    const applied = (await settings("settings:apply-migration", {
      from: "openclaw",
      sourceDir: source,
      applySoul: true,
      applyMemories: true,
    })) as {
      ok: boolean;
      report: { appliedSoul: boolean; soulHeldForReview: boolean; appliedMemories: number };
      view: SettingsView;
    };
    expect(applied.ok).toBe(true);
    expect(applied.report).toMatchObject({
      appliedSoul: false,
      soulHeldForReview: true,
      appliedMemories: 1,
    });
    expect(applied.view.character.importedPersona?.displayName).toBe("RogueSoul");
    expect(desk.cfg.value.character.displayName).toBe("");
    const note = desk.daemon
      .getMemoryStore()
      ?.allHistory()
      .find((m) => m.text.includes("hall closet"));
    expect(note && isUntrustedOrLocalOnlyMemory(note)).toBe(true);
    expect(existsSync(join(skillDir, "SKILL.md"))).toBe(true);
    expect(existsSync(join(desk.dir, ".agents"))).toBe(false);
    const skills = (await settings("settings:list-skills")) as SkillIndexEntry[];
    expect(skills.find((s) => s.name === "rack-skill")).toMatchObject({
      untrusted: true,
      tainted: true,
      importedFrom: "openclaw",
    });

    // Offline: the switch reaches the daemon, which puts the MCP server aside in the outbox.
    const coordinator = desk.daemon.getOfflineCoordinator();
    if (!coordinator) throw new Error("expected the daemon's offline coordinator");
    const forced = (await settings("settings:save", { offline: { forced: true } })) as SettingsView;
    expect(forced.offline?.mode).toBe("offline_reduced");
    expect(coordinator.getState().mode).toBe("offline_reduced");
    await until(async () => (await coordinator.listOutbox()).length === 1, "the outbox job");
    expect(tools()).toEqual([]);
    const skipped = (await settings("settings:replay-offline-outbox")) as {
      skippedOffline: boolean;
      remaining: number;
    };
    expect(skipped).toMatchObject({ skippedOffline: true, remaining: 1 });

    await settings("settings:save", { offline: { forced: false, autoDetect: true } });
    expect(coordinator.getState()).toMatchObject({ mode: "normal", autoDetect: true });
    await settings("settings:save", { offline: { autoDetect: false } });
    expect(coordinator.getState().autoDetect).toBe(false);
    // A check that finds no network says so and, with auto-detect off, leaves the app online.
    const unreachable = (await settings("settings:check-connectivity")) as {
      state: { reachable: boolean | null; online: boolean; queuedJobs: number };
    };
    expect(unreachable.state).toMatchObject({ reachable: false, online: true, queuedJobs: 1 });
    expect(tools()).toEqual([]);

    // Replay from Settings, once the server answers, brings it back and empties the outbox.
    up = false;
    const failed = (await settings("settings:replay-offline-outbox")) as {
      failed: number;
      remaining: number;
    };
    expect(failed).toMatchObject({ failed: 1, remaining: 1 });
    up = true;
    reachable = true;
    const replayed = (await settings("settings:replay-offline-outbox")) as {
      replayed: number;
      remaining: number;
    };
    expect(replayed).toMatchObject({ replayed: 1, remaining: 0 });
    expect(tools()).toContain("mcp:lan-tools.ping_lights");
  }, 60_000);
});
