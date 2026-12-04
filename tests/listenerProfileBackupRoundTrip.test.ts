import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dialog } from "electron";
import { A2A_IDENTITY_FILE, A2A_PEERS_FILE } from "../src/core/a2aTrustStore.ts";
import { ConfigStore } from "../src/core/config.ts";
import { CONFIG_SECRETS_FILE } from "../src/core/configSecrets.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { LISTENER_CLIENTS_FILE } from "../src/core/listenerClientTokens.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, settingsWebContents } = vi.hoisted(() => ({
  invokeHandlers: new Map<string, IpcHandler>(),
  settingsWebContents: {
    id: 7,
    send: () => undefined,
    setWindowOpenHandler: () => undefined,
    on: () => undefined,
  },
}));

// Settings runs in Electron's main process: its window, dialogs and IPC are stand-ins here.
vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = settingsWebContents;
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
      on: () => undefined,
    },
    shell: { showItemInFolder: () => undefined },
  };
});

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

async function boot(dir: string, keyring: KeyringSecretBackend): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring,
    secretBackend: PROBE,
  });
  await daemon.start();
  return daemon;
}

interface MachineA {
  clientToken: string;
  nodeId: string;
  peerId: string;
}

/** Machine A: listeners on, a client token issued, a peer enrolled; then stopped. */
async function setUpMachineA(dirA: string, keyringA: KeyringSecretBackend): Promise<MachineA> {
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
  return { clientToken, nodeId, peerId };
}

/** Machine B, after the restore: everything machine A had works with B's own keyring. */
async function expectRestoredOnMachineB(
  dirB: string,
  keyringB: KeyringSecretBackend,
  { clientToken, nodeId, peerId }: MachineA,
): Promise<void> {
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
}

describe("Profile backup carries the sealed listener and A2A state", () => {
  const dirs: string[] = [];
  const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
  afterEach(async () => {
    if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
    else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function twoMachines(): Promise<{ root: string; dirA: string; dirB: string }> {
    const root = await mkdtemp(join(tmpdir(), "astra-listener-backup-"));
    dirs.push(root);
    const dirA = join(root, "machine-a");
    const dirB = join(root, "machine-b");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    return { root, dirA, dirB };
  }

  it("restores listener tokens, issued client tokens, the A2A identity and enrolled peers on another machine", async () => {
    const { root, dirA, dirB } = await twoMachines();
    const keyringA = memoryKeyring();
    const keyringB = memoryKeyring();
    const machineA = await setUpMachineA(dirA, keyringA);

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

    await expectRestoredOnMachineB(dirB, keyringB, machineA);
  }, 60_000);

  it("restores them on another machine's keyring through Settings Export and Restore", async () => {
    const { root, dirA, dirB } = await twoMachines();
    const keyringA = memoryKeyring();
    const keyringB = memoryKeyring();
    const machineA = await setUpMachineA(dirA, keyringA);
    const archive = join(root, "profile.anprof");

    /** The Settings window of the app running on `dir`, with its IPC handlers registered. */
    const settingsOn = async (dir: string, enc: EncryptedStore) => {
      invokeHandlers.clear();
      process.env["ASTRA_NAVI_DATA_DIR"] = dir;
      const config = new ConfigStore(join(root, `settings-of-${basename(dir)}.json`));
      await config.load();
      const controller = createSettingsController({
        appOrigin: "app://astra-navi",
        config,
        engine: () => null,
        memoryStore: () => null,
        archive: () => null,
        traces: new TraceKeeper(10),
        noticeWatch: () => null,
        initiative: () => null,
        reach: () => null,
        searchBudget: () => null,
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
        encryptedStore: () => enc,
        encryptionLockState: () => null,
        beforeProfileRestore: async () => undefined,
        relaunchAfterRestore: () => undefined,
        sendToWindow: () => undefined,
        rebuildTrayMenu: () => undefined,
      });
      controller.openSettings();
      controller.registerSettingsIpc();
      return (channel: string) => {
        const found = invokeHandlers.get(channel);
        if (!found) throw new Error(`no IPC handler for ${channel}`);
        return (payload: unknown): Promise<unknown> =>
          Promise.resolve(found({ sender: settingsWebContents }, payload));
      };
    };

    // Machine A: Settings -> Export Profile, saved where the user picks.
    const encA = new EncryptedStore({ dataDir: dirA, keyring: keyringA, secretBackend: PROBE });
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: archive });
    const settingsA = await settingsOn(dirA, encA);
    const exported = (await settingsA("settings:export-profile")({
      passphrase: "listener-backup-pass",
    })) as { ok: boolean; error?: string; summary?: { files: { name: string }[] } };
    expect(exported.error).toBeUndefined();
    expect(exported.ok).toBe(true);
    expect(exported.summary?.files.map((f) => f.name)).toEqual(
      expect.arrayContaining([
        CONFIG_SECRETS_FILE,
        LISTENER_CLIENTS_FILE,
        A2A_IDENTITY_FILE,
        A2A_PEERS_FILE,
      ]),
    );

    // Machine B, its own keyring: Settings -> Restore Profile, that file, confirmed.
    const encB = new EncryptedStore({ dataDir: dirB, keyring: keyringB, secretBackend: PROBE });
    encB.verifyKeyAccess();
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: [archive],
    });
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    const settingsB = await settingsOn(dirB, encB);
    const restored = (await settingsB("settings:import-profile")({
      passphrase: "listener-backup-pass",
    })) as { ok: boolean; error?: string };
    expect(restored.error).toBeUndefined();
    expect(restored.ok).toBe(true);

    await expectRestoredOnMachineB(dirB, keyringB, machineA);
  }, 60_000);
});
