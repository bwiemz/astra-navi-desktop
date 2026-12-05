import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import {
  createOsKeyringBackend,
  resolveDefaultEncryptedStoreOptions,
} from "../src/core/secrets.ts";
import {
  createElectronSafeStorageKeyring,
  isSafeStorageUsable,
  probeElectronSafeStorage,
  type ElectronSafeStorageLike,
} from "../src/main/safeStorageKeyring.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-safe-ring-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockSafeStorage(options: {
  available?: boolean;
  backend?: string;
  locked?: boolean;
} = {}): ElectronSafeStorageLike {
  const available = options.available ?? true;
  const backend = options.backend ?? "gnome_libsecret";
  const prefix = Buffer.from("SAFEv1:", "utf8");
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (plainText: string) => {
      if (options.locked) throw new Error("Keyring locked");
      // Reversible XOR-free mock wrapper strictly for unit testing safeStorage API boundaries
      const encoded = Buffer.from(plainText, "utf8").toString("hex");
      return Buffer.concat([prefix, Buffer.from(encoded, "utf8")]);
    },
    decryptString: (encrypted: Buffer) => {
      if (options.locked) throw new Error("Keyring locked");
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error("Decryption failed");
      }
      const hex = encrypted.subarray(prefix.length).toString("utf8");
      return Buffer.from(hex, "hex").toString("utf8");
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("M2.1 Electron safeStorage Keyring & OS Keychain Adapters", () => {
  it("rejects Linux basic_text and unknown safeStorage backends while accepting real OS backends", () => {
    const basic = makeMockSafeStorage({ available: true, backend: "basic_text" });
    expect(isSafeStorageUsable(basic, "linux")).toEqual({
      available: false,
      selectedBackend: "basic_text",
      reason: "keyring_unavailable",
    });
    expect(probeElectronSafeStorage(basic, "linux")).toEqual({
      platform: "linux",
      safeStorageAvailable: false,
      hasSecretService: false,
    });

    const unknown = makeMockSafeStorage({ available: true, backend: "unknown" });
    expect(isSafeStorageUsable(unknown, "linux").available).toBe(false);

    const libsecret = makeMockSafeStorage({ available: true, backend: "gnome_libsecret" });
    expect(isSafeStorageUsable(libsecret, "linux").available).toBe(true);
    expect(probeElectronSafeStorage(libsecret, "linux")).toEqual({
      platform: "linux",
      safeStorageAvailable: true,
      hasSecretService: true,
    });

    const mac = makeMockSafeStorage({ available: true, backend: "basic_text" });
    expect(isSafeStorageUsable(mac, "darwin").available).toBe(true);
  });

  it("wraps master key outside dataDir in 0o600 .safe blob and fails closed when locked", async () => {
    const root = await makeTempDir();
    const dataDir = join(root, "data");
    const keystoreDir = join(root, "userData", "keystore");

    const unlocked = makeMockSafeStorage({ available: true, backend: "kwallet6" });
    const enc = new EncryptedStore({
      dataDir,
      keyring: createElectronSafeStorageKeyring(unlocked, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(unlocked, "linux"),
    });
    expect(enc.verifyKeyAccess().mode).toBe("os-keyring");
    await enc.writeEncrypted("memory.enc", JSON.stringify({ memories: [{ text: "top-secret" }] }));

    expect(existsSync(join(dataDir, ".memory.key"))).toBe(false);
    const keystoreFiles = await readdir(keystoreDir);
    expect(keystoreFiles).toHaveLength(1);
    const firstKeyFile = keystoreFiles[0] ?? "";
    expect(firstKeyFile).toMatch(/^[0-9a-f]{32}\.safe$/);
    const safePath = join(keystoreDir, firstKeyFile);
    expect(statSync(keystoreDir).mode & 0o777).toBe(0o700);
    expect(statSync(safePath).mode & 0o777).toBe(0o600);
    const wrappedBytesBefore = await readFile(safePath);

    // Unlocking again with a fresh EncryptedStore succeeds
    const reopened = new EncryptedStore({
      dataDir,
      keyring: createElectronSafeStorageKeyring(unlocked, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(unlocked, "linux"),
    });
    expect((await reopened.readEncrypted("memory.enc")).toString("utf8")).toContain("top-secret");

    // Locked / failing decryptString fails closed with KeyUnavailableError and preserves .safe blob
    const locked = makeMockSafeStorage({ available: true, backend: "kwallet6", locked: true });
    const lockedStore = new EncryptedStore({
      dataDir,
      keyring: createElectronSafeStorageKeyring(locked, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(locked, "linux"),
    });
    expect(() => lockedStore.verifyKeyAccess()).toThrow(KeyUnavailableError);
    await expect(lockedStore.readEncrypted("memory.enc")).rejects.toMatchObject({
      code: "KEY_UNAVAILABLE",
      reason: "keyring_locked",
      ciphertextDetected: true,
      existingCiphertextFiles: ["memory.enc"],
    });
    expect(await readFile(safePath)).toEqual(wrappedBytesBefore);

    // Linux basic_text backend fails closed without touching existing ciphertext
    const basicText = makeMockSafeStorage({ available: true, backend: "basic_text" });
    const basicStore = new EncryptedStore({
      dataDir,
      keyring: createElectronSafeStorageKeyring(basicText, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(basicText, "linux"),
    });
    expect(() => basicStore.verifyKeyAccess()).toThrow(KeyUnavailableError);
  });

  it("refuses symlinked entries in Electron safeStorage keystoreDir", async () => {
    const root = await makeTempDir();
    const keystoreDir = join(root, "keystore");
    const realFile = join(root, "decoy.safe");
    await writeFile(realFile, "decoy", "utf8");
    const safeStorage = makeMockSafeStorage({ available: true, backend: "gnome_libsecret" });
    const ring = createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" });

    // Create directory and place symlink for a specific keyId hash
    ring.setSecret("astranavi:seed:master-key", Buffer.alloc(32, 1));
    const entries = await readdir(keystoreDir);
    const firstEntry = entries[0] ?? "";
    const existingPath = join(keystoreDir, firstEntry);
    await rm(existingPath);
    await symlink(realFile, existingPath);
    expect(() => ring.getSecret("astranavi:seed:master-key")).toThrow(/Invalid keystore entry/i);
  });

  it("supports Linux secret-tool / kwallet, macOS security, and Windows DPAPI headless OS keychains", () => {
    // Linux without D-Bus fails closed
    const noDbus = createOsKeyringBackend({
      platform: "linux",
      env: {},
      commandExists: () => true,
    });
    expect(noDbus.available).toBe(false);

    // Linux secret-tool round-trip & locked error
    const secretToolDb = new Map<string, string>();
    let linuxLocked = false;
    const linuxRes = createOsKeyringBackend({
      platform: "linux",
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      commandExists: (cmd) => cmd === "secret-tool",
      execSyncImpl: (_file, args, opts) => {
        if (linuxLocked) {
          throw Object.assign(new Error("locked"), { status: 1, stderr: "Collection is locked", stdout: "" });
        }
        const op = args[0];
        const keyAccount = args[args.length - 1] ?? "";
        if (op === "lookup") {
          const val = secretToolDb.get(keyAccount);
          if (!val) throw Object.assign(new Error("not found"), { status: 1, stderr: "", stdout: "" });
          return val;
        }
        if (op === "store") {
          secretToolDb.set(keyAccount, String(opts.input ?? ""));
          return "";
        }
        throw new Error(`Unexpected op: ${op}`);
      },
    });
    expect(linuxRes.available).toBe(true);
    expect(linuxRes.backendName).toBe("secret-tool");
    expect(linuxRes.keyring?.getSecret("k1")).toBeNull();
    const secretBuf = Buffer.alloc(32, 0xab);
    linuxRes.keyring?.setSecret("k1", secretBuf);
    expect(linuxRes.keyring?.getSecret("k1")?.equals(secretBuf)).toBe(true);
    linuxLocked = true;
    expect(() => linuxRes.keyring?.getSecret("k1")).toThrow(/locked/i);

    // macOS security CLI round-trip (uses stdin -i for write, exit 44 for missing)
    const macDb = new Map<string, string>();
    const macRes = createOsKeyringBackend({
      platform: "darwin",
      env: {},
      fileExists: (p) => p === "/usr/bin/security",
      execSyncImpl: (_file, args, opts) => {
        if (args[0] === "-i") {
          const line = String(opts.input ?? "").trim();
          const aMatch = /-a\s+(\S+)/.exec(line);
          const wMatch = /-w\s+(\S+)/.exec(line);
          if (aMatch?.[1] && wMatch?.[1]) {
            macDb.set(aMatch[1], wMatch[1]);
          }
          return "";
        }
        const aIdx = args.indexOf("-a");
        const acct = args[aIdx + 1] ?? "";
        const val = macDb.get(acct);
        if (!val) {
          throw Object.assign(new Error("not found"), {
            status: 44,
            stderr: "The specified item could not be found in the keychain.",
            stdout: "",
          });
        }
        return val;
      },
    });
    expect(macRes.available).toBe(true);
    expect(macRes.backendName).toBe("macos-keychain");
    expect(macRes.keyring?.getSecret("mac-k1")).toBeNull();
    macRes.keyring?.setSecret("mac-k1", secretBuf);
    expect(macRes.keyring?.getSecret("mac-k1")?.equals(secretBuf)).toBe(true);

    // Windows DPAPI backend checks
    const winRes = createOsKeyringBackend({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local" },
      fileExists: (p) => p.endsWith("powershell.exe"),
      execSyncImpl: () => "",
    });
    expect(winRes.available).toBe(true);
    expect(winRes.backendName).toBe("windows-dpapi");
    expect(winRes.keyring?.getSecret("win-k1")).toBeNull();
  });

  it("never asks the OS keyring when told not to, on any platform, and a test run is told not to", () => {
    const ran: string[] = [];
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const res = createOsKeyringBackend({
        platform,
        env: {
          ASTRA_NAVI_NO_OS_KEYRING: "1",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
          SystemRoot: "C:\\Windows",
        },
        fileExists: () => true,
        commandExists: (cmd) => {
          ran.push(`exists ${cmd}`);
          return true;
        },
        execSyncImpl: (file) => {
          ran.push(file);
          return "";
        },
      });
      expect(res.available).toBe(false);
      expect(res.backendName).toBe("none");
      expect(res.keyring).toBeUndefined();
    }
    expect(ran).toEqual([]);

    // Any other value is not the switch.
    const stillAsked = createOsKeyringBackend({
      platform: "linux",
      env: { ASTRA_NAVI_NO_OS_KEYRING: "0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" },
      commandExists: (cmd) => cmd === "secret-tool",
      execSyncImpl: () => "",
    });
    expect(stillAsked.backendName).toBe("secret-tool");

    // In a test run the real environment carries the switch (tests/setup.ts), so code that
    // falls through to the OS keyring finds none instead of reading this computer's.
    expect(process.env["ASTRA_NAVI_NO_OS_KEYRING"]).toBe("1");
    expect(createOsKeyringBackend().available).toBe(false);
    const options = resolveDefaultEncryptedStoreOptions({
      dataDir: "/nonexistent",
      // As when a test has cleared the passphrase.
      env: { ...process.env, ASTRA_NAVI_PASSPHRASE: "" },
    });
    expect("keyring" in options && options.keyring !== undefined).toBe(false);
  });

  it("resolveDefaultEncryptedStoreOptions avoids sibling .memory.key and fails closed without credentials", async () => {
    const dir = await makeTempDir();
    const resolvedUnavailable = resolveDefaultEncryptedStoreOptions({
      dataDir: dir,
      env: {},
      osKeyringFactory: () => ({
        available: false,
        backendName: "none",
        probe: { platform: "linux", safeStorageAvailable: false, hasSecretService: false },
      }),
    });
    const store = new EncryptedStore(resolvedUnavailable);
    expect(() => store.verifyKeyAccess()).toThrow(KeyUnavailableError);
    expect(existsSync(join(dir, ".memory.key"))).toBe(false);

    // Explicit ASTRA_NAVI_PASSPHRASE works when provided
    const withEnv = resolveDefaultEncryptedStoreOptions({
      dataDir: dir,
      env: { ASTRA_NAVI_PASSPHRASE: "explicit-ci-passphrase-123" },
      osKeyringFactory: () => ({
        available: false,
        backendName: "none",
        probe: { platform: "linux", safeStorageAvailable: false, hasSecretService: false },
      }),
    });
    const envStore = new EncryptedStore(withEnv);
    expect(envStore.verifyKeyAccess().mode).toBe("passphrase");

    // Explicit unavailable secretBackend (e.g. Linux basic_text) must fail closed even if ASTRA_NAVI_PASSPHRASE is set
    const basicTextRing = createElectronSafeStorageKeyring(
      makeMockSafeStorage({ available: true, backend: "basic_text" }),
      join(dir, "ks"),
      { platform: "linux" },
    );
    const explicitUnavailable = resolveDefaultEncryptedStoreOptions({
      dataDir: dir,
      keyring: basicTextRing,
      secretBackend: { platform: "linux", safeStorageAvailable: false, hasSecretService: false },
      env: { ASTRA_NAVI_PASSPHRASE: "should-not-bypass-basic-text" },
    });
    expect(() => new EncryptedStore(explicitUnavailable).verifyKeyAccess()).toThrow(
      KeyUnavailableError,
    );
  });

  it("rejects symlinked keystoreDir and symlinked parent segments before chmodSync or reading", async () => {
    const root = await makeTempDir("astra-safe-symdir-");
    const victimDir = join(root, "victim");
    await mkdir(victimDir, { mode: 0o755 });
    await chmod(victimDir, 0o755);

    const safeStorage = makeMockSafeStorage({ available: true, backend: "gnome_libsecret" });
    // Seed a valid .safe file inside victimDir for a known keyId to ensure getSecret does not read through symlink
    const directRing = createElectronSafeStorageKeyring(safeStorage, victimDir, { platform: "linux" });
    directRing.setSecret("astranavi:victim:master-key", Buffer.alloc(32, 7));
    await chmod(victimDir, 0o755);

    const symKeystoreDir = join(root, "keystore_link");
    await symlink(victimDir, symKeystoreDir);

    const symRing = createElectronSafeStorageKeyring(safeStorage, symKeystoreDir, {
      platform: "linux",
    });
    expect(() => symRing.getSecret("astranavi:victim:master-key")).toThrow(/Refused symlink/i);
    expect(() => symRing.setSecret("astranavi:victim:master-key", Buffer.alloc(32, 9))).toThrow(
      /Refused symlink/i,
    );
    // Target directory permissions must remain untouched (0o755, NOT 0o700)
    expect(statSync(victimDir).mode & 0o777).toBe(0o755);

    // Symlinked parent segment (e.g. userData -> victimParent) is also rejected before mkdir/chmod
    const victimParent = join(root, "victim_parent");
    await mkdir(victimParent, { mode: 0o755 });
    await chmod(victimParent, 0o755);
    const symParent = join(root, "userData_link");
    await symlink(victimParent, symParent);
    const nestedUnderSym = createElectronSafeStorageKeyring(
      safeStorage,
      join(symParent, "keystore"),
      { platform: "linux" },
    );
    expect(() => nestedUnderSym.getSecret("k1")).toThrow(/Refused symlink/i);
    expect(() => nestedUnderSym.setSecret("k1", Buffer.alloc(32, 3))).toThrow(/Refused symlink/i);
    expect(existsSync(join(victimParent, "keystore"))).toBe(false);
    expect(statSync(victimParent).mode & 0o777).toBe(0o755);
  });
});
