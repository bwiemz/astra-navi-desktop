import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore, KEY_SLOTS_FILE, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import {
  createDaemonAuthUnlockController,
  hasSavedUserDataFromSignals,
  inspectDaemonUnlockStatus,
  shouldPromptRecoveryKey,
  unlockStoreWithPassphraseBuffer,
} from "../src/core/keyRecovery.ts";
import { createOsKeyringBackend, PASSPHRASE_ENV } from "../src/core/secrets.ts";
import {
  AttachedDaemonClient,
  attachOrStartDaemon,
} from "../src/daemon/attachedClient.ts";
import {
  BINARY_AUDIO_HEADER_BYTES,
  BinaryAudioFrameDecoder,
  BinaryAudioFrameFlags,
  BinaryAudioFrameKind,
  BinaryAudioPlane,
  BinaryAudioPlaneClient,
  BinaryAudioPlaneServer,
  DAEMON_IPC_PROTOCOL_VERSION,
  DaemonIpcClient,
  DaemonIpcServer,
  DaemonVersionMismatchError,
  encodeBinaryAudioFrame,
  ReverseRpcBackpressureError,
  ReverseRpcTimeoutError,
  type BinaryAudioFrame,
  type DaemonIpcEvent,
} from "../src/daemon/ipcServer.ts";
import {
  generateServiceUnit,
  isElectronExecutable,
  resolveServiceLaunch,
} from "../src/daemon/serviceUnits.ts";
import {
  createElectronSafeStorageKeyring,
  migrateElectronSafeStorageToDaemonKeyring,
  probeElectronSafeStorage,
  resolveUnifiedDesktopKeyring,
  type ElectronSafeStorageLike,
} from "../src/main/safeStorageKeyring.ts";
import { expectMode } from "./helpers/posixModes.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix = "astra-p0-dk-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockSafeStorage(
  options: { available?: boolean; backend?: string; locked?: boolean } = {},
): ElectronSafeStorageLike {
  const available = options.available ?? true;
  const backend = options.backend ?? "gnome_libsecret";
  const prefix = Buffer.from("SAFEv1:", "utf8");
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (plainText: string) => {
      if (options.locked) throw new Error("Electron safeStorage locked");
      return Buffer.concat([prefix, Buffer.from(Buffer.from(plainText, "utf8").toString("hex"), "utf8")]);
    },
    decryptString: (encrypted: Buffer) => {
      if (options.locked) throw new Error("Electron safeStorage locked");
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error("Electron safeStorage decryption failed");
      }
      return Buffer.from(encrypted.subarray(prefix.length).toString("utf8"), "hex").toString("utf8");
    },
  };
}

function makeInMemoryOsKeyring(options: { locked?: boolean; ephemeral?: boolean } = {}) {
  const entries = new Map<string, string>();
  const state = { locked: options.locked ?? false, ephemeral: options.ephemeral ?? false };
  const probeResult = createOsKeyringBackend({
    platform: "linux",
    env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
    commandExists: (cmd) => cmd === "secret-tool",
    execSyncImpl: (_file, args, opts) => {
      if (state.locked) {
        throw Object.assign(new Error("Collection is locked"), {
          status: 1,
          stderr: "Collection is locked",
          stdout: "",
        });
      }
      const op = args[0];
      const account = args[args.length - 1] ?? "";
      if (op === "lookup") {
        const val = entries.get(account);
        if (!val) {
          throw Object.assign(new Error("not found"), { status: 1, stderr: "", stdout: "" });
        }
        return val;
      }
      if (op === "store") {
        if (!state.ephemeral) {
          entries.set(account, String(opts.input ?? ""));
        }
        return "";
      }
      throw new Error(`Unexpected secret-tool op: ${op}`);
    },
  });
  return { probeResult, entries, state };
}

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("R-1: Unified Electron safeStorage -> Canonical Daemon OS Keyring Migration", () => {
  it("atomically migrates Electron .safe key into daemon OS keyring so headless EncryptedStore decrypts identical data, idempotently with zero plaintext", async () => {
    const root = await makeTempDir("astra-migrate-");
    const dataDir = join(root, "data");
    const keystoreDir = join(root, "userData", "keystore");

    const safeStorage = makeMockSafeStorage({ backend: "gnome_libsecret" });
    const legacyKeyring = createElectronSafeStorageKeyring(safeStorage, keystoreDir, {
      platform: "linux",
    });

    // 1. Simulate existing Electron install sealing data using legacy userData/keystore/*.safe.
    const electronStore = new EncryptedStore({
      dataDir,
      keyring: legacyKeyring,
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    expect(electronStore.verifyKeyAccess().mode).toBe("os-keyring");
    await electronStore.writeEncrypted("memory.enc", JSON.stringify({ secret: "shared-truth-42" }));

    // Confirm split-brain before migration: headless OS keyring cannot open dataDir yet.
    const osRing = makeInMemoryOsKeyring();
    expect(osRing.probeResult.available).toBe(true);
    const headlessBefore = new EncryptedStore({
      dataDir,
      keyring: osRing.probeResult.keyring,
      secretBackend: osRing.probeResult.probe,
    });
    expect(() => headlessBefore.verifyKeyAccess()).toThrow(KeyUnavailableError);

    // 2. Run one-time atomic migration into canonical daemon OS keyring.
    const first = migrateElectronSafeStorageToDaemonKeyring({
      dataDir,
      keystoreDir,
      safeStorage,
      osKeyringFactory: () => osRing.probeResult,
      platform: "linux",
    });
    expect(first).toMatchObject({
      status: "migrated",
      migrated: true,
      verified: true,
      legacyBlobRetired: false,
      targetBackend: "secret-tool",
    });
    expect(first.keyId).toMatch(/^astranavi:store:[0-9a-f]{32}:master-key$/);

    // 3. Headless daemon using canonical OS keyring now decrypts the exact same ciphertext!
    const headlessAfter = new EncryptedStore({
      dataDir,
      keyring: osRing.probeResult.keyring,
      secretBackend: osRing.probeResult.probe,
    });
    expect((await headlessAfter.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "shared-truth-42",
    );

    // 4. Zero plaintext key files anywhere in dataDir or keystoreDir.
    expect(existsSync(join(dataDir, ".memory.key"))).toBe(false);
    const dataFiles = (await readdir(dataDir)).sort();
    expect(dataFiles).toEqual([KEY_SLOTS_FILE, "memory.enc"]);

    // 5. Idempotent re-run reports already-migrated and can optionally retire legacy .safe blob.
    const second = migrateElectronSafeStorageToDaemonKeyring({
      dataDir,
      keystoreDir,
      safeStorage,
      osKeyringFactory: () => osRing.probeResult,
      platform: "linux",
      retireLegacyBlob: true,
    });
    expect(second).toMatchObject({
      status: "already-migrated",
      migrated: false,
      verified: true,
      legacyBlobRetired: true,
    });
    expect(await readdir(keystoreDir)).toEqual([]);

    // Headless store STILL opens seamlessly after legacy blob retirement.
    const headlessPostRetire = new EncryptedStore({
      dataDir,
      keyring: osRing.probeResult.keyring,
      secretBackend: osRing.probeResult.probe,
    });
    expect((await headlessPostRetire.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "shared-truth-42",
    );
  });

  it("fails closed when either Electron safeStorage or daemon OS keyring is locked, or when target read-back fails", async () => {
    const root = await makeTempDir("astra-migrate-locked-");
    const dataDir = join(root, "data");
    const keystoreDir = join(root, "userData", "keystore");

    const unlockedSafe = makeMockSafeStorage({ backend: "gnome_libsecret" });
    const store = new EncryptedStore({
      dataDir,
      keyring: createElectronSafeStorageKeyring(unlockedSafe, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(unlockedSafe, "linux"),
    });
    await store.writeEncrypted("memory.enc", "confidential-payload");
    const safeFiles = await readdir(keystoreDir);
    expect(safeFiles).toHaveLength(1);
    const safePath = join(keystoreDir, safeFiles[0] ?? "");
    const safeBytesBefore = await readFile(safePath);

    // Locked Electron safeStorage fails closed with KeyUnavailableError.
    const osRing = makeInMemoryOsKeyring();
    const lockedSafe = makeMockSafeStorage({ backend: "gnome_libsecret", locked: true });
    expect(() =>
      migrateElectronSafeStorageToDaemonKeyring({
        dataDir,
        keystoreDir,
        safeStorage: lockedSafe,
        osKeyringFactory: () => osRing.probeResult,
        platform: "linux",
      }),
    ).toThrow(KeyUnavailableError);
    expect(osRing.entries.size).toBe(0);

    // Locked target OS keyring fails closed.
    osRing.state.locked = true;
    expect(() =>
      migrateElectronSafeStorageToDaemonKeyring({
        dataDir,
        keystoreDir,
        safeStorage: unlockedSafe,
        osKeyringFactory: () => osRing.probeResult,
        platform: "linux",
      }),
    ).toThrow(KeyUnavailableError);
    osRing.state.locked = false;

    // Broken/ephemeral OS keyring that drops writes fails read-back check and preserves .safe blob!
    const ephemeralRing = makeInMemoryOsKeyring({ ephemeral: true });
    expect(() =>
      migrateElectronSafeStorageToDaemonKeyring({
        dataDir,
        keystoreDir,
        safeStorage: unlockedSafe,
        osKeyringFactory: () => ephemeralRing.probeResult,
        platform: "linux",
        retireLegacyBlob: true,
      }),
    ).toThrow(KeyUnavailableError);
    expect(await readFile(safePath)).toEqual(safeBytesBefore);

    // Split-brain recovery: if target OS keyring holds a stale/wrong key while legacy .safe
    // holds the real key that opens dataDir, migration repairs target atomically.
    const staleRing = makeInMemoryOsKeyring();
    const keyId = store.getKeyringId();
    staleRing.probeResult.keyring?.setSecret(keyId, Buffer.alloc(32, 0x99));
    const repaired = migrateElectronSafeStorageToDaemonKeyring({
      dataDir,
      keystoreDir,
      safeStorage: unlockedSafe,
      osKeyringFactory: () => staleRing.probeResult,
      platform: "linux",
    });
    expect(repaired).toMatchObject({ status: "migrated", migrated: true, verified: true });
    const headlessRepaired = new EncryptedStore({
      dataDir,
      keyring: staleRing.probeResult.keyring,
      secretBackend: staleRing.probeResult.probe,
    });
    expect((await headlessRepaired.readEncrypted("memory.enc")).toString("utf8")).toBe(
      "confidential-payload",
    );
  });

  it("resolveUnifiedDesktopKeyring prefers canonical OS keyring, falls back safely when CLI tool missing, and returns source:none on keyless Linux WMs", async () => {
    const root = await makeTempDir("astra-unified-ring-");
    const dataDir = join(root, "data");
    const keystoreDir = join(root, "keystore");
    const osRing = makeInMemoryOsKeyring();

    // 1. Canonical OS keyring available -> unified os-keyring.
    const unified = resolveUnifiedDesktopKeyring({
      dataDir,
      keystoreDir,
      safeStorage: makeMockSafeStorage({ backend: "gnome_libsecret" }),
      osKeyringFactory: () => osRing.probeResult,
      platform: "linux",
      env: {},
    });
    expect(unified.source).toBe("os-keyring");
    expect(unified.backendName).toBe("secret-tool");
    expect(unified.keyring).toBeDefined();

    // 2. OS keyring CLI unavailable, real Electron safeStorage available -> safe fallback with notice.
    const noOs = {
      available: false as const,
      backendName: "none" as const,
      probe: { platform: "linux" as const, safeStorageAvailable: false, hasSecretService: false },
    };
    const fallback = resolveUnifiedDesktopKeyring({
      dataDir,
      keystoreDir,
      safeStorage: makeMockSafeStorage({ backend: "gnome_libsecret" }),
      osKeyringFactory: () => noOs,
      platform: "linux",
      env: {},
    });
    expect(fallback.source).toBe("electron-safe-storage");
    expect(fallback.notice).toMatch(/Headless OS keyring tool unavailable/i);

    // 3. Keyless Linux WM (basic_text + no secret-tool) -> source: "none" (triggers T-5a GUI unlock).
    const keyless = resolveUnifiedDesktopKeyring({
      dataDir,
      keystoreDir,
      safeStorage: makeMockSafeStorage({ backend: "basic_text" }),
      osKeyringFactory: () => noOs,
      platform: "linux",
      env: {},
    });
    expect(keyless.source).toBe("none");
    expect(keyless.keyring).toBeUndefined();
    expect(keyless.secretBackend.safeStorageAvailable).toBe(false);
  });

  it("refuses symlinked key-slots.json during migration", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir("astra-migrate-sym-");
    const dataDir = join(root, "data");
    const keystoreDir = join(root, "keystore");
    await mkdir(dataDir, { recursive: true });
    await mkdir(keystoreDir, { recursive: true });
    const decoy = join(root, "decoy.json");
    await writeFile(decoy, JSON.stringify({ storeId: "deadbeef".repeat(4) }));
    await symlink(decoy, join(dataDir, KEY_SLOTS_FILE));

    const osRing = makeInMemoryOsKeyring();
    expect(() =>
      migrateElectronSafeStorageToDaemonKeyring({
        dataDir,
        keystoreDir,
        safeStorage: makeMockSafeStorage(),
        osKeyringFactory: () => osRing.probeResult,
        platform: "linux",
      }),
    ).toThrow(/Refused unsafe key slots entry/i);
  });
});

describe("R-1: Packaged Service Units with ELECTRON_RUN_AS_NODE=1 & Compiled Entry", () => {
  it("classifies plain node vs Electron executables accurately", () => {
    expect(isElectronExecutable("/usr/bin/node")).toBe(false);
    expect(isElectronExecutable("C:\\Program Files\\nodejs\\node.exe")).toBe(false);
    expect(isElectronExecutable("/opt/Astra Navi Desktop/astra-navi-desktop")).toBe(true);
    expect(
      isElectronExecutable("/Applications/Astra Navi Desktop.app/Contents/MacOS/Astra Navi Desktop"),
    ).toBe(true);
    expect(isElectronExecutable("C:\\Program Files\\Astra Navi Desktop\\Astra Navi Desktop.exe")).toBe(
      true,
    );
    expect(isElectronExecutable("/home/user/repo/node_modules/electron/dist/electron")).toBe(true);
    expect(isElectronExecutable("/opt/Astra-Navi-Desktop-1.0.0.AppImage")).toBe(true);
  });

  it("emits compiled out/daemon/entry.cjs + ELECTRON_RUN_AS_NODE=1 across Linux, macOS, and Windows packaged templates", () => {
    const linuxUnit = generateServiceUnit({
      platform: "linux",
      packaged: true,
      appRoot: "/opt/Astra Navi Desktop/resources/app.asar",
      nodePath: "/opt/Astra Navi Desktop/astra-navi-desktop",
      dataDir: "/home/alice/.local/share/astra-navi",
      fileExists: (p) => p.endsWith("out/daemon/entry.cjs"),
    });
    expect(linuxUnit.launch.mode).toBe("packaged");
    expect(linuxUnit.launch.useElectronRunAsNode).toBe(true);
    expect(linuxUnit.launch.entryPath).toBe(
      "/opt/Astra Navi Desktop/resources/app.asar/out/daemon/entry.cjs",
    );
    expect(linuxUnit.content).toContain('Environment="ELECTRON_RUN_AS_NODE=1"');
    expect(linuxUnit.content).toContain('Environment="ASTRA_NAVI_DATA_DIR=/home/alice/.local/share/astra-navi"');
    expect(linuxUnit.content).not.toContain(".ts");

    const macUnit = generateServiceUnit({
      platform: "darwin",
      packaged: true,
      appRoot: "/Applications/Astra Navi Desktop.app/Contents/Resources/app.asar",
      nodePath: "/Applications/Astra Navi Desktop.app/Contents/MacOS/Astra Navi Desktop",
      homeDir: "/Users/alice",
      fileExists: (p) => p.endsWith("out/cli/index.js"),
    });
    expect(macUnit.launch.entryPath).toContain("out/cli/index.js");
    expect(macUnit.content).toContain("<key>ELECTRON_RUN_AS_NODE</key>");
    expect(macUnit.content).toContain("<string>1</string>");
    expect(macUnit.content).not.toContain("index.ts");

    // Windows packaged XML uses PowerShell with Base64 UTF-8 path decoding (immune to & and curly quotes).
    const winExec = "C:\\Users\\O\u2019Connor & Co\\Astra Navi Desktop.exe";
    const winAppRoot = "C:\\Users\\O\u2019Connor & Co\\resources\\app.asar";
    const winDataDir = "C:\\Users\\O\u2019Connor & Co\\AppData\\Local\\astra-navi";
    const winUnit = generateServiceUnit({
      platform: "win32",
      packaged: true,
      appRoot: winAppRoot,
      nodePath: winExec,
      dataDir: winDataDir,
      env: { SystemRoot: "C:\\Windows" },
      fileExists: () => false,
    });
    expect(winUnit.launch.mode).toBe("packaged");
    expect(winUnit.launch.entryPath).toBe(`${winAppRoot}\\out\\daemon\\entry.cjs`);
    expect(winUnit.content).toContain(
      "<Command>C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe</Command>",
    );
    expect(winUnit.content).toContain("ELECTRON_RUN_AS_NODE");
    expect(winUnit.content).toContain("ASTRA_NAVI_DATA_DIR");
    expect(winUnit.content).toContain("-WindowStyle Hidden");
    expect(winUnit.content).toContain("daemon start --foreground");
    expect(winUnit.content).toContain(Buffer.from(winExec, "utf8").toString("base64"));
    expect(winUnit.content).toContain(Buffer.from(winUnit.launch.entryPath, "utf8").toString("base64"));
    expect(winUnit.content).not.toContain("index.ts");
  });

  it("refuses raw .ts source on packaged builds and refuses Electron binary without ELECTRON_RUN_AS_NODE=1, while preserving dev fallback", () => {
    expect(() =>
      generateServiceUnit({
        platform: "linux",
        packaged: true,
        nodePath: "/opt/Astra Navi Desktop/astra-navi-desktop",
        cliPath: "/opt/app/src/cli/index.ts",
      }),
    ).toThrow(/Refused raw TypeScript source entry/i);

    expect(() =>
      generateServiceUnit({
        platform: "linux",
        nodePath: "/home/dev/repo/node_modules/electron/dist/electron",
        cliPath: "/home/dev/repo/out/daemon/entry.cjs",
        useElectronRunAsNode: false,
      }),
    ).toThrow(/without ELECTRON_RUN_AS_NODE=1/i);

    // Dev fallback when not packaged and no compiled entry exists yet.
    const devLaunch = resolveServiceLaunch({
      platform: "linux",
      packaged: false,
      appRoot: "/home/dev/astra",
      nodePath: "/usr/bin/node",
      fileExists: () => false,
    });
    expect(devLaunch.mode).toBe("dev");
    expect(devLaunch.useElectronRunAsNode).toBe(false);
    expect(devLaunch.entryPath).toBe("/home/dev/astra/src/cli/index.ts");
  });
});

describe("R-1: Dual-Plane IPC — daemon.hello Handshake, Reverse-RPC & BinaryAudioPlane", () => {
  it("performs daemon.hello protocol/version/build-hash handshake and detects upgrade mismatches cleanly", async () => {
    const dir = await makeTempDir("astra-hello-");
    const socketPath = join(dir, "daemon.sock");
    const tokenFile = join(dir, "daemon.token");

    const oldServer = new DaemonIpcServer({
      socketPath,
      tokenFile,
      appVersion: "1.0.0-rc.1",
      buildHash: "build-old-111",
      handlers: {
        health: () => ({ ok: true, pid: process.pid, startedAt: null, uptimeMs: 10, safeMode: false, offline: null, subsystems: {} }),
      },
    });
    await oldServer.start();
    cleanups.push(() => oldServer.stop());

    // Matching client attaches and caches hello metadata.
    const matching = new AttachedDaemonClient({
      socketPath,
      tokenFile,
      appVersion: "1.0.0-rc.1",
      buildHash: "build-old-111",
    });
    const health = await matching.connectAndVerify();
    expect(health.ok).toBe(true);
    expect(matching.getLastHello()).toMatchObject({
      protocolVersion: DAEMON_IPC_PROTOCOL_VERSION,
      appVersion: "1.0.0-rc.1",
      buildHash: "build-old-111",
      compatible: true,
    });
    await matching.detach();

    // Upgraded client with new buildHash fails closed with DaemonVersionMismatchError when no handler is provided.
    const createEmbedded = vi.fn(() => {
      throw new Error("Must never spawn duplicate embedded daemon on unhandled version mismatch");
    });
    await expect(
      attachOrStartDaemon({
        socketPath,
        tokenFile,
        appVersion: "1.0.0-rc.2",
        buildHash: "build-new-222",
        createEmbeddedDaemon: createEmbedded,
      }),
    ).rejects.toBeInstanceOf(DaemonVersionMismatchError);
    expect(createEmbedded).not.toHaveBeenCalled();

    // With onVersionMismatch returning "reconnect", daemon restarts on new build and client attaches cleanly!
    let upgradedServer: DaemonIpcServer | null = null;
    const handle = await attachOrStartDaemon({
      socketPath,
      tokenFile,
      appVersion: "1.0.0-rc.2",
      buildHash: "build-new-222",
      versionMismatchRetries: 4,
      versionMismatchRetryDelayMs: 30,
      onVersionMismatch: async (err) => {
        expect(err.reason).toBe("app_version");
        expect(err.server.buildHash).toBe("build-old-111");
        await oldServer.stop();
        upgradedServer = new DaemonIpcServer({
          socketPath,
          tokenFile,
          appVersion: "1.0.0-rc.2",
          buildHash: "build-new-222",
          handlers: {
            health: () => ({ ok: true, pid: process.pid, startedAt: null, uptimeMs: 1, safeMode: false, offline: null, subsystems: {} }),
          },
        });
        await upgradedServer.start();
        cleanups.push(() => upgradedServer?.stop());
        return "reconnect" as const;
      },
      createEmbeddedDaemon: createEmbedded,
    });
    expect(handle.mode).toBe("attached");
    if (handle.mode !== "attached") throw new Error("Expected attached mode after upgrade reconnect");
    expect(handle.hello?.appVersion).toBe("1.0.0-rc.2");
    expect(handle.hello?.buildHash).toBe("build-new-222");
    await handle.dispose();
  });

  it("supports bidirectional reverse-RPC with requestId correlation, timeout/abort, and bounded backpressure", async () => {
    const dir = await makeTempDir("astra-revrpc-");
    const socketPath = join(dir, "rev.sock");
    const tokenFile = join(dir, "rev.token");

    const server = new DaemonIpcServer({
      socketPath,
      tokenFile,
      maxPendingReverseRpc: 2,
      handlers: {
        health: () => ({ ok: true, pid: process.pid, startedAt: null, uptimeMs: 5, safeMode: false, offline: null, subsystems: {} }),
        "mission.triggerApproval": async (params, ctx) => {
          if (!ctx.callClient) throw new Error("callClient missing");
          return ctx.callClient("ui.askPermission", { action: params["action"] }, { timeoutMs: 2000 });
        },
      },
    });
    await server.start();
    cleanups.push(() => server.stop());

    let abortedSignals = 0;
    const releaseHolders: (() => void)[] = [];
    const client = new AttachedDaemonClient({
      socketPath,
      tokenFile,
      reverseHandlers: {
        "ui.askPermission": (params) => ({
          approved: true,
          echoAction: params["action"],
        }),
        "ui.slowPrompt": (_params, ctx) =>
          new Promise((resolve, reject) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                abortedSignals += 1;
                reject(new Error("aborted"));
              },
              { once: true },
            );
            releaseHolders.push(() => resolve({ ok: true }));
          }),
      },
    });
    await client.connectAndVerify();
    cleanups.push(() => client.detach());

    expect(server.hasReverseRpcClient()).toBe(true);

    // 1. Daemon-initiated reverse-RPC through RPC context resolves cleanly.
    const approval = await client.call<{ approved: boolean; echoAction: string }>(
      "mission.triggerApproval",
      { action: "run_tests" },
    );
    expect(approval).toEqual({ approved: true, echoAction: "run_tests" });

    // 2. Timeout enforcement rejects with ReverseRpcTimeoutError and aborts client handler signal.
    await expect(
      server.callClient("ui.slowPrompt", {}, { timeoutMs: 80 }),
    ).rejects.toBeInstanceOf(ReverseRpcTimeoutError);
    await waitFor(() => abortedSignals >= 1);
    releaseHolders.length = 0;

    // 3. Bounded server in-flight backpressure (maxPendingReverseRpc = 2).
    const hold1 = server.callClient("ui.slowPrompt", {}, { timeoutMs: 2000 });
    const hold2 = server.callClient("ui.slowPrompt", {}, { timeoutMs: 2000 });
    await expect(server.callClient("ui.slowPrompt", {}, { timeoutMs: 2000 })).rejects.toBeInstanceOf(
      ReverseRpcBackpressureError,
    );
    await waitFor(() => releaseHolders.length === 2);
    for (const release of releaseHolders.splice(0)) release();
    await expect(Promise.all([hold1, hold2])).resolves.toEqual([{ ok: true }, { ok: true }]);

    // 4. Socket-pinned reverse-RPC isolation: another connected client CANNOT spoof a pending requestId.
    releaseHolders.length = 0;
    const holdPinned = server.callClient("ui.slowPrompt", {}, { timeoutMs: 2000 });
    await waitFor(() => releaseHolders.length === 1);
    // Send a forged reverse_rpc_response from a separate socket with the valid daemon token.
    await new Promise<void>((resolve) => {
      const sock = createConnection(server.socketPath, () => {
        sock.write(
          `${JSON.stringify({
            type: "reverse_rpc_response",
            requestId: "rev-5",
            token: server.getToken(),
            result: { spoofed: true },
          })}\n`,
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 40);
      });
    });
    // Legitimate handler still resolves the real response (spoof was ignored).
    for (const release of releaseHolders.splice(0)) release();
    await expect(holdPinned).resolves.toEqual({ ok: true });
  });

  it("encodes/decodes length-prefixed binary audio frames across split chunks and enforces auth, 0o600 permissions, and RAM zeroing on hands-off/close", async () => {
    // 1. Pure framing codec test across arbitrary byte splits.
    const samplePcm = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
    const f1 = encodeBinaryAudioFrame({
      kind: BinaryAudioFrameKind.MIC_PCM,
      streamId: 7,
      sequence: 1,
      sampleRate: 16_000,
      channels: 1,
      flags: BinaryAudioFrameFlags.NONE,
      payload: samplePcm,
    });
    const f2 = encodeBinaryAudioFrame({
      kind: BinaryAudioFrameKind.STREAM_END,
      streamId: 7,
      sequence: 2,
      sampleRate: 16_000,
      channels: 0,
      flags: BinaryAudioFrameFlags.FINAL,
      payload: Buffer.alloc(0),
    });
    expect(f1.length).toBe(BINARY_AUDIO_HEADER_BYTES + samplePcm.length);

    const combined = Buffer.concat([f1, f2]);
    const decoder = new BinaryAudioFrameDecoder();
    const decoded: BinaryAudioFrame[] = [];
    for (let i = 0; i < combined.length; i += 5) {
      decoded.push(...decoder.push(combined.subarray(i, i + 5)));
    }
    expect(decoded).toHaveLength(2);
    expect(decoded[0]?.kind).toBe(BinaryAudioFrameKind.MIC_PCM);
    expect(decoded[0]?.streamId).toBe(7);
    expect(decoded[0]?.sampleRate).toBe(16_000);
    expect(decoded[0]?.payload.equals(samplePcm)).toBe(true);
    expect(decoded[1]?.kind).toBe(BinaryAudioFrameKind.STREAM_END);
    expect(decoded[1]?.flags).toBe(BinaryAudioFrameFlags.FINAL);

    // Partial chunk buffered in decoder gets scrubbed by zeroAndReset().
    decoder.push(f1.subarray(0, 12));
    expect(decoder.getBufferedBytes()).toBe(12);
    decoder.zeroAndReset();
    expect(decoder.getBufferedBytes()).toBe(0);

    // 2. End-to-end authenticated BinaryAudioPlane attached via DaemonIpcServer + AttachedDaemonClient.
    const dir = await makeTempDir("astra-audio-plane-");
    const socketPath = join(dir, "control.sock");
    const tokenFile = join(dir, "control.token");

    const server = new DaemonIpcServer({
      socketPath,
      tokenFile,
      enableBinaryAudioPlane: true,
      handlers: {
        health: () => ({ ok: true, pid: process.pid, startedAt: null, uptimeMs: 1, safeMode: false, offline: null, subsystems: {} }),
        "handsOff.set": (params) => {
          const off = params["off"] === true;
          server.getBinaryAudioPlane()?.setHandsOff(off);
          return { ok: true, handsOff: off };
        },
      },
    });
    await server.start();
    cleanups.push(() => server.stop());

    const audioServer = server.getBinaryAudioPlane();
    expect(audioServer).toBeInstanceOf(BinaryAudioPlaneServer);
    if (!audioServer) throw new Error("Expected BinaryAudioPlaneServer");

    if (process.platform !== "win32") {
      await expectMode(audioServer.socketPath, 0o600);
      expect((await stat(audioServer.socketPath)).mode & 0o777).toBe(0o600);
    }

    // Wrong-token binary audio client is rejected with AUTH_ERR.
    const badClient = new BinaryAudioPlaneClient({
      socketPath: audioServer.socketPath,
      token: "0".repeat(64),
    });
    await expect(badClient.connect()).rejects.toThrow(/rejected authentication/i);
    await badClient.close();

    // Unauthenticated raw socket sending MIC_PCM directly is rejected.
    const rawRejected = await new Promise<boolean>((resolve) => {
      const sock = createConnection(audioServer.socketPath, () => {
        sock.write(f1);
      });
      const dec = new BinaryAudioFrameDecoder();
      let sawErr = false;
      sock.on("data", (chunk: Buffer) => {
        for (const frame of dec.push(chunk)) {
          if (frame.kind === BinaryAudioFrameKind.AUTH_ERR) sawErr = true;
        }
      });
      sock.on("close", () => resolve(sawErr));
      sock.on("error", () => resolve(sawErr));
    });
    expect(rawRejected).toBe(true);

    // Authenticated desktop client opens BinaryAudioPlane automatically from daemon.hello!
    const desktop = new AttachedDaemonClient({ socketPath, tokenFile });
    await desktop.connectAndVerify();
    cleanups.push(() => desktop.detach());
    expect(desktop.getLastHello()?.audioSocketPath).toBe(audioServer.socketPath);

    const audioClient = await desktop.openAudioPlane();
    expect(audioClient.isConnected()).toBe(true);

    const serverMicFrames: BinaryAudioFrame[] = [];
    audioServer.onFrame((frame) => {
      if (frame.kind === BinaryAudioFrameKind.MIC_PCM) serverMicFrames.push(frame);
    });
    const clientTtsFrames: BinaryAudioFrame[] = [];
    audioClient.onFrame((frame) => {
      if (frame.kind === BinaryAudioFrameKind.TTS_PCM) clientTtsFrames.push(frame);
    });

    // Bidirectional raw binary PCM transfer (zero base64 JSON on control plane!).
    const micPcm = Buffer.alloc(640, 0x5a);
    expect(
      audioClient.sendMicPcm(micPcm, { streamId: 101, sequence: 1, sampleRate: 16_000, channels: 1 }),
    ).toBe(true);
    await waitFor(() => serverMicFrames.length === 1);
    expect(serverMicFrames[0]?.payload.equals(micPcm)).toBe(true);

    const ttsPcm = Buffer.alloc(960, 0x3c);
    expect(
      audioServer.sendTtsFrame({
        streamId: 202,
        sequence: 1,
        sampleRate: 24_000,
        channels: 1,
        payload: ttsPcm,
      }),
    ).toBe(true);
    await waitFor(() => clientTtsFrames.length === 1);
    expect(clientTtsFrames[0]?.payload.equals(ttsPcm)).toBe(true);

    // RAM buffer zeroing on hands-off: tracked volatile PCM buffers are scrubbed to 0x00 and audio blocked!
    const volatileClientBuf = Buffer.alloc(128, 0xee);
    const volatileServerBuf = Buffer.alloc(128, 0xdd);
    audioClient.trackVolatileBuffer(volatileClientBuf);
    audioServer.trackVolatileBuffer(volatileServerBuf);

    await desktop.setHandsOff(true);
    expect(volatileClientBuf.every((b) => b === 0)).toBe(true);
    expect(volatileServerBuf.every((b) => b === 0)).toBe(true);
    expect(
      audioClient.sendMicPcm(micPcm, { streamId: 101, sequence: 2, sampleRate: 16_000 }),
    ).toBe(false);
    expect(
      audioServer.sendTtsFrame({
        streamId: 202,
        sequence: 2,
        sampleRate: 24_000,
        channels: 1,
        payload: ttsPcm,
      }),
    ).toBe(false);

    // RAM buffer zeroing on detach/close as well.
    await desktop.setHandsOff(false);
    const volatileOnClose = Buffer.alloc(64, 0xaa);
    audioClient.trackVolatileBuffer(volatileOnClose);
    await desktop.detach();
    expect(volatileOnClose.every((b) => b === 0)).toBe(true);
    expect(desktop.getAudioPlane()).toBeNull();
    expect(BinaryAudioPlane.HEADER_BYTES).toBe(BINARY_AUDIO_HEADER_BYTES);
  });
});

describe("T-5a: GUI Passphrase Unlock RPC & Deferred Recovery Key State", () => {
  it("defers Recovery Key prompt on empty Day-1 onboarding until first user memory/secret is saved", () => {
    expect(shouldPromptRecoveryKey(false)).toBe(false);
    expect(shouldPromptRecoveryKey(true)).toBe(true);
    expect(shouldPromptRecoveryKey(true, { recoveryKeyPending: false })).toBe(false);
    expect(shouldPromptRecoveryKey(false, { recoveryKeyPending: true })).toBe(false);
    expect(shouldPromptRecoveryKey(false, { locked: true })).toBe(true);

    expect(hasSavedUserDataFromSignals({})).toBe(false);
    expect(hasSavedUserDataFromSignals({ memoryCount: 0, conversationTurns: 0, hasSecrets: false })).toBe(
      false,
    );
    expect(hasSavedUserDataFromSignals({ memoryCount: 1 })).toBe(true);
    expect(hasSavedUserDataFromSignals({ hasSecrets: true })).toBe(true);
    expect(hasSavedUserDataFromSignals({ conversationTurns: 1 })).toBe(true);
  });

  it("unlocks keyless Linux WM daemon interactively over authenticated IPC without touching ASTRA_NAVI_PASSPHRASE env and zeroes passphrase buffers", async () => {
    const dir = await makeTempDir("astra-t5a-unlock-");
    const dataDir = join(dir, "data");
    const socketPath = join(dir, "unlock.sock");
    const tokenFile = join(dir, "unlock.token");
    const keylessProbe = {
      platform: "linux" as const,
      safeStorageAvailable: false,
      hasSecretService: false,
    };

    const prevEnvPass = process.env[PASSPHRASE_ENV];
    Reflect.deleteProperty(process.env, PASSPHRASE_ENV);
    cleanups.push(() => {
      if (prevEnvPass === undefined) Reflect.deleteProperty(process.env, PASSPHRASE_ENV);
      else process.env[PASSPHRASE_ENV] = prevEnvPass;
    });

    // 1. Fresh keyless WM boot: locked, canInitializePassphrase=true.
    const runtimeHolder: { store: EncryptedStore | null } = { store: null };
    const getStore = (): EncryptedStore | null => runtimeHolder.store;
    const makeServer = () =>
      new DaemonIpcServer({
        socketPath,
        tokenFile,
        authUnlockController: createDaemonAuthUnlockController({
          dataDir,
          isUnlocked: () => runtimeHolder.store !== null,
          secretBackend: keylessProbe,
          onUnlocked: (store) => {
            runtimeHolder.store = store;
          },
        }),
        handlers: {
          health: () => ({ ok: true, pid: process.pid, startedAt: null, uptimeMs: 1, safeMode: false, offline: null, subsystems: {} }),
        },
      });

    const server1 = makeServer();
    await server1.start();
    cleanups.push(() => server1.stop());

    const client1 = new AttachedDaemonClient({ socketPath, tokenFile });
    await client1.connectAndVerify();
    cleanups.push(() => client1.detach());

    const unlockEvents: DaemonIpcEvent[] = [];
    client1.onEvent((ev) => {
      if (ev.event === "auth:unlocked") unlockEvents.push(ev);
    });

    const initialStatus = await client1.authUnlockStatus();
    expect(initialStatus).toMatchObject({
      unlocked: false,
      state: "locked_keyring_unavailable",
      canInitializePassphrase: true,
      hasExistingCiphertext: false,
    });
    expect(initialStatus.hint).not.toContain(dataDir);

    // Fails closed without initializeIfNew on empty dir.
    const refusedEmpty = await client1.authUnlockWithPassphrase("my-hyprland-passphrase-2026");
    expect(refusedEmpty.ok).toBe(false);
    expect(runtimeHolder.store).toBeNull();

    // First-run interactive passphrase creation succeeds, zeroes input buffer, and never sets process.env!
    const createBuf = Buffer.from("my-hyprland-passphrase-2026", "utf8");
    const created = await client1.authUnlockWithPassphrase(createBuf, {
      initializeIfNew: true,
      zeroInputBuffer: true,
    });
    expect(created.ok).toBe(true);
    expect(created.initializedNewStore).toBe(true);
    expect(created.status.unlocked).toBe(true);
    expect(createBuf.every((b) => b === 0)).toBe(true);
    expect(process.env[PASSPHRASE_ENV]).toBeUndefined();
    await waitFor(() => unlockEvents.length === 1);

    const unlockedStore1 = getStore();
    if (!unlockedStore1) throw new Error("Expected activeStore to be unlocked");
    await unlockedStore1.writeEncrypted("memory.enc", JSON.stringify({ note: "hyprland-secret" }));
    await client1.detach();
    await server1.stop();

    // 2. Restart daemon (simulating fresh reboot on Sway/Hyprland/NixOS without ASTRA_NAVI_PASSPHRASE).
    runtimeHolder.store = null;
    const server2 = makeServer();
    await server2.start();
    cleanups.push(() => server2.stop());

    const client2 = new AttachedDaemonClient({ socketPath, tokenFile });
    await client2.connectAndVerify();
    cleanups.push(() => client2.detach());

    const lockedStatus = await client2.authUnlockStatus();
    expect(lockedStatus).toMatchObject({
      unlocked: false,
      state: "locked_passphrase_required",
      hasExistingCiphertext: true,
      hasPassphraseSlot: true,
      canUnlockWithPassphrase: true,
      canInitializePassphrase: false,
    });

    // Wrong passphrase fails closed without corrupting data.
    const wrongBuf = Buffer.from("wrong-passphrase", "utf8");
    const badRes = await client2.authUnlockWithPassphrase(wrongBuf, { zeroInputBuffer: true });
    expect(badRes.ok).toBe(false);
    expect(badRes.status.unlocked).toBe(false);
    expect(wrongBuf.every((b) => b === 0)).toBe(true);
    expect(runtimeHolder.store).toBeNull();

    // Correct passphrase unlocks existing data and zeroes buffer; env remains completely untouched!
    const goodBuf = Buffer.from("my-hyprland-passphrase-2026", "utf8");
    const goodRes = await client2.authUnlockWithPassphrase(goodBuf, { zeroInputBuffer: true });
    expect(goodRes.ok).toBe(true);
    expect(goodRes.initializedNewStore).toBe(false);
    expect(goodRes.status.unlocked).toBe(true);
    expect(goodBuf.every((b) => b === 0)).toBe(true);
    expect(process.env[PASSPHRASE_ENV]).toBeUndefined();

    const unlockedStore2 = getStore();
    if (!unlockedStore2) throw new Error("Expected activeStore after interactive unlock");
    expect((await unlockedStore2.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "hyprland-secret",
    );

    // Direct helper verification: unlockStoreWithPassphraseBuffer zeroes caller buffer on error too.
    const directBad = Buffer.from("nope-wrong", "utf8");
    expect(() =>
      unlockStoreWithPassphraseBuffer({
        dataDir,
        passphrase: directBad,
        secretBackend: keylessProbe,
        zeroInputBuffer: true,
      }),
    ).toThrow(KeyUnavailableError);
    expect(directBad.every((b) => b === 0)).toBe(true);
    expect(inspectDaemonUnlockStatus({ dataDir, unlocked: true }).state).toBe("unlocked");

    // Raw CLI client can also query auth.unlockStatus cleanly.
    const rawCli = new DaemonIpcClient({ socketPath, tokenFile });
    expect((await rawCli.call<{ unlocked: boolean }>("auth.unlockStatus")).unlocked).toBe(true);
    await rawCli.close();
  });
});
