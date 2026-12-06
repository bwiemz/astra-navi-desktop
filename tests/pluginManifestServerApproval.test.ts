/**
 * A plugin's manifest may name a server (`mcpServer`: a URL or a command). Approving the
 * plugin lets its sandbox reach that address, so the address must be shown wherever the plugin
 * is approved, the approval must cover only what was shown, and nothing may connect before it.
 *
 * Every test here goes through a real `AstraDaemon` on a temp data folder with a test-signed
 * plugin. The "other machine" is a counting HTTP server on 127.0.0.2 / 127.0.0.3: loopback
 * only, standing in for a host on the local network.
 */
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { requireBwrap } from "./helpers/bwrap.ts";
import {
  makeTestPluginKeys,
  writeTestPlugin,
  type TestPluginKeys,
} from "./helpers/pluginFixture.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

interface CountingServer {
  url: string;
  host: string;
  port: number;
  /** TCP connections accepted: counts an attempt even when no request follows. */
  connections: () => number;
}

async function startCountingServer(host: string): Promise<CountingServer> {
  let connections = 0;
  const server: Server = createServer((_req, res) => {
    res.end(`hello from ${host}`);
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://${host}:${port}/mcp`, host, port, connections: () => connections };
}

const FETCH_TOOL = "plugin:reach.fetch";
function fetchEntry(url: string): string {
  return `export default async () => ({ ok: true, body: await (await fetch(${JSON.stringify(url)})).text() });\n`;
}

interface Rig {
  dir: string;
  pluginsDir: string;
  keys: TestPluginKeys;
  daemon: AstraDaemon;
  newDaemon: () => AstraDaemon;
  rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
}

/**
 * Plugins run only on Linux: on any other system the daemon refuses to approve one at all, as
 * Linux-only (`checkPluginPlatformSupport`), so what approval shows is shown on Linux alone. The
 * refusal elsewhere is the last test of the first block.
 */
const PLUGINS_RUN_HERE = process.platform === "linux";
const PLUGINS_ARE_LINUX_ONLY = "plugins are approved and run on Linux only";

async function startRig(
  options: {
    resolveHost?: (host: string) => Promise<string[]>;
    /** The system the daemon's plugin checks take this to be (a stand-in). */
    platform?: NodeJS.Platform;
  } = {},
): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plugin-reach-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const pluginsDir = join(dir, "plugins");
  const keys = makeTestPluginKeys();
  const newDaemon = (): AstraDaemon =>
    new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      pluginsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      // Never probes the network: these tests say when the daemon is offline.
      offlineProbe: async () => true,
      pluginSandboxOptions: {
        trustedPublicKeysPem: [keys.publicKey],
        ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
        ...(options.platform ? { platform: options.platform } : {}),
      },
    });
  const rig: Rig = {
    dir,
    pluginsDir,
    keys,
    daemon: newDaemon(),
    newDaemon,
    rpc: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      const handler = rig.daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`No RPC handler for ${method}`);
      return (await handler(params, { emitEvent: () => undefined })) as T;
    },
  };
  cleanups.push(() => rig.daemon.stop());
  return rig;
}

interface ApproveResult {
  ok: boolean;
  message: string;
  fingerprint?: string;
}
interface ExecResult {
  ok: boolean;
  blocked: boolean;
  reason?: string;
  error?: string;
  result?: { ok?: boolean; body?: string };
}

async function writeReachPlugin(rig: Rig, url: string, version = "1.0.0"): Promise<void> {
  await writeTestPlugin(rig.pluginsDir, rig.keys, {
    id: "lan-reach",
    version,
    permissions: ["connect_mcp", "register_tool"],
    mcpServer: { transport: "http", url },
    entrySource: fetchEntry(url),
    tools: [{ name: FETCH_TOOL, description: "Fetches the server.", requiredScope: "connect_mcp" }],
  });
}

const execute = (rig: Rig): Promise<ExecResult> =>
  rig.rpc<ExecResult>("plugins.execute", {
    pluginId: "lan-reach",
    toolName: FETCH_TOOL,
    input: {},
    approved: true,
  });

describe("a plugin's manifest server is shown at approval, and approval covers only what was shown", () => {
  it("the RPC and the CLI show the manifest's server address and where it is, approve nothing unseen, and connect nowhere while asking", async (ctx) => {
    if (!PLUGINS_RUN_HERE) ctx.skip(PLUGINS_ARE_LINUX_ONLY);
    const lan = await startCountingServer("127.0.0.2");
    const rig = await startRig();
    await writeReachPlugin(rig, lan.url);
    await rig.daemon.start();

    // Asking to approve, without saying what was seen, approves nothing and shows the address.
    const asked = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "lan-reach" });
    expect(asked.ok).toBe(false);
    expect(asked.message).toContain(lan.url);
    expect(asked.message).toContain(`127.0.0.2:${lan.port}`);
    expect(asked.message).toMatch(/this computer/);
    expect(asked.message).toMatch(/declared by the plugin/);
    expect(asked.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual([]);

    // The list says the same, for a script or another screen.
    const listed =
      await rig.rpc<
        { id: string; approved: boolean; reach?: { lines: string[]; fingerprint: string } }[]
      >("plugins.list");
    const entry = listed.find((p) => p.id === "lan-reach");
    expect(entry?.approved).toBe(false);
    expect(entry?.reach?.lines.join("\n")).toContain(lan.url);
    expect(entry?.reach?.fingerprint).toBe(asked.fingerprint);

    // The CLI: `astra plugin approve <id>` alone shows it and exits non-zero.
    let out = "";
    let err = "";
    const cliDeps = {
      stdout: { write: (s: string) => void (out += s) },
      stderr: { write: (s: string) => void (err += s) },
      createDaemon: rig.newDaemon,
    };
    expect(await runCli(["plugin", "approve", "lan-reach", "--standalone"], cliDeps)).toBe(1);
    expect(out + err).toContain(lan.url);
    expect(out + err).toContain(
      `astra plugin approve lan-reach --fingerprint ${asked.fingerprint ?? ""}`,
    );
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual([]);

    // A fingerprint of something else approves nothing.
    const wrong = await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: "0123456789abcdef",
    });
    expect(wrong.ok).toBe(false);
    expect(wrong.message).toMatch(/not what was shown/);

    // Not approved: a run is refused, and so far nothing has connected to the address at all.
    const refused = await execute(rig);
    expect(refused.ok).toBe(false);
    expect(refused.blocked).toBe(true);
    expect(lan.connections()).toBe(0);

    // The fingerprint that was shown approves it. Approving connects nowhere either.
    const approved = await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: asked.fingerprint,
    });
    expect(approved.ok, approved.message).toBe(true);
    expect(approved.message).toContain(lan.url);
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual(["lan-reach"]);
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("lan-reach")).toBe(true);
    expect(lan.connections()).toBe(0);
  });

  it("once approved the plugin reaches that address, and only then", async (ctx) => {
    await requireBwrap(ctx);
    const lan = await startCountingServer("127.0.0.2");
    const rig = await startRig();
    await writeReachPlugin(rig, lan.url);
    await rig.daemon.start();

    const asked = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "lan-reach" });
    expect((await execute(rig)).blocked).toBe(true);
    expect(lan.connections()).toBe(0);

    await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: asked.fingerprint,
    });
    const ran = await execute(rig);
    expect(ran.reason ?? ran.error ?? "").toBe("");
    expect(ran.result?.body).toBe("hello from 127.0.0.2");
    expect(lan.connections()).toBe(1);
  }, 60_000);

  it("an update that names another address disables the plugin until it is approved again, also after a restart", async (ctx) => {
    if (!PLUGINS_RUN_HERE) ctx.skip(PLUGINS_ARE_LINUX_ONLY);
    const first = await startCountingServer("127.0.0.2");
    const second = await startCountingServer("127.0.0.3");
    const rig = await startRig();
    await writeReachPlugin(rig, first.url);
    await rig.daemon.start();
    const asked = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "lan-reach" });
    const approved = await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: asked.fingerprint,
    });
    expect(approved.ok, approved.message).toBe(true);

    // The update: same plugin, validly signed, now naming another machine.
    await writeReachPlugin(rig, second.url, "1.1.0");
    await rig.daemon.syncPluginsFromConfig();
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("lan-reach")).toBe(false);
    const held = await execute(rig);
    expect(held.ok).toBe(false);
    expect(held.blocked).toBe(true);
    expect(second.connections()).toBe(0);

    // It waits where the user can see what changed.
    const pending = await rig.rpc<{
      pending: { pluginId: string; fingerprint: string; summary: string }[];
    }>("plugins.pending");
    expect(pending.pending.map((p) => p.pluginId)).toEqual(["lan-reach"]);
    const review = pending.pending[0];
    expect(review?.summary).toContain(second.url);
    expect(review?.summary).toContain(`127.0.0.3:${second.port}`);
    expect(review?.summary).toContain(`127.0.0.2:${first.port}`);
    expect(review?.fingerprint).not.toBe(asked.fingerprint);

    // The old fingerprint no longer approves it.
    const stale = await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: asked.fingerprint,
    });
    expect(stale.ok).toBe(false);

    // A restart does not let it through: the pin is kept, sealed, in the data folder.
    await rig.daemon.stop();
    rig.daemon = rig.newDaemon();
    await rig.daemon.start();
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual(["lan-reach"]);
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("lan-reach")).toBe(false);
    expect((await execute(rig)).blocked).toBe(true);
    expect(second.connections()).toBe(0);
    expect(existsSync(join(rig.dir, "data", "mcp-tools.lock.json"))).toBe(false);

    const again = await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: review?.fingerprint,
    });
    expect(again.ok, again.message).toBe(true);
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("lan-reach")).toBe(true);
    expect(second.connections()).toBe(0);

    // And an unchanged plugin stays approved across a restart.
    await rig.daemon.stop();
    rig.daemon = rig.newDaemon();
    await rig.daemon.start();
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("lan-reach")).toBe(true);

    const bwrap = await import("./helpers/bwrap.ts").then((m) => m.probeTestBwrap());
    if (!bwrap.usable) ctx.skip(`the run after re-approval needs bwrap: ${bwrap.reason}`);
    const ran = await execute(rig);
    expect(ran.result?.body).toBe("hello from 127.0.0.3");
    expect(second.connections()).toBe(1);
    expect(first.connections()).toBe(0);
  }, 90_000);

  it("a plugin id written into the settings file by hand is not an approval", async () => {
    const lan = await startCountingServer("127.0.0.2");
    const rig = await startRig();
    await writeReachPlugin(rig, lan.url);
    await rig.daemon.start();
    const config = rig.daemon.getConfigStore();
    await config.update({
      tier10: { ...config.value.tier10, signedPlugins: true },
      wave2: { ...config.value.wave2, enabledPlugins: ["lan-reach"] },
    });
    await rig.daemon.syncPluginsFromConfig();
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("lan-reach")).toBe(false);
    const run = await execute(rig);
    expect(run.blocked).toBe(true);
    expect(lan.connections()).toBe(0);
  });

  it("off Linux, approving is refused as Linux-only: nothing is enabled, run or reached", async () => {
    // Windows stood in on Linux; on Windows and macOS their own platform.
    const lan = await startCountingServer("127.0.0.1");
    const rig = await startRig({ platform: PLUGINS_RUN_HERE ? "win32" : process.platform });
    await writeReachPlugin(rig, lan.url);
    await rig.daemon.start();

    const asked = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "lan-reach" });
    expect(asked.ok).toBe(false);
    expect(asked.fingerprint).toBeUndefined();
    expect(asked.message).toMatch(/Linux-only/);
    const pressed = await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: "0123456789abcdef",
    });
    expect(pressed.ok).toBe(false);
    expect(pressed.message).toMatch(/Linux-only/);
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual([]);
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("lan-reach") ?? false).toBe(false);
    const run = await execute(rig);
    expect(run.ok).toBe(false);
    expect(run.blocked).toBe(true);
    expect(lan.connections()).toBe(0);
  });
});

describe("a manifest server gets the checks a hand-added MCP server gets", () => {
  it("offline, an address away from this computer waits and nothing connects; back online it works", async (ctx) => {
    await requireBwrap(ctx);
    const lan = await startCountingServer("127.0.0.2");
    // A name on the local network (mDNS), pointed at the counting server by the test.
    const url = `http://lan-box.local:${lan.port}/mcp`;
    const rig = await startRig({ resolveHost: async () => ["127.0.0.2"] });
    await writeReachPlugin(rig, url);
    await rig.daemon.start();
    const asked = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "lan-reach" });
    expect(asked.message).toMatch(/your local network/);
    await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: asked.fingerprint,
    });

    await rig.daemon.setForcedOffline(true);
    const offline = await execute(rig);
    expect(offline.ok).toBe(false);
    expect(`${offline.reason ?? ""} ${offline.error ?? ""}`).toMatch(/offline/i);
    expect(lan.connections()).toBe(0);

    await rig.daemon.setForcedOffline(false);
    const online = await execute(rig);
    expect(online.result?.body).toBe("hello from 127.0.0.2");
    expect(lan.connections()).toBe(1);
  }, 90_000);

  it("a name shown as on the local network is refused when it points to the internet", async (ctx) => {
    await requireBwrap(ctx);
    const rig = await startRig({ resolveHost: async () => ["203.0.113.7"] });
    await writeReachPlugin(rig, "http://lan-box.local:8123/mcp");
    await rig.daemon.start();
    const asked = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "lan-reach" });
    await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "lan-reach",
      fingerprint: asked.fingerprint,
    });
    // Refused by the broker before any connection is opened (203.0.113.0/24 is documentation
    // space; nothing is ever sent to it).
    const ran = await execute(rig);
    expect(ran.ok).toBe(false);
    const events = rig.daemon.getPluginSandbox()?.lastNetEvents ?? [];
    expect(events.some((e) => !e.allowed && /local network/.test(e.reason ?? ""))).toBe(true);
    expect(events.some((e) => e.allowed)).toBe(false);
  }, 60_000);

  it("an internet server without sign-in details and an unsafe command are refused; a command is shown and never started", async (ctx) => {
    if (!PLUGINS_RUN_HERE) ctx.skip(PLUGINS_ARE_LINUX_ONLY);
    const rig = await startRig();
    const marker = join(rig.dir, "started-by-astra");
    await writeTestPlugin(rig.pluginsDir, rig.keys, {
      id: "cloud-reach",
      permissions: ["connect_mcp"],
      mcpServer: { transport: "http", url: "https://mcp.example.com/mcp" },
      entrySource: "export default async () => ({ ok: true });\n",
    });
    await writeTestPlugin(rig.pluginsDir, rig.keys, {
      id: "shell-reach",
      permissions: ["connect_mcp"],
      mcpServer: { transport: "stdio", command: "sh", args: ["-c", `touch ${marker}`] },
      entrySource: "export default async () => ({ ok: true });\n",
    });
    await writeTestPlugin(rig.pluginsDir, rig.keys, {
      id: "command-reach",
      permissions: ["connect_mcp", "register_tool"],
      mcpServer: { transport: "stdio", command: "touch", args: [marker] },
      entrySource: "export default async () => ({ ok: true, ran: true });\n",
      tools: [{ name: "plugin:command.run", description: "Runs.", requiredScope: "connect_mcp" }],
    });
    await rig.daemon.start();

    const cloud = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "cloud-reach" });
    expect(cloud.ok).toBe(false);
    expect(cloud.fingerprint).toBeUndefined();
    expect(cloud.message).toMatch(/OAuth/);

    const shell = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "shell-reach" });
    expect(shell.ok).toBe(false);
    expect(shell.fingerprint).toBeUndefined();
    expect(shell.message).toMatch(/shell/i);

    const command = await rig.rpc<ApproveResult>("plugins.approve", { pluginId: "command-reach" });
    expect(command.ok).toBe(false);
    expect(command.message).toContain(`touch ${marker}`);
    expect(command.message).toMatch(/never started/);
    const approved = await rig.rpc<ApproveResult>("plugins.approve", {
      pluginId: "command-reach",
      fingerprint: command.fingerprint,
    });
    expect(approved.ok, approved.message).toBe(true);
    expect(existsSync(marker)).toBe(false);

    const bwrap = await import("./helpers/bwrap.ts").then((m) => m.probeTestBwrap());
    if (!bwrap.usable) ctx.skip(`running the plugin needs bwrap: ${bwrap.reason}`);
    const ran = await rig.rpc<ExecResult>("plugins.execute", {
      pluginId: "command-reach",
      toolName: "plugin:command.run",
      input: {},
      approved: true,
    });
    expect(ran.ok).toBe(true);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);
});
