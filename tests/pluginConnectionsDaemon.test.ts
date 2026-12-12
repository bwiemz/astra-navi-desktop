/**
 * The connections a user sets up for a plugin (an address, and for some a token), through the
 * daemon's RPC and the `astra plugin connections` commands.
 *
 * Every test runs a real `AstraDaemon` on a temp data folder, with copies of the bundled
 * plugins (their release signatures stay valid) in a temp plugins folder. Addresses that are
 * only saved are never contacted; the ones that are tried are on 127.0.0.0/8.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { EncryptedStore, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { configFile } from "../src/core/paths.ts";
import { pluginPinId } from "../src/core/pluginApproval.ts";
import { CONFIG_SEALED_FILE } from "../src/core/sealedConfig.ts";
import { collectConfigRedactionLists } from "../src/core/supportBundle.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { sealedConfigJsonOnDisk, topLevelFilesHolding } from "./helpers/sealedConfig.ts";
import type {
  PluginConnectionActionResult,
  PluginConnectionsView,
} from "../src/shared/pluginConnections.ts";
import { createUnavailableWasmtimeProbeStatus } from "../src/shared/wasmPluginSandbox.ts";

// Made up for these tests; they open nothing anywhere.
const FAKE_TOKEN = "fake-test-token-not-real-0001";
const OTHER_FAKE_TOKEN = "fake-test-token-not-real-0002";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

interface Rig {
  dir: string;
  dataDir: string;
  pluginsDir: string;
  daemon: AstraDaemon;
  newDaemon: (passphrase?: string) => AstraDaemon;
  restart: () => Promise<void>;
  rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  view: () => Promise<PluginConnectionsView>;
  resolved: string[];
}

const BUNDLED = ["home-assistant-mqtt", "obs-cohost", "homelab-ops", "local-vault-rag"] as const;

async function startRig(
  options: { resolve?: Record<string, string[]>; start?: boolean } = {},
): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plugin-connections-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const pluginsDir = join(dir, "plugins");
  for (const id of BUNDLED) {
    await cp(join(process.cwd(), "plugins", id), join(pluginsDir, id), { recursive: true });
  }
  const dataDir = join(dir, "data");
  const resolved: string[] = [];
  const newDaemon = (passphrase?: string): AstraDaemon =>
    new AstraDaemon({
      dataDirOverride: dataDir,
      pluginsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      // Never probes the network: these tests say when the daemon is offline.
      offlineProbe: async () => true,
      ...(passphrase !== undefined ? { encryptionPassphrase: passphrase } : {}),
      pluginSandboxOptions: {
        // Approving is tested here, not running: say the sandbox is there on any machine.
        platform: "linux",
        probeBwrap: async () => true,
        // Nor is the host asked for a Wasmtime: a machine without one answers the same.
        probeWasmtime: async () => createUnavailableWasmtimeProbeStatus("not installed"),
        // Names are never looked up for real: each test says what a name points to.
        resolveHost: async (host: string) => {
          resolved.push(host);
          return options.resolve?.[host] ?? [];
        },
      },
    });
  const rig: Rig = {
    dir,
    dataDir,
    pluginsDir,
    daemon: newDaemon(),
    newDaemon,
    resolved,
    restart: async () => {
      await rig.daemon.stop();
      rig.daemon = newDaemon();
      await rig.daemon.start();
    },
    rpc: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      const handler = rig.daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`No RPC handler for ${method}`);
      return (await handler(params, { emitEvent: () => undefined })) as T;
    },
    view: () => rig.rpc<PluginConnectionsView>("plugins.connections.list"),
  };
  cleanups.push(() => rig.daemon.stop());
  if (options.start !== false) await rig.daemon.start();
  return rig;
}

const plugin = (
  view: PluginConnectionsView,
  id: string,
): PluginConnectionsView["plugins"][number] => {
  const found = view.plugins.find((p) => p.id === id);
  if (!found) throw new Error(`no plugin ${id} in the view`);
  return found;
};

const set = (rig: Rig, params: Record<string, unknown>): Promise<PluginConnectionActionResult> =>
  rig.rpc<PluginConnectionActionResult>("plugins.connections.set", params);

async function approve(rig: Rig, pluginId: string): Promise<{ ok: boolean; message: string }> {
  const asked = await rig.rpc<{ ok: boolean; fingerprint?: string }>("plugins.approve", {
    pluginId,
  });
  return rig.rpc("plugins.approve", { pluginId, fingerprint: asked.fingerprint });
}

interface SilentListener {
  port: number;
  connections: () => number;
  bytes: () => number;
}

/** A TCP listener on loopback that counts connections and every byte sent to it. */
async function startSilentListener(host: string): Promise<SilentListener> {
  let connections = 0;
  let bytes = 0;
  const server: Server = createServer((socket) => {
    connections += 1;
    socket.on("data", (chunk) => {
      bytes += chunk.length;
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    bytes: () => bytes,
  };
}

/** A loopback port with nothing listening on it. */
async function closedPort(host: string): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function cliRig(rig: Rig, stdin?: string) {
  const io = { out: "", err: "" };
  const deps = {
    stdout: { write: (s: string) => void (io.out += s) },
    stderr: { write: (s: string) => void (io.err += s) },
    ...(stdin !== undefined ? { stdin: Readable.from([stdin]) } : {}),
    createDaemon: () => rig.newDaemon(),
  };
  return {
    io,
    run: async (...args: string[]): Promise<number> => {
      io.out = "";
      io.err = "";
      return runCli([...args, "--standalone"], deps);
    },
  };
}

describe("plugin connections through the daemon", () => {
  it("lists what each plugin asks for, what it is for, and that nothing is set yet", async () => {
    const rig = await startRig();
    const view = await rig.view();

    const ha = plugin(view, "home-assistant-mqtt");
    expect(ha.approval).toBe("not-approved");
    const haRow = ha.connections.find((c) => c.key === "home-assistant");
    expect(haRow).toMatchObject({
      label: "Home Assistant",
      address: "",
      where: null,
      takesSecret: true,
      secretLabel: "Long-lived access token",
      secretSet: false,
    });
    expect(haRow?.purpose).toMatch(/Home Assistant on your local network/);

    // A plugin that can have several addresses offers to add one; one with no network
    // permission has nothing to connect.
    expect(plugin(view, "homelab-ops").addable.map((a) => a.key)).toEqual(["health", "other"]);
    const vault = plugin(view, "local-vault-rag");
    expect(vault.connections).toEqual([]);
    expect(vault.addable).toEqual([]);
  });

  it("saves an address and a token; the token is in no reply, list or file, and is there again after a restart", async () => {
    const rig = await startRig();
    const saved = await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8123",
      secret: FAKE_TOKEN,
    });
    expect(saved).toMatchObject({ ok: true });
    expect(saved.message).toMatch(/Saved Home Assistant: homeassistant\.local:8123/);
    expect(saved.message).toMatch(/on your local network/);

    const view = await rig.view();
    const row = plugin(view, "home-assistant-mqtt").connections[0];
    expect(row).toMatchObject({
      address: "http://homeassistant.local:8123",
      destination: "homeassistant.local:8123",
      locality: "local-network",
      where: "on your local network",
      secretSet: true,
    });

    // Nothing a client can ask for carries the token.
    const everything = JSON.stringify([
      saved,
      view,
      await rig.rpc("plugins.list"),
      await rig.rpc("plugins.pending"),
      await rig.rpc("plugins.approve", { pluginId: "home-assistant-mqtt" }),
    ]);
    expect(everything).not.toContain(FAKE_TOKEN);

    // It is sealed with the rest of her settings: no file in her data folder holds it in a
    // readable form, there is no readable settings file, and the support bundle scrubs it.
    expect(topLevelFilesHolding(rig.dataDir, FAKE_TOKEN)).toEqual([]);
    expect(existsSync(configFile(rig.dataDir))).toBe(false);
    expect(existsSync(join(rig.dataDir, CONFIG_SEALED_FILE))).toBe(true);
    expect(collectConfigRedactionLists(rig.daemon.getConfigStore().value).credentials).toContain(
      FAKE_TOKEN,
    );

    // Saving looked nothing up and connected nowhere.
    expect(rig.resolved).toEqual([]);

    await rig.restart();
    const connection =
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"];
    expect(connection?.settings).toEqual({
      haUrl: "http://homeassistant.local:8123",
      haToken: FAKE_TOKEN,
    });
    expect(connection?.destinations).toEqual(["homeassistant.local:8123"]);

    // Saving the same address again without typing a token keeps the token.
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8123",
    });
    expect(
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"],
    ).toEqual({
      destinations: ["homeassistant.local:8123"],
      settings: { haUrl: "http://homeassistant.local:8123", haToken: FAKE_TOKEN },
      secretOrigins: { haToken: "http://homeassistant.local:8123" },
    });
    // Another address does not take it: it was for the one it was saved with (see
    // pluginConnectionSecretBinding.test.ts), and the user is told to enter it again.
    const moved = await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8124",
    });
    expect(moved.message).toMatch(/enter the token again/);
    expect(
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"],
    ).toEqual({
      destinations: ["homeassistant.local:8124"],
      settings: { haUrl: "http://homeassistant.local:8124" },
    });
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8124",
      secret: FAKE_TOKEN,
    });
    expect(plugin(await rig.view(), "home-assistant-mqtt").connections[0]).toMatchObject({
      secretSet: true,
      secretStale: false,
    });
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8124",
      clearSecret: true,
    });
    expect(plugin(await rig.view(), "home-assistant-mqtt").connections[0]?.secretSet).toBe(false);
  });

  it("refuses an address the broker would refuse and says how to fix it, and saves nothing", async () => {
    const rig = await startRig();
    const refused: [Record<string, unknown>, RegExp][] = [
      [
        { pluginId: "home-assistant-mqtt", key: "home-assistant", address: "" },
        /Enter the address of Home Assistant/,
      ],
      [
        // Link-local: where cloud metadata services live. Only checked as text, never tried.
        {
          pluginId: "home-assistant-mqtt",
          key: "home-assistant",
          address: "http://169.254.169.254/latest",
        },
        /link-local.*may never reach/,
      ],
      [
        { pluginId: "home-assistant-mqtt", key: "home-assistant", address: "http://0.0.0.0:8123" },
        /may never reach/,
      ],
      [
        // Plain http to a name on the internet would send the token unencrypted.
        {
          pluginId: "home-assistant-mqtt",
          key: "home-assistant",
          address: "http://ha.example.com:8123",
        },
        /must be encrypted\. Use https:\/\//,
      ],
      [
        { pluginId: "home-assistant-mqtt", key: "home-assistant", address: "ftp://10.0.0.5:21" },
        /must start with http:\/\/ or https:\/\//,
      ],
      [
        {
          pluginId: "home-assistant-mqtt",
          key: "home-assistant",
          address: "http://someone:hunter2@10.0.0.5:8123",
        },
        /user name or password in it/,
      ],
      [
        { pluginId: "obs-cohost", key: "obs", address: "http://127.0.0.1:4455" },
        /must start with ws:\/\/ or wss:\/\//,
      ],
      [{ pluginId: "homelab-ops", key: "other", address: "not an address" }, /could not be read/],
      [{ pluginId: "homelab-ops", key: "other", address: "10.0.0.5:99999" }, /could not be read/],
      [
        { pluginId: "homelab-ops", key: "nope", address: "10.0.0.5:80" },
        /no connection called "nope"\. Pick one of: health, other/,
      ],
      [
        { pluginId: "homelab-ops", key: "health", address: "http://10.0.0.5:80", secret: "x" },
        /takes no token or password/,
      ],
      [
        // A plugin with no network permission can be given no address.
        { pluginId: "local-vault-rag", key: "other", address: "10.0.0.5:80" },
        /no connection called "other"/,
      ],
      [{ pluginId: "../etc", key: "other", address: "10.0.0.5:80" }, /is not a plugin id/],
      [{ pluginId: "not-installed", key: "other", address: "10.0.0.5:80" }, /cannot be set up/],
    ];
    for (const [params, why] of refused) {
      const result = await set(rig, params);
      expect(result.ok, JSON.stringify(params)).toBe(false);
      expect(result.message, JSON.stringify(params)).toMatch(why);
    }
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
    expect(rig.resolved).toEqual([]);

    // At most eight addresses for one plugin: the ninth is refused with what to do.
    for (let i = 1; i <= 8; i += 1) {
      const ok = await set(rig, {
        pluginId: "homelab-ops",
        key: "other",
        address: `10.0.0.${i}:80`,
      });
      expect(ok.ok, ok.message).toBe(true);
    }
    const ninth = await set(rig, { pluginId: "homelab-ops", key: "other", address: "10.0.0.9:80" });
    expect(ninth.ok).toBe(false);
    expect(ninth.message).toMatch(/at most 8 addresses\. Remove one/);
    expect(
      rig.daemon.getConfigStore().value.wave2.pluginConnections["homelab-ops"]?.destinations,
    ).toHaveLength(8);
  });

  it("saving a connection approves nothing, and a new address turns an approved plugin off until it is approved again", async () => {
    const rig = await startRig();
    const first = await set(rig, {
      pluginId: "homelab-ops",
      key: "health",
      address: "http://127.0.0.2:9100/health",
    });
    expect(first.ok).toBe(true);
    expect(first.message).toMatch(/not approved yet\. Approve it to let it run/);
    expect(plugin(await rig.view(), "homelab-ops").approval).toBe("not-approved");
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual([]);
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("homelab-ops")).toBe(false);

    // The approval screen shows the saved address and where it is.
    const asked = await rig.rpc<{ ok: boolean; message: string }>("plugins.approve", {
      pluginId: "homelab-ops",
    });
    expect(asked.ok).toBe(false);
    expect(asked.message).toMatch(/127\.0\.0\.2:9100, on this computer/);
    expect((await approve(rig, "homelab-ops")).ok).toBe(true);
    expect(plugin(await rig.view(), "homelab-ops").approval).toBe("approved");
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("homelab-ops")).toBe(true);

    // A second address: saved, and the plugin is off until the user approves it as it is now.
    const second = await set(rig, {
      pluginId: "homelab-ops",
      key: "health",
      address: "http://127.0.0.3:9100/health",
    });
    expect(second.ok).toBe(true);
    expect(second.message).toMatch(/turned off until you approve it again/);
    const changed = plugin(await rig.view(), "homelab-ops");
    expect(changed.approval).toBe("changed");
    expect(changed.approvalChanges.join(" ")).toMatch(/127\.0\.0\.3:9100/);
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("homelab-ops")).toBe(false);
    const run = await rig.rpc<{ ok: boolean; blocked: boolean }>("plugins.execute", {
      pluginId: "homelab-ops",
      toolName: "plugin:homelab.smart_parse",
      input: {},
      approved: true,
    });
    expect(run).toMatchObject({ ok: false, blocked: true });
    await rig.restart();
    expect(plugin(await rig.view(), "homelab-ops").approval).toBe("changed");

    expect((await approve(rig, "homelab-ops")).ok).toBe(true);
    expect(plugin(await rig.view(), "homelab-ops").approval).toBe("approved");

    // Taking an address away gives the plugin less than was approved: no new approval.
    const removed = await rig.rpc<PluginConnectionActionResult>("plugins.connections.remove", {
      pluginId: "homelab-ops",
      key: "health",
      address: "http://127.0.0.3:9100/health",
    });
    expect(removed).toMatchObject({ ok: true });
    const after = plugin(await rig.view(), "homelab-ops");
    expect(after.approval).toBe("approved");
    expect(after.connections.map((c) => c.address)).toEqual(["http://127.0.0.2:9100/health"]);
  });

  it("removes a connection with its token, and says so when there is nothing to remove", async () => {
    const rig = await startRig();
    await set(rig, {
      pluginId: "obs-cohost",
      key: "obs",
      address: "ws://127.0.0.1:4466",
      secret: FAKE_TOKEN,
    });
    await set(rig, { pluginId: "obs-cohost", key: "other", address: "127.0.0.1:4477" });
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections["obs-cohost"]).toEqual({
      destinations: ["127.0.0.1:4466", "127.0.0.1:4477"],
      settings: { obsUrl: "ws://127.0.0.1:4466", obsPassword: FAKE_TOKEN },
      secretOrigins: { obsPassword: "ws://127.0.0.1:4466" },
    });

    const remove = (params: Record<string, unknown>): Promise<PluginConnectionActionResult> =>
      rig.rpc<PluginConnectionActionResult>("plugins.connections.remove", params);
    expect(await remove({ pluginId: "obs-cohost", key: "other" })).toMatchObject({
      ok: false,
      message: expect.stringMatching(/Say which other address to remove/) as string,
    });
    expect(
      await remove({ pluginId: "obs-cohost", key: "other", address: "127.0.0.1:1" }),
    ).toMatchObject({
      ok: false,
      message: expect.stringMatching(/is not one of this plugin's addresses/) as string,
    });

    expect(await remove({ pluginId: "obs-cohost", key: "obs" })).toMatchObject({ ok: true });
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections["obs-cohost"]).toEqual({
      destinations: ["127.0.0.1:4477"],
      settings: {},
    });
    expect(
      await remove({ pluginId: "obs-cohost", key: "other", address: "127.0.0.1:4477" }),
    ).toMatchObject({ ok: true });
    // Nothing left: the plugin's entry is gone, not kept empty.
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
    await rig.restart();
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
  });

  it("test opens one connection on this computer and sends nothing; it does not try what a plugin could not reach", async () => {
    const listener = await startSilentListener("127.0.0.2");
    const nothingThere = await closedPort("127.0.0.2");
    const rig = await startRig({
      resolve: {
        "nas.local": ["127.0.0.2"],
        "metadata.local": ["169.254.169.254"],
        "moved.local": ["93.184.216.34"],
      },
    });
    const test = (params: Record<string, unknown>): Promise<PluginConnectionActionResult> =>
      rig.rpc<PluginConnectionActionResult>("plugins.connections.test", params);

    // A typed address, not saved yet.
    const typed = await test({
      pluginId: "homelab-ops",
      key: "health",
      address: `http://127.0.0.2:${listener.port}/health`,
    });
    expect(typed.ok, typed.message).toBe(true);
    expect(typed.message).toMatch(/Connected to 127\.0\.0\.2:\d+, on this computer/);
    expect(typed.message).toMatch(/Nothing was sent, and the token was not used/);
    expect(listener.connections()).toBe(1);
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});

    // The saved one, with a token saved beside it: the token is not sent.
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: `http://nas.local:${listener.port}`,
      secret: FAKE_TOKEN,
    });
    const saved = await test({ pluginId: "home-assistant-mqtt", key: "home-assistant" });
    expect(saved.ok, saved.message).toBe(true);
    expect(saved.message).toMatch(/Connected to nas\.local:\d+ at 127\.0\.0\.2/);
    expect(saved.message).not.toContain(FAKE_TOKEN);
    expect(listener.connections()).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listener.bytes()).toBe(0);

    const closed = await test({
      pluginId: "homelab-ops",
      key: "health",
      address: `http://127.0.0.2:${nothingThere}`,
    });
    expect(closed.ok).toBe(false);
    expect(closed.message).toMatch(
      /nothing is listening there\. Check that the service is running/,
    );

    // Refused before any connection: the same answers a plugin run would get.
    const linkLocal = await test({
      pluginId: "homelab-ops",
      key: "health",
      address: `http://metadata.local:${listener.port}`,
    });
    expect(linkLocal.ok).toBe(false);
    expect(linkLocal.message).toMatch(/A plugin would be refused this address/);
    const moved = await test({
      pluginId: "homelab-ops",
      key: "health",
      address: `http://moved.local:${listener.port}`,
    });
    expect(moved.ok).toBe(false);
    expect(moved.message).toMatch(/A plugin would be refused this address/);
    const unknown = await test({
      pluginId: "homelab-ops",
      key: "health",
      address: `http://nowhere.local:${listener.port}`,
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.message).toMatch(/could not be found\. Check the spelling/);
    expect(await test({ pluginId: "homelab-ops", key: "health" })).toMatchObject({
      ok: false,
      message: expect.stringMatching(/Enter the address of Health address first/) as string,
    });

    // Offline: an address away from this computer is not looked up or tried.
    await rig.daemon.setForcedOffline(true);
    const lookups = rig.resolved.length;
    const offline = await test({ pluginId: "home-assistant-mqtt", key: "home-assistant" });
    expect(offline.ok).toBe(false);
    expect(offline.message).toMatch(/Offline mode is on, so nas\.local:\d+ was not tried/);
    expect(rig.resolved).toHaveLength(lookups);
    expect((await rig.view()).offline).toBe(true);
    // One on this computer still works offline.
    const local = await test({
      pluginId: "homelab-ops",
      key: "health",
      address: `http://127.0.0.2:${listener.port}`,
    });
    expect(local.ok, local.message).toBe(true);

    expect(listener.connections()).toBe(3);
    expect(listener.bytes()).toBe(0);
  });

  it("a plugin whose folder is removed loses its connections, its token, its approval and its pin", async () => {
    const rig = await startRig();
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8123",
      secret: FAKE_TOKEN,
    });
    await set(rig, { pluginId: "homelab-ops", key: "other", address: "10.0.0.7:9100" });
    expect((await approve(rig, "home-assistant-mqtt")).ok).toBe(true);
    const pins = await rig.daemon.getMcpHub()?.loadedLockfile();
    expect(pins?.hasServer(pluginPinId("home-assistant-mqtt"))).toBe(true);
    await rig.daemon.stop();

    // The plugins folder itself missing (a wrong path, a broken install) forgets nothing.
    const aside = join(rig.dir, "plugins-aside");
    await cp(rig.pluginsDir, aside, { recursive: true });
    await rm(rig.pluginsDir, { recursive: true, force: true });
    rig.daemon = rig.newDaemon();
    await rig.daemon.start();
    expect(
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"]?.settings[
        "haToken"
      ],
    ).toBe(FAKE_TOKEN);
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual(["home-assistant-mqtt"]);
    await rig.daemon.stop();

    // The folder back, without that one plugin: only that plugin is forgotten.
    await mkdir(rig.pluginsDir, { recursive: true });
    for (const id of BUNDLED) {
      if (id === "home-assistant-mqtt") continue;
      await cp(join(aside, id), join(rig.pluginsDir, id), { recursive: true });
    }
    rig.daemon = rig.newDaemon();
    await rig.daemon.start();
    const wave2 = rig.daemon.getConfigStore().value.wave2;
    expect(Object.keys(wave2.pluginConnections)).toEqual(["homelab-ops"]);
    expect(wave2.enabledPlugins).toEqual([]);
    expect(
      (await rig.daemon.getMcpHub()?.loadedLockfile())?.hasServer(
        pluginPinId("home-assistant-mqtt"),
      ),
    ).toBe(false);
    expect(JSON.stringify(await sealedConfigJsonOnDisk(rig.dataDir))).not.toContain(
      "home-assistant-mqtt",
    );

    // Installed again later, it starts with nothing: no address, no token, no approval.
    await rig.daemon.stop();
    await cp(join(aside, "home-assistant-mqtt"), join(rig.pluginsDir, "home-assistant-mqtt"), {
      recursive: true,
    });
    rig.daemon = rig.newDaemon();
    await rig.daemon.start();
    const back = plugin(await rig.view(), "home-assistant-mqtt");
    expect(back.approval).toBe("not-approved");
    expect(back.connections[0]).toMatchObject({ address: "", secretSet: false });
    expect(
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"],
    ).toBeUndefined();
  });

  it("a token an older version left in the settings file in the clear is sealed at the next start and gone from the file", async () => {
    const rig = await startRig({ start: false });
    await mkdir(rig.dataDir, { recursive: true });
    await writeFile(
      configFile(rig.dataDir),
      JSON.stringify({
        wave2: {
          pluginConnections: {
            "home-assistant-mqtt": {
              destinations: ["homeassistant.local:8123"],
              settings: { haUrl: "http://homeassistant.local:8123", haToken: FAKE_TOKEN },
            },
          },
        },
      }),
    );
    await rig.daemon.start();
    // The readable file is taken in and removed; the token and the address (a text setting
    // too) are sealed with the rest of her settings.
    expect(existsSync(configFile(rig.dataDir))).toBe(false);
    expect(topLevelFilesHolding(rig.dataDir, FAKE_TOKEN)).toEqual([]);
    expect(topLevelFilesHolding(rig.dataDir, "http://homeassistant.local:8123")).toEqual([]);
    expect(existsSync(join(rig.dataDir, CONFIG_SEALED_FILE))).toBe(true);
    // Kept, sealed; but an older version did not say which address it was for, so it is not
    // used until it is entered again (pluginConnectionSecretBinding.test.ts).
    expect(plugin(await rig.view(), "home-assistant-mqtt").connections[0]).toMatchObject({
      address: "http://homeassistant.local:8123",
      secretSet: true,
      secretStale: true,
      problem: expect.stringMatching(/Enter it again/),
    });

    await rig.restart();
    expect(
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"]?.settings,
    ).toEqual({ haUrl: "http://homeassistant.local:8123", haToken: FAKE_TOKEN });
    expect(topLevelFilesHolding(rig.dataDir, FAKE_TOKEN)).toEqual([]);
    expect(existsSync(configFile(rig.dataDir))).toBe(false);
  });

  it("while her data is locked, a connection cannot be saved or removed and nothing is written", async () => {
    const rig = await startRig({ start: false });
    rig.daemon = rig.newDaemon("the-right-passphrase");
    await rig.daemon.start();
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8123",
      secret: FAKE_TOKEN,
    });
    await rig.daemon.stop();
    const sealedBefore = await readFile(join(rig.dataDir, CONFIG_SEALED_FILE));

    const locked = rig.newDaemon("a-wrong-passphrase");
    rig.daemon = locked;
    await expect(locked.start()).rejects.toThrow(KeyUnavailableError);

    const typed = await locked.savePluginConnection({
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8123",
      secret: OTHER_FAKE_TOKEN,
    });
    expect(typed.ok).toBe(false);
    expect(typed.message).toMatch(/^Not saved\. Her data is locked/);
    const removed = await locked.removePluginConnection({
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
    });
    expect(removed.ok).toBe(false);
    expect(removed.message).toMatch(/Unlock her data, then try again/);
    // An address with no token is refused the same way: locked, nothing saved can be read.
    const other = await locked.savePluginConnection({
      pluginId: "homelab-ops",
      key: "other",
      address: "10.0.0.5:80",
    });
    expect(other.ok).toBe(false);
    // Nothing can be approved while locked either.
    expect((await locked.approvePlugin("home-assistant-mqtt")).ok).toBe(false);

    expect((await readFile(join(rig.dataDir, CONFIG_SEALED_FILE))).equals(sealedBefore)).toBe(true);
    expect(existsSync(configFile(rig.dataDir))).toBe(false);
    await locked.stop();

    // Unlocked again, what was saved before is all there.
    rig.daemon = rig.newDaemon("the-right-passphrase");
    await rig.daemon.start();
    expect(
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"]?.settings,
    ).toEqual({ haUrl: "http://homeassistant.local:8123", haToken: FAKE_TOKEN });
  });

  it("an address may not carry a key in a ? or # part, and one written by hand is never shown with it", async () => {
    const rig = await startRig();
    const withKey = await set(rig, {
      pluginId: "homelab-ops",
      key: "health",
      address: `http://10.0.0.5:9100/health?key=${FAKE_TOKEN}`,
    });
    expect(withKey.ok).toBe(false);
    expect(withKey.message).toMatch(/has a \? or # part.*Remove that part/);
    expect(withKey.message).not.toContain(FAKE_TOKEN);
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});

    // Written into the settings by hand, or by an older version: shown without that part.
    const config = rig.daemon.getConfigStore();
    await config.update({
      wave2: {
        ...config.value.wave2,
        pluginConnections: {
          "homelab-ops": {
            destinations: ["10.0.0.5:9100"],
            settings: { homelabHealthUrls: [`http://10.0.0.5:9100/health?key=${FAKE_TOKEN}`] },
          },
        },
      },
    });
    const view = await rig.view();
    const row = plugin(view, "homelab-ops").connections[0];
    expect(row?.address).toBe("http://10.0.0.5:9100/health");
    expect(row?.problem).toMatch(/has a \? or # part/);
    const everything = JSON.stringify([
      view,
      await rig.rpc("plugins.list"),
      await rig.rpc("plugins.approve", { pluginId: "homelab-ops" }),
    ]);
    expect(everything).not.toContain(FAKE_TOKEN);

    // It is removed by the address as it is shown, and the answer does not carry the key.
    const wrong = await rig.rpc<PluginConnectionActionResult>("plugins.connections.remove", {
      pluginId: "homelab-ops",
      key: "health",
      address: `http://10.0.0.9:9100/health?key=${FAKE_TOKEN}`,
    });
    expect(wrong.ok).toBe(false);
    expect(wrong.message).not.toContain(FAKE_TOKEN);
    const removed = await rig.rpc<PluginConnectionActionResult>("plugins.connections.remove", {
      pluginId: "homelab-ops",
      key: "health",
      address: "http://10.0.0.5:9100/health",
    });
    expect(removed.ok, removed.message).toBe(true);
    expect(config.value.wave2.pluginConnections).toEqual({});
  });

  it("an extra address that one of the plugin's connections already has is refused", async () => {
    const rig = await startRig();
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://10.0.0.5:8123",
    });
    const twice = await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "other",
      address: "10.0.0.5:8123",
    });
    expect(twice.ok).toBe(false);
    expect(twice.message).toMatch(/10\.0\.0\.5:8123 is already the address of Home Assistant/);
    expect(plugin(await rig.view(), "home-assistant-mqtt").connections.map((c) => c.key)).toEqual([
      "home-assistant",
    ]);
  });

  it("changes or removes only the token when the address is to be kept, also when the saved address is no longer accepted", async () => {
    const rig = await startRig();
    const config = rig.daemon.getConfigStore();
    const saved = (): unknown => config.value.wave2.pluginConnections["home-assistant-mqtt"];
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://10.0.0.5:8123",
      secret: FAKE_TOKEN,
    });
    const swapped = await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "",
      keepAddress: true,
      secret: OTHER_FAKE_TOKEN,
    });
    expect(swapped.ok, swapped.message).toBe(true);
    expect(saved()).toEqual({
      destinations: ["10.0.0.5:8123"],
      settings: { haUrl: "http://10.0.0.5:8123", haToken: OTHER_FAKE_TOKEN },
      secretOrigins: { haToken: "http://10.0.0.5:8123" },
    });
    // Without that, an empty address is still a mistake, not a way to drop the address.
    const empty = await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "",
      secret: FAKE_TOKEN,
    });
    expect(empty.ok).toBe(false);

    // A saved address that is no longer accepted (written by hand) does not keep the token in.
    await config.update({
      wave2: {
        ...config.value.wave2,
        pluginConnections: {
          "home-assistant-mqtt": {
            destinations: [],
            settings: { haUrl: "ftp://10.0.0.5:21", haToken: FAKE_TOKEN },
          },
        },
      },
    });
    const cleared = await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "",
      keepAddress: true,
      clearSecret: true,
    });
    expect(cleared.ok, cleared.message).toBe(true);
    expect(config.value.wave2.pluginConnections["home-assistant-mqtt"]?.settings).toEqual({
      haUrl: "ftp://10.0.0.5:21",
    });

    // With no address saved there is none to keep.
    const none = await set(rig, {
      pluginId: "homelab-ops",
      key: "health",
      address: "",
      keepAddress: true,
    });
    expect(none.ok).toBe(false);
    expect(none.message).toMatch(/Enter the address of Health address/);
  });

  it("an empty plugins folder or a linked plugin folder forgets nothing, and a pin left by a plugin that is off is cleared", async () => {
    const rig = await startRig();
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8123",
      secret: FAKE_TOKEN,
    });
    expect((await approve(rig, "home-assistant-mqtt")).ok).toBe(true);
    await rig.daemon.stop();
    const aside = join(rig.dir, "plugins-aside");
    await cp(rig.pluginsDir, aside, { recursive: true });
    const kept = (): unknown =>
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"]?.settings[
        "haToken"
      ];

    // Empty: a half-copied install, not every plugin taken away.
    await rm(rig.pluginsDir, { recursive: true, force: true });
    await mkdir(rig.pluginsDir, { recursive: true });
    rig.daemon = rig.newDaemon();
    await rig.daemon.start();
    expect(kept()).toBe(FAKE_TOKEN);
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual(["home-assistant-mqtt"]);
    await rig.daemon.stop();

    // A link to the plugin's folder is still the plugin being there.
    await symlink(
      join(aside, "home-assistant-mqtt"),
      join(rig.pluginsDir, "home-assistant-mqtt"),
      "dir",
    );
    await cp(join(aside, "homelab-ops"), join(rig.pluginsDir, "homelab-ops"), { recursive: true });
    rig.daemon = rig.newDaemon();
    await rig.daemon.start();
    expect(kept()).toBe(FAKE_TOKEN);
    const pin = pluginPinId("home-assistant-mqtt");
    expect((await rig.daemon.getMcpHub()?.loadedLockfile())?.hasServer(pin)).toBe(true);

    // Turned off in the settings file by hand, its pin stays behind: cleared at the next
    // start, so writing the id back by hand later is not an approval.
    const config = rig.daemon.getConfigStore();
    await config.update({ wave2: { ...config.value.wave2, enabledPlugins: [] } });
    await rig.restart();
    expect((await rig.daemon.getMcpHub()?.loadedLockfile())?.hasServer(pin)).toBe(false);
    expect(kept()).toBe(FAKE_TOKEN);
  });

  it("a saved token and an approval are still there after the key is changed", async () => {
    const rig = await startRig({ start: false });
    rig.daemon = rig.newDaemon("the-first-passphrase");
    await rig.daemon.start();
    await set(rig, {
      pluginId: "home-assistant-mqtt",
      key: "home-assistant",
      address: "http://homeassistant.local:8123",
      secret: FAKE_TOKEN,
    });
    expect((await approve(rig, "home-assistant-mqtt")).ok).toBe(true);
    await rig.daemon.stop();

    // Everything sealed in the data folder is sealed again under the new passphrase: the
    // token is in config.enc and the approval's pin in mcp-tools.lock.enc.
    const store = new EncryptedStore({ dataDir: rig.dataDir, passphrase: "the-first-passphrase" });
    await store.rotateKey("the-second-passphrase");

    // The old passphrase no longer opens it.
    const old = rig.newDaemon("the-first-passphrase");
    rig.daemon = old;
    await expect(old.start()).rejects.toThrow();
    await old.stop();

    rig.daemon = rig.newDaemon("the-second-passphrase");
    await rig.daemon.start();
    expect(
      rig.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"]?.settings,
    ).toEqual({ haUrl: "http://homeassistant.local:8123", haToken: FAKE_TOKEN });
    expect(plugin(await rig.view(), "home-assistant-mqtt").approval).toBe("approved");
    expect(topLevelFilesHolding(rig.dataDir, FAKE_TOKEN)).toEqual([]);
  });
});

describe("astra plugin connections", () => {
  it("sets a connection with the token from standard input, lists it without the token, tests it and removes it", async () => {
    const listener = await startSilentListener("127.0.0.2");
    const rig = await startRig({ start: false });
    const address = `http://127.0.0.2:${listener.port}`;

    const cli = cliRig(rig, `${FAKE_TOKEN}\n`);
    expect(
      await cli.run(
        "plugin",
        "connections",
        "set",
        "home-assistant-mqtt",
        "home-assistant",
        "--address",
        address,
        "--secret-stdin",
      ),
    ).toBe(0);
    expect(cli.io.out).toMatch(/Saved Home Assistant: 127\.0\.0\.2:\d+, on this computer/);
    expect(cli.io.out).toMatch(/not approved yet/);
    expect(cli.io.out + cli.io.err).not.toContain(FAKE_TOKEN);

    expect(await cli.run("plugin", "connections", "list", "home-assistant-mqtt")).toBe(0);
    expect(cli.io.out).toContain("[not approved]");
    expect(cli.io.out).toContain(`home-assistant: ${address} (on this computer)`);
    expect(cli.io.out).toContain("Long-lived access token: set");
    expect(cli.io.out).not.toContain("obs-cohost");
    expect(cli.io.out).not.toContain(FAKE_TOKEN);

    expect(await cli.run("plugin", "connections", "--json")).toBe(0);
    expect(cli.io.out).not.toContain(FAKE_TOKEN);
    const all = JSON.parse(cli.io.out) as PluginConnectionsView;
    expect(plugin(all, "home-assistant-mqtt").connections[0]?.secretSet).toBe(true);

    // The approval the CLI asks for shows this address.
    expect(await cli.run("plugin", "approve", "home-assistant-mqtt")).toBe(1);
    expect(cli.io.err).toMatch(/127\.0\.0\.2:\d+, on this computer/);
    expect(cli.io.err).not.toContain(FAKE_TOKEN);

    expect(
      await cli.run("plugin", "connections", "test", "home-assistant-mqtt", "home-assistant"),
    ).toBe(0);
    expect(cli.io.out).toMatch(/Connected to 127\.0\.0\.2:\d+/);
    expect(listener.connections()).toBe(1);
    expect(listener.bytes()).toBe(0);

    // With no --address, only the token changes.
    const again = cliRig(rig, `${OTHER_FAKE_TOKEN}\n`);
    expect(
      await again.run(
        "plugin",
        "connections",
        "set",
        "home-assistant-mqtt",
        "home-assistant",
        "--secret-stdin",
      ),
    ).toBe(0);
    expect(again.io.out + again.io.err).not.toContain(OTHER_FAKE_TOKEN);
    expect(await cli.run("plugin", "connections", "list", "home-assistant-mqtt")).toBe(0);
    expect(cli.io.out).toContain(`home-assistant: ${address} (on this computer)`);
    expect(cli.io.out).toContain("Long-lived access token: set");

    expect(
      await cli.run("plugin", "connections", "remove", "home-assistant-mqtt", "home-assistant"),
    ).toBe(0);
    expect(cli.io.out).toMatch(/Removed Home Assistant/);
    expect(await cli.run("plugin", "connections", "list", "home-assistant-mqtt")).toBe(0);
    expect(cli.io.out).toContain("home-assistant: not set; Long-lived access token: not set");
  });

  it("takes no token as an argument, and says what went wrong with a non-zero exit", async () => {
    const rig = await startRig({ start: false });
    const cli = cliRig(rig, "");

    expect(
      await cli.run(
        "plugin",
        "connections",
        "set",
        "home-assistant-mqtt",
        "home-assistant",
        "--address",
        "http://10.0.0.5:8123",
        "--secret",
        FAKE_TOKEN,
      ),
    ).not.toBe(0);
    expect(cli.io.err).toMatch(/Use --secret-stdin .* or --secret-env <NAME>/);
    expect(cli.io.out + cli.io.err).not.toContain(FAKE_TOKEN);

    // Nothing piped in.
    expect(
      await cli.run(
        "plugin",
        "connections",
        "set",
        "home-assistant-mqtt",
        "home-assistant",
        "--address",
        "http://10.0.0.5:8123",
        "--secret-stdin",
      ),
    ).not.toBe(0);
    expect(cli.io.err).toMatch(/No token arrived on standard input/);

    expect(
      await cli.run(
        "plugin",
        "connections",
        "set",
        "home-assistant-mqtt",
        "home-assistant",
        "--address",
        "http://ha.example.com:8123",
      ),
    ).toBe(1);
    expect(cli.io.err).toMatch(/must be encrypted\. Use https:\/\//);

    expect(await cli.run("plugin", "connections", "set", "home-assistant-mqtt")).not.toBe(0);
    expect(cli.io.err).toMatch(/Usage: astra plugin connections set <pluginId> <connection>/);
    expect(await cli.run("plugin", "connections", "list", "no-such-plugin")).not.toBe(0);
    expect(cli.io.err).toMatch(/No plugin called "no-such-plugin"/);

    const daemon = rig.newDaemon();
    rig.daemon = daemon;
    await daemon.start();
    expect(daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
  });
});
