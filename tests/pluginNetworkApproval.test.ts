/**
 * A plugin's network reach must be visible when the user approves it, and a plugin may not
 * point itself at Astra's own services on this computer.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { probeBwrapAvailable } from "../src/core/microSandbox.ts";
import {
  astraListenerPorts,
  describePluginNetDestinations,
  PluginSandbox,
} from "../src/core/pluginSandbox.ts";
import {
  signPluginManifest,
  type PluginManifest,
  type PluginPermissionScope,
} from "../src/core/pluginSdk.ts";

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  ipcMain: { handle: () => undefined },
}));

const bwrapReady = await probeBwrapAvailable();
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

function manifestWith(url: string | null, permissions: PluginPermissionScope[]): PluginManifest {
  return {
    id: "com.astra.netapproval",
    name: "net approval",
    version: "1.0.0",
    author: "Tester",
    description: "net approval",
    entry: "index.mjs",
    permissions,
    ...(url ? { mcpServer: { transport: "http" as const, url } } : {}),
    sha256: "0".repeat(64),
  } as PluginManifest;
}

describe("plugin network destinations at approval and at run time", () => {
  it("lists the declared and configured destinations, and refuses a declared Astra listener port", () => {
    const reserved = [47822, 47823];
    const listed = describePluginNetDestinations(
      manifestWith("http://127.0.0.1:4455", ["connect_mcp"]),
      {
        allowMcp: true,
        allowWeb: false,
        configured: ["http://192.168.50.10:8123"],
        reservedLoopbackPorts: reserved,
      },
    );
    expect(listed.ok && listed.views).toEqual([
      { destination: "127.0.0.1:4455", origin: "plugin" },
      { destination: "192.168.50.10:8123", origin: "user" },
    ]);

    for (const url of [
      "http://127.0.0.1:47822",
      "http://localhost:47822",
      "http://[::1]:47823",
      "http://127.9.9.9:47823",
      "http://[::ffff:127.0.0.1]:47822",
    ]) {
      const res = describePluginNetDestinations(manifestWith(url, ["connect_mcp"]), {
        allowMcp: true,
        allowWeb: false,
        reservedLoopbackPorts: reserved,
      });
      expect(res.ok, url).toBe(true);
      if (!res.ok) continue;
      expect(res.views[0]?.refused, url).toMatch(/one of Astra's own services/);
      expect(res.destinations, url).toEqual([]);
    }

    // The user configuring it themselves lifts the refusal.
    const userConfigured = describePluginNetDestinations(
      manifestWith("http://127.0.0.1:47822", ["connect_mcp"]),
      {
        allowMcp: true,
        allowWeb: false,
        configured: ["127.0.0.1:47822"],
        reservedLoopbackPorts: reserved,
      },
    );
    expect(userConfigured.ok && userConfigured.views).toEqual([
      { destination: "127.0.0.1:47822", origin: "user" },
    ]);
    // Not on loopback, or not one of Astra's ports: allowed.
    const lan = describePluginNetDestinations(
      manifestWith("http://192.168.1.20:47822", ["connect_mcp"]),
      { allowMcp: true, allowWeb: false, reservedLoopbackPorts: reserved },
    );
    expect(lan.ok && lan.views[0]?.refused).toBeUndefined();
  });

  it("derives Astra's listener ports from the config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-netapproval-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    expect(astraListenerPorts(cfg.value)).toEqual([47822, 47823, 47824, 10700, 47825, 47821]);
  });

  it("shows every plugin's effective destinations in the approval snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-netapproval-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    await cfg.update({
      wave2: {
        ...cfg.value.wave2,
        pluginConnections: {
          "home-assistant-mqtt": { destinations: ["http://192.168.50.10:8123"], settings: {} },
        },
      },
      listeners: {
        ...cfg.value.listeners,
        // Pretend Astra's local API listens where OBS is declared.
        localApi: { ...cfg.value.listeners.localApi, port: 4455 },
      },
    });
    const { buildWave2Snapshot } = await import("../src/main/wave2Ipc.ts");
    const snap = await buildWave2Snapshot({
      config: cfg,
      workspaceDir: dir,
      pluginsDir: join(process.cwd(), "plugins"),
      localNodeId: "test-node",
    });
    const byId = new Map(snap.plugins.map((p) => [p.id, p]));
    expect(byId.get("home-assistant-mqtt")?.networkDestinations).toEqual([
      {
        destination: "192.168.50.10:8123",
        origin: "user",
        where: "your local network",
        declaredAs: "http://192.168.50.10:8123",
      },
    ]);
    const obs = byId.get("obs-cohost")?.networkDestinations ?? [];
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({
      destination: "127.0.0.1:4455",
      origin: "plugin",
      where: "this computer",
      declaredAs: "http://127.0.0.1:4455",
    });
    expect(obs[0]?.refused).toMatch(/one of Astra's own services/);
    expect(byId.get("local-vault-rag")?.networkDestinations).toEqual([]);
  });
});

describe.skipIf(!bwrapReady)(
  "a plugin cannot reach Astra's own listener through its manifest",
  () => {
    it("refuses the run and the listener sees nothing; configured by the user, it works", async () => {
      let hits = 0;
      const server = createHttpServer((_req, res) => {
        hits += 1;
        res.end("ASTRA_LOCAL_API");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const port = (server.address() as { port: number }).port;

      const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const sb = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        timeoutMs: 15_000,
        reservedLoopbackPorts: () => [port],
      });
      cleanups.push(() => sb.dispose());
      const entryBytes = Buffer.from(
        `export default async () => await (await fetch("http://127.0.0.1:${port}/")).text();`,
      );
      const manifest = {
        ...manifestWith(`http://127.0.0.1:${port}`, ["connect_mcp"]),
        sha256: createHash("sha256").update(entryBytes).digest("hex"),
      };
      const signature = signPluginManifest(manifest, privateKey);

      const refused = await sb.execute({ manifest, signature, entryBytes });
      expect(refused.ok).toBe(false);
      expect(refused.blocked).toBe(true);
      expect(refused.reason).toMatch(/one of Astra's own services/);
      expect(hits).toBe(0);

      const configured = await sb.execute({
        manifest,
        signature,
        entryBytes,
        networkDestinations: [`127.0.0.1:${port}`],
      });
      expect(configured.reason ?? "").toBe("");
      expect(configured.result).toBe("ASTRA_LOCAL_API");
      expect(hits).toBe(1);
    }, 60_000);
  },
);
