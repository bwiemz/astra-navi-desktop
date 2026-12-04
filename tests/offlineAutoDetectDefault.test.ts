import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  OfflineCoordinator,
  type NetworkInterfacesProvider,
} from "../src/core/offlineCoordinator.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { DaemonIpcClient, type DaemonRpcContext } from "../src/daemon/ipcServer.ts";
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

/** A daemon serving the `astra` CLI on a socket in its own temp dir; no standalone fallback. */
async function startServingDaemon(
  options: { offlineProbe?: () => Promise<boolean> } = {},
): Promise<{
  daemon: AstraDaemon;
  cli: (args: string[]) => Promise<{ code: number; out: string; err: string }>;
}> {
  const dir = await tempDir();
  const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
  process.env["ASTRA_NAVI_DATA_DIR"] = dir;
  cleanups.push(() => {
    if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
    else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
    return Promise.resolve();
  });
  const socketPath = join(dir, "offline-cli.sock");
  const tokenFile = join(dir, "offline-cli.token");
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    socketPath,
    tokenFile,
    skipBackgroundTimers: true,
    networkInterfaces: WIRED_NETWORK,
    ...(options.offlineProbe ? { offlineProbe: options.offlineProbe } : {}),
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  const cli = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    let out = "";
    let err = "";
    const code = await runCli(args, {
      stdout: { write: (s: string) => void (out += s) },
      stderr: { write: (s: string) => void (err += s) },
      createClient: () => new DaemonIpcClient({ socketPath, tokenFile }),
      createDaemon: () => {
        throw new Error("the CLI must reach the running daemon, not start its own");
      },
    });
    return { code, out, err };
  };
  return { daemon, cli };
}

describe("a manual connectivity check with offline auto-detection off", () => {
  it("reports an unreachable network without leaving the app offline", async () => {
    const dir = await tempDir();
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      networkInterfaces: WIRED_NETWORK,
      // The provider cannot be reached when the user asks for a check.
      offlineProbe: () => Promise.resolve(false),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const offline = daemon.getOfflineCoordinator();
    if (!offline) throw new Error("no offline coordinator");
    const check = daemon.getRegisteredRpcHandler("offline.check");
    if (!check) throw new Error("no offline.check handler");

    const state = (await check({}, { emitEvent: () => undefined, principal: "test" })) as {
      reachable: boolean | null;
      online: boolean;
      mode: string;
      autoDetect: boolean;
      lastCheckedAt: string | null;
    };

    // With auto-detection off nothing would look again, so the check does not take the app
    // offline: it stays online unless the user forces offline mode...
    expect(offline.isOffline()).toBe(false);
    expect(state).toMatchObject({ online: true, mode: "normal", autoDetect: false });
    expect(offline.guardExternalWebCall("web search").allowed).toBe(true);
    // ...and what the check found is reported.
    expect(state.reachable).toBe(false);
    expect(typeof state.lastCheckedAt).toBe("string");
  });

  it("`astra offline check` against the daemon reports the network unreachable and the app online", async () => {
    const { daemon, cli } = await startServingDaemon({
      offlineProbe: () => Promise.resolve(false),
    });

    const json = await cli(["offline", "check", "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({
      reachable: false,
      online: true,
      mode: "normal",
      autoDetect: false,
    });

    const plain = await cli(["offline", "check"]);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("reachable=false");
    expect(plain.out).toContain("mode=normal");
    expect(daemon.getOfflineCoordinator()?.isOffline()).toBe(false);
  });

  it("`astra offline check` with auto-detection on takes the app offline and back", async () => {
    let reachable = false;
    const { daemon, cli } = await startServingDaemon({
      offlineProbe: () => Promise.resolve(reachable),
    });
    expect((await cli(["offline", "auto", "on"])).code).toBe(0);

    const down = await cli(["offline", "check", "--json"]);
    expect(JSON.parse(down.out)).toMatchObject({
      reachable: false,
      online: false,
      mode: "offline_reduced",
    });
    expect(daemon.getOfflineCoordinator()?.isOffline()).toBe(true);

    reachable = true;
    const up = await cli(["offline", "check", "--json"]);
    expect(JSON.parse(up.out)).toMatchObject({ reachable: true, online: true, mode: "normal" });
    expect(daemon.getOfflineCoordinator()?.isOffline()).toBe(false);
  });
});

describe("`astra offline auto` against a running daemon", () => {
  it("turns offline auto-detection on and then off again", async () => {
    const { daemon, cli } = await startServingDaemon();
    const offline = daemon.getOfflineCoordinator();
    if (!offline) throw new Error("no offline coordinator");
    expect(daemon.getConfigStore().value.offline.autoDetect).toBe(false);
    expect(offline.getState().autoDetect).toBe(false);

    const on = await cli(["offline", "auto", "on", "--json"]);
    expect(on.code).toBe(0);
    expect(JSON.parse(on.out)).toMatchObject({ autoDetect: true });
    expect(daemon.getConfigStore().value.offline.autoDetect).toBe(true);
    expect(offline.getState().autoDetect).toBe(true);

    const off = await cli(["offline", "auto", "off"]);
    expect(off.code).toBe(0);
    expect(off.out).toContain("Offline auto-detection: OFF");
    expect(daemon.getConfigStore().value.offline.autoDetect).toBe(false);
    expect(offline.getState().autoDetect).toBe(false);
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
