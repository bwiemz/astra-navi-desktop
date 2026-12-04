import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { A2A_IDENTITY_FILE, A2A_PEERS_FILE } from "../src/core/a2aTrustStore.ts";
import { CONFIG_SECRETS_FILE } from "../src/core/configSecrets.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { LISTENER_CLIENTS_FILE } from "../src/core/listenerClientTokens.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const API_TOKEN = generateListenerToken();
const A2A_TOKEN = "astra_tok_backup_a2a_listener_12345678";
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

describe("Profile backup carries the sealed listener and A2A state", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("restores listener tokens, issued client tokens, the A2A identity and enrolled peers on another machine", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-listener-backup-"));
    dirs.push(root);
    const dirA = join(root, "machine-a");
    const dirB = join(root, "machine-b");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const keyringA = memoryKeyring();
    const keyringB = memoryKeyring();

    const boot = async (dir: string, keyring: KeyringSecretBackend): Promise<AstraDaemon> => {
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

    // Machine A: listeners on, a client token issued, a peer enrolled.
    const a = await boot(dirA, keyringA);
    let clientToken: string;
    let nodeId: string;
    const peerId = "astra-backup-test-peer";
    try {
      const cfg = a.getConfigStore();
      await cfg.update({
        listeners: {
          ...cfg.value.listeners,
          localApi: {
            ...cfg.value.listeners.localApi,
            enabled: true,
            port: 0,
            bearerToken: API_TOKEN,
          },
          a2a: { ...cfg.value.listeners.a2a, enabled: true, port: 0, bearerToken: A2A_TOKEN },
        },
      });
      await a.syncListenersFromConfig();
      clientToken = (
        (await rpc(
          a,
          "ecosystem.listeners.clients.issue",
        )({
          listener: "localApi",
          label: "Editor plugin",
        })) as { token: string }
      ).token;
      nodeId = ((await rpc(a, "ecosystem.a2a.card")({})) as { nodeId: string }).nodeId;
      const signing = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const tls = generateSelfSignedCertPem({
        commonName: peerId,
        ipAddresses: ["127.0.0.1"],
        days: 2,
      });
      await rpc(
        a,
        "ecosystem.a2a.enroll",
      )({
        card: {
          nodeId: peerId,
          signingPublicKeyPem: signing.publicKey,
          tlsCertPem: tls.certPem,
          url: "https://127.0.0.1:9",
        },
      });
    } finally {
      await a.stop();
    }
    for (const file of [
      CONFIG_SECRETS_FILE,
      LISTENER_CLIENTS_FILE,
      A2A_IDENTITY_FILE,
      A2A_PEERS_FILE,
    ]) {
      expect(existsSync(join(dirA, file))).toBe(true);
    }

    const archive = join(root, "profile.anprof");
    const encA = new EncryptedStore({ dataDir: dirA, keyring: keyringA, secretBackend: PROBE });
    const summary = await exportProfileBackup(dirA, archive, {
      passphrase: "listener-backup-pass",
      encryptedStore: encA,
    });
    expect(summary.files.map((f) => f.name)).toEqual(
      expect.arrayContaining([
        CONFIG_SECRETS_FILE,
        LISTENER_CLIENTS_FILE,
        A2A_IDENTITY_FILE,
        A2A_PEERS_FILE,
      ]),
    );

    // Machine B: a different keyring; the archive is re-sealed for it on restore.
    const encB = new EncryptedStore({ dataDir: dirB, keyring: keyringB, secretBackend: PROBE });
    encB.verifyKeyAccess();
    await importProfileBackup(archive, dirB, {
      passphrase: "listener-backup-pass",
      targetEncryptedStore: encB,
    });

    const b = await boot(dirB, keyringB);
    try {
      expect(b.getConfigStore().value.listeners.localApi.bearerToken).toBe(API_TOKEN);
      const status = b.getListenersStatus();
      expect(status.localApi.running).toBe(true);
      expect(status.a2a.running).toBe(true);
      const apiUrl = status.localApi.baseUrl;
      if (!apiUrl) throw new Error("Local API did not start after restore");
      for (const token of [API_TOKEN, clientToken]) {
        const res = await fetch(`${apiUrl}/v1/memory`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        await res.arrayBuffer();
        expect(res.status).toBe(200);
      }
      const card = (await rpc(b, "ecosystem.a2a.card")({})) as { nodeId: string };
      expect(card.nodeId).toBe(nodeId);
      const peers = (await rpc(b, "ecosystem.a2a.peers")({})) as {
        peers: { peerId: string }[];
      };
      expect(peers.peers.map((p) => p.peerId)).toEqual([peerId]);
    } finally {
      await b.stop();
    }
  }, 60_000);
});
