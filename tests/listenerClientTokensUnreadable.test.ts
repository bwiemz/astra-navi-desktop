import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { LISTENER_CLIENTS_FILE } from "../src/core/listenerClientTokens.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const API_TOKEN = generateListenerToken();
const MCP_TOKEN = generateListenerToken();
const A2A_TOKEN = "astra_tok_unreadable_a2a_listener_123456";
const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

function rpc(daemon: AstraDaemon, method: string) {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`Missing RPC ${method}`);
  return async (params: Record<string, unknown>): Promise<unknown> =>
    handler(params, { emitEvent: () => undefined });
}

describe("An unreadable issued-client-token file", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails only the listeners that use it, reports why, and is never overwritten", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-unreadable-clients-"));
    dirs.push(dir);
    const keyring = memoryKeyring();
    const boot = async (): Promise<AstraDaemon> => {
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        keyring,
        secretBackend: PROBE,
      });
      await daemon.start();
      return daemon;
    };

    const first = await boot();
    try {
      const cfg = first.getConfigStore();
      await cfg.update({
        listeners: {
          ...cfg.value.listeners,
          localApi: {
            ...cfg.value.listeners.localApi,
            enabled: true,
            port: 0,
            bearerToken: API_TOKEN,
          },
          mcpServer: {
            ...cfg.value.listeners.mcpServer,
            enabled: true,
            transport: "http",
            port: 0,
            bearerToken: MCP_TOKEN,
          },
          a2a: { ...cfg.value.listeners.a2a, enabled: true, port: 0, bearerToken: A2A_TOKEN },
        },
      });
      await first.syncListenersFromConfig();
      await rpc(
        first,
        "ecosystem.listeners.clients.issue",
      )({ listener: "localApi", label: "Editor" });
    } finally {
      await first.stop();
    }

    // The file opens with her key but its contents are damaged (a bad disk, a half-copied
    // profile, a newer format). A file her key cannot open at all already stops boot in
    // the key check, so this is the case that reaches the listeners.
    const clientsPath = join(dir, LISTENER_CLIENTS_FILE);
    new EncryptedStore({ dataDir: dir, keyring, secretBackend: PROBE }).writeEncryptedSync(
      LISTENER_CLIENTS_FILE,
      '{"version":1,"clients":',
    );
    const damaged = await readFile(clientsPath);

    const daemon = await boot();
    try {
      const status = daemon.getListenersStatus();
      // The listeners that read issued client tokens stay down and say why...
      expect(status.localApi.running).toBe(false);
      expect(status.localApi.error).toMatch(/listener-clients\.enc.*could not be read/);
      expect(status.mcpServer.running).toBe(false);
      expect(status.mcpServer.error).toMatch(/listener-clients\.enc.*could not be read/);
      // ...and the one that does not still comes up.
      expect(status.a2a.running).toBe(true);
      expect(status.a2a.error).toBeNull();

      // Issuing or revoking refuses rather than saving a fresh list over the old one,
      // which would silently revoke every client issued before.
      await expect(
        rpc(daemon, "ecosystem.listeners.clients.issue")({ listener: "localApi", label: "New" }),
      ).rejects.toThrow(/could not be read/);
      await expect(
        rpc(daemon, "ecosystem.listeners.clients.revoke")({ listener: "localApi", id: "anything" }),
      ).rejects.toThrow(/could not be read/);
      expect(await readFile(clientsPath)).toEqual(damaged);
    } finally {
      await daemon.stop();
    }
  }, 60_000);
});
