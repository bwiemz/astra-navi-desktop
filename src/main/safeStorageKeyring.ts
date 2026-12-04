import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  KeyUnavailableError,
  type KeyringSecretBackend,
  type KeyUnavailableReason,
} from "../core/encryptedStore.ts";
import type { LocalSecretBackendProbe } from "../core/secrets.ts";

const KEY_LENGTH = 32;

export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SafeStorageUsability {
  available: boolean;
  selectedBackend: string | null;
  reason: KeyUnavailableReason | null;
}

/**
 * Verifies Electron `safeStorage` is backed by a real OS credential store.
 * On Linux, Chromium's `"basic_text"` fallback uses a hardcoded key and is rejected.
 */
export function isSafeStorageUsable(
  safeStorage: ElectronSafeStorageLike,
  platform: NodeJS.Platform = process.platform,
): SafeStorageUsability {
  let available: boolean;
  try {
    available = Boolean(safeStorage.isEncryptionAvailable());
  } catch {
    return { available: false, selectedBackend: null, reason: "keyring_locked" };
  }

  let selectedBackend: string | null = null;
  if (typeof safeStorage.getSelectedStorageBackend === "function") {
    try {
      selectedBackend = safeStorage.getSelectedStorageBackend();
    } catch {
      selectedBackend = "unknown";
    }
  }

  if (!available) {
    return { available: false, selectedBackend, reason: "keyring_unavailable" };
  }

  if (
    platform === "linux" &&
    (selectedBackend === "basic_text" || selectedBackend === "unknown")
  ) {
    return { available: false, selectedBackend, reason: "keyring_unavailable" };
  }

  return { available: true, selectedBackend, reason: null };
}

export function probeElectronSafeStorage(
  safeStorage: ElectronSafeStorageLike,
  platform: NodeJS.Platform = process.platform,
): LocalSecretBackendProbe {
  const usability = isSafeStorageUsable(safeStorage, platform);
  return {
    platform,
    safeStorageAvailable: usability.available,
    hasSecretService: usability.available,
  };
}

function keyBlobFilename(keyId: string): string {
  const digest = createHash("sha256").update(keyId, "utf8").digest("hex").slice(0, 32);
  return `${digest}.safe`;
}

function assertNotSymlinkSync(targetPath: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink inside Electron keystore: "${targetPath}".`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function assertSafeKeystoreDirSync(dirPath: string): void {
  const resolved = resolve(dirPath);
  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink inside Electron keystore: "${resolved}".`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Invalid Electron keystore directory "${resolved}".`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const stopRoots = new Set<string>([
    resolve("/"),
    resolve(tmpdir()),
    resolve(homedir()),
    "/tmp",
    "/var",
    "/private/tmp",
    "/private/var",
  ]);
  let cur = dirname(resolved);
  while (cur && !stopRoots.has(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink inside Electron keystore: "${cur}".`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Invalid Electron keystore directory "${cur}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    cur = parent;
  }
}

function writePrivateBytesAtomicSync(dirPath: string, targetPath: string, bytes: Buffer): void {
  assertSafeKeystoreDirSync(dirPath);
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  assertSafeKeystoreDirSync(dirPath);
  chmodSync(dirPath, 0o700);
  assertNotSymlinkSync(targetPath);

  const tmpPath = `${targetPath}.${randomBytes(8).toString("hex")}.tmp`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number | null = null;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
      0o600,
    );
    writeFileSync(fd, bytes);
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/**
 * Adapts Electron `safeStorage` into a `KeyringSecretBackend` storing only
 * `safeStorage.encryptString`-wrapped blobs in `keystoreDir` (e.g., `userData/keystore`,
 * outside `dataDir`). Never writes plaintext keys and never overwrites an existing
 * wrapped key blob when decryption fails or the keyring is locked.
 */
export function createElectronSafeStorageKeyring(
  safeStorage: ElectronSafeStorageLike,
  keystoreDir: string,
  options: { platform?: NodeJS.Platform } = {},
): KeyringSecretBackend {
  if (!keystoreDir || keystoreDir.trim() === "") {
    throw new Error("createElectronSafeStorageKeyring requires a non-empty keystoreDir.");
  }
  const resolvedDir = resolve(keystoreDir);
  const platform = options.platform ?? process.platform;

  return {
    getSecret(keyId: string): Buffer | null {
      assertSafeKeystoreDirSync(resolvedDir);
      const blobName = keyBlobFilename(keyId);
      const blobPath = join(resolvedDir, blobName);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(blobPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          const usability = isSafeStorageUsable(safeStorage, platform);
          if (!usability.available) {
            throw new KeyUnavailableError({
              reason: usability.reason ?? "keyring_unavailable",
              dataDir: resolvedDir,
              existingCiphertextFiles: [],
            });
          }
          return null;
        }
        throw error;
      }

      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Invalid keystore entry "${blobPath}".`);
      }

      const realDir = realpathSync(resolvedDir);
      const realBlob = realpathSync(blobPath);
      if (realBlob !== join(realDir, blobName)) {
        throw new Error(`Refused symlink inside Electron keystore: "${blobPath}".`);
      }

      const usability = isSafeStorageUsable(safeStorage, platform);
      if (!usability.available) {
        throw new KeyUnavailableError({
          reason: usability.reason === "keyring_unavailable" ? "keyring_locked" : (usability.reason ?? "keyring_locked"),
          dataDir: resolvedDir,
          existingCiphertextFiles: [],
        });
      }

      let rawEncrypted: Buffer;
      let plainB64: string;
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      let fd: number | null = null;
      try {
        fd = openSync(blobPath, fsConstants.O_RDONLY | noFollow);
        rawEncrypted = readFileSync(fd);
        closeSync(fd);
        fd = null;
        plainB64 = safeStorage.decryptString(rawEncrypted);
      } catch (error) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // ignore close error
          }
        }
        throw new KeyUnavailableError({
          reason: "keyring_locked",
          dataDir: resolvedDir,
          existingCiphertextFiles: [],
          cause: error,
        });
      }

      const decoded = Buffer.from(plainB64.trim(), "base64");
      if (decoded.length !== KEY_LENGTH) {
        throw new KeyUnavailableError({
          reason: "keyring_locked",
          dataDir: resolvedDir,
          existingCiphertextFiles: [],
          message: `Wrapped Electron safeStorage key "${blobPath}" decoded to an invalid length.`,
        });
      }
      return decoded;
    },

    setSecret(keyId: string, secret: Buffer): void {
      if (secret.length !== KEY_LENGTH) {
        throw new Error(`safeStorage keyring secret must be exactly ${KEY_LENGTH} bytes.`);
      }
      const usability = isSafeStorageUsable(safeStorage, platform);
      if (!usability.available) {
        throw new KeyUnavailableError({
          reason: usability.reason ?? "keyring_unavailable",
          dataDir: resolvedDir,
          existingCiphertextFiles: [],
        });
      }
      const blobPath = join(resolvedDir, keyBlobFilename(keyId));
      const wrapped = safeStorage.encryptString(secret.toString("base64"));
      writePrivateBytesAtomicSync(resolvedDir, blobPath, wrapped);
    },
  };
}
