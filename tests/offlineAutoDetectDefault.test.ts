import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import {
  OfflineCoordinator,
  type NetworkInterfacesProvider,
} from "../src/core/offlineCoordinator.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { startRecordingCloud, type RecordingCloud } from "./helpers/recordingCloud.ts";

/**
 * Offline auto-detection probes the network: with it on, the daemon sends a HEAD request
 * to a configured provider every minute. It is off unless the user turns it on, and while
 * it is off the daemon sends nothing to find out whether it is online.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const WIRED_NETWORK: NetworkInterfacesProvider = () => ({
  eth0: [
    {
      address: "192.168.1.10",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "00:00:00:00:00:01",
      internal: false,
      cidr: "192.168.1.10/24",
    },
  ],
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-offline-probe-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A daemon with its background timers running, an enabled cloud provider and a network. */
async function startProbingDaemon(): Promise<{
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}> {
  const cloud = await startRecordingCloud();
  cleanups.push(() => cloud.close());
  const dir = await tempDir();
  // Only the minute timers are simulated, so the test does not wait a minute.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    fetchImpl: cloud.fetchImpl,
    networkInterfaces: WIRED_NETWORK,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  const store = daemon.getConfigStore();
  await store.update({
    providers: {
      ...store.value.providers,
      openai: {
        enabled: true,
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-offline-probe-test-1234567890",
      },
    },
  });
  daemon.syncRoutingAndOfflineFromConfig();
  const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`no RPC handler for ${method}`);
    return handler(params, ctx);
  };
  return { daemon, cloud, rpc };
}

async function letAMinutePass(): Promise<void> {
  vi.advanceTimersByTime(61_000);
  // The timer's work is asynchronous; real timeouts are not faked.
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
}

describe("offline auto-detection is off by default and sends nothing while off", () => {
  it("sends no connectivity probe with the default settings", async () => {
    const { daemon, cloud } = await startProbingDaemon();

    await letAMinutePass();
    await letAMinutePass();

    expect(cloud.requests().map((r) => `${r.method} ${r.originalUrl}`)).toEqual([]);
    expect(daemon.getConfigStore().value.offline.autoDetect).toBe(false);
    expect(daemon.getOfflineCoordinator()?.getState().autoDetect).toBe(false);
  });

  it("probes the provider once a minute after the user turns it on", async () => {
    const { cloud, rpc } = await startProbingDaemon();

    await rpc("offline.setAutoDetect", { autoDetect: true });
    await letAMinutePass();

    expect(cloud.requests().map((r) => `${r.method} ${r.originalUrl}`)).toEqual([
      "HEAD https://api.openai.com/v1",
    ]);

    await rpc("offline.setAutoDetect", { autoDetect: false });
    await letAMinutePass();
    expect(cloud.requests()).toHaveLength(1);
  });
});

describe("offline auto-detection in a config written by an older version", () => {
  it("turns off the old default once, and keeps a choice made after that", async () => {
    const dir = await tempDir();
    const file = join(dir, "config.json");
    await writeFile(file, JSON.stringify({ offline: { forced: false, autoDetect: true } }), "utf8");

    const migrated = new ConfigStore(file);
    await migrated.load();
    expect(migrated.value.offline.autoDetect).toBe(false);
    await migrated.update({ offline: { ...migrated.value.offline, autoDetect: true } });

    const reloaded = new ConfigStore(file);
    await reloaded.load();
    expect(reloaded.value.offline.autoDetect).toBe(true);
    const saved = JSON.parse(await readFile(file, "utf8")) as {
      offline: { autoDetect: boolean };
    };
    expect(saved.offline.autoDetect).toBe(true);
  });

  it("starts a new install with it off, and keeps it on once turned on", async () => {
    const dir = await tempDir();
    const file = join(dir, "config.json");
    const fresh = new ConfigStore(file);
    await fresh.load();
    expect(fresh.value.offline.autoDetect).toBe(false);
    await fresh.update({ offline: { ...fresh.value.offline, autoDetect: true } });

    const reloaded = new ConfigStore(file);
    await reloaded.load();
    expect(reloaded.value.offline.autoDetect).toBe(true);
  });
});

describe("turning offline auto-detection off", () => {
  it("does not leave the app offline from what auto-detection last saw", async () => {
    const dir = await tempDir();
    const store = new ConfigStore(join(dir, "config.json"));
    await store.load();
    await store.update({ offline: { ...store.value.offline, autoDetect: true } });
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      // No network interface at all: auto-detection takes the app offline at start.
      networkInterfaces: () => ({}),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const offline = daemon.getOfflineCoordinator();
    if (!offline) throw new Error("no offline coordinator");
    expect(offline.isOffline()).toBe(true);

    const handler = daemon.getRegisteredRpcHandler("offline.setAutoDetect");
    if (!handler) throw new Error("no offline.setAutoDetect handler");
    await handler({ autoDetect: false }, { emitEvent: () => undefined, principal: "test" });

    expect(offline.isOffline()).toBe(false);
    expect(offline.getState()).toMatchObject({ online: true, mode: "normal", reason: null });
  });

  it("keeps offline mode the user forced", () => {
    const offline = new OfflineCoordinator({ forcedOffline: true, autoDetect: true });
    offline.setAutoDetect(false);
    expect(offline.isOffline()).toBe(true);
  });

  it("is off in a coordinator made without saying, so it probes nothing", async () => {
    let probes = 0;
    const offline = new OfflineCoordinator({
      probeConnectivity: () => {
        probes += 1;
        return Promise.resolve(false);
      },
    });

    const state = await offline.checkConnectivity();

    expect(probes).toBe(0);
    expect(state).toMatchObject({ autoDetect: false, online: true });
  });
});
