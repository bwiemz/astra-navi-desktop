import { createHash, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeFileDurablySync } from "../core/durableFile.ts";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  KEY_SLOTS_FILE,
  keySlotsStateFor,
  KeyUnavailableError,
  type KeyringSecretBackend,
  type KeyUnavailableReason,
} from "../core/encryptedStore.ts";
import { openNoFollowSync } from "../core/noFollowOpen.ts";
import {
  NO_OS_KEYRING_ENV,
  resolveCanonicalDaemonKeyring,
  resolveLocalSecretBackend,
  zeroBuffer,
  type LocalSecretBackendProbe,
  type OsKeyringProbeResult,
} from "../core/secrets.ts";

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
  // The wrapped data key: flushed to the disk before it replaces the one there, and the folder
  // after, so a power cut leaves the old key or the new one, never an empty file.
  writeFileDurablySync(targetPath, bytes);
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
      let fd: number | null = null;
      try {
        fd = openNoFollowSync(blobPath, fsConstants.O_RDONLY);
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

export type SafeStorageMigrationStatus =
  | "migrated"
  | "already-migrated"
  | "nothing-to-migrate"
  | "target-unavailable";

export interface MigrateElectronSafeStorageOptions {
  /** Path to the EncryptedStore data directory (e.g. `~/.local/share/astra-navi`). */
  dataDir: string;
  /** Path to Electron's legacy wrapped keystore directory (e.g. `userData/keystore`). */
  keystoreDir: string;
  /** Electron `safeStorage` instance used to unwrap legacy `.safe` blobs. */
  safeStorage: ElectronSafeStorageLike;
  /**
   * Canonical daemon OS keyring backend. When omitted, resolved via `osKeyringFactory`
   * or `resolveCanonicalDaemonKeyring`.
   */
  targetKeyring?: KeyringSecretBackend;
  /** Probe metadata paired with an explicitly injected `targetKeyring`. */
  targetProbe?: LocalSecretBackendProbe;
  /** Optional factory for the canonical daemon OS keyring (for testing/injection). */
  osKeyringFactory?: () => OsKeyringProbeResult;
  /** Platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Key slot file name suffix (defaults to `"master-key"`). */
  keyFileName?: string;
  /**
   * When true, unlinks the legacy `.safe` blob inside `keystoreDir` AFTER verifying
   * byte-for-byte read-back from `targetKeyring`. Defaults to `false`.
   */
  retireLegacyBlob?: boolean;
}

export interface MigrateElectronSafeStorageResult {
  status: SafeStorageMigrationStatus;
  migrated: boolean;
  /** Canonical keyId stored in (or verified in) the daemon OS keyring. */
  keyId: string | null;
  /** Legacy keyId from which the wrapped secret was read, when a legacy `.safe` blob existed. */
  sourceKeyId: string | null;
  /** True when the canonical daemon keyring was read back and verified. */
  verified: boolean;
  /** True when the legacy `.safe` blob was safely removed after verified migration. */
  legacyBlobRetired: boolean;
  /** Canonical OS keyring backend name. */
  targetBackend: OsKeyringProbeResult["backendName"] | "injected";
  /** Optional diagnostic reason when `status === "target-unavailable"`. */
  reason?: string;
}

const DEFAULT_KEY_FILE_NAME = "master-key";

function readStoreIdFromDataDirSync(resolvedDataDir: string): string | null {
  const slotsPath = join(resolvedDataDir, KEY_SLOTS_FILE);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(slotsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refused unsafe key slots entry "${slotsPath}".`);
  }
  const fd = openNoFollowSync(slotsPath, fsConstants.O_RDONLY);
  let raw: string;
  try {
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    const parsed = JSON.parse(raw) as { storeId?: unknown };
    return typeof parsed.storeId === "string" && parsed.storeId.trim().length > 0
      ? parsed.storeId.trim()
      : null;
  } catch {
    return null;
  }
}

function findExistingSafeBlobSync(
  resolvedKeystoreDir: string,
  candidateKeyIds: readonly string[],
): { keyId: string; blobPath: string } | null {
  if (!existsSync(resolvedKeystoreDir)) return null;
  const realDir = realpathSync(resolvedKeystoreDir);
  for (const keyId of candidateKeyIds) {
    const blobName = keyBlobFilename(keyId);
    const blobPath = join(resolvedKeystoreDir, blobName);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(blobPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Invalid keystore entry "${blobPath}".`);
    }
    const realBlob = realpathSync(blobPath);
    if (realBlob !== join(realDir, blobName)) {
      throw new Error(`Refused symlink inside Electron keystore: "${blobPath}".`);
    }
    return { keyId, blobPath };
  }
  return null;
}

function verifyKeyOpensDataDirSync(
  resolvedDataDir: string,
  candidateKey: Buffer,
  keyFileName: string,
): boolean {
  const existingCiphertext = detectExistingCiphertextSync(resolvedDataDir);
  const slotState = keySlotsStateFor(resolvedDataDir, candidateKey);
  if (slotState === "stale" && existingCiphertext.length === 0) {
    return false;
  }
  if (existingCiphertext.length === 0) {
    return true;
  }
  const copy = Buffer.from(candidateKey);
  try {
    const store = new EncryptedStore({
      dataDir: resolvedDataDir,
      key: copy,
      keyFileName,
    });
    store.verifyKeyAccess();
    return true;
  } catch {
    return false;
  } finally {
    zeroBuffer(copy);
  }
}

function retireLegacySafeBlobSync(resolvedKeystoreDir: string, blobPath: string): boolean {
  assertSafeKeystoreDirSync(resolvedKeystoreDir);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(blobPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refused retiring unsafe keystore entry "${blobPath}".`);
  }
  const realDir = realpathSync(resolvedKeystoreDir);
  const realBlob = realpathSync(blobPath);
  if (dirname(realBlob) !== realDir) {
    throw new Error(`Refused retiring keystore entry outside "${resolvedKeystoreDir}".`);
  }
  unlinkSync(blobPath);
  return true;
}

function wrapLockedError(
  error: unknown,
  resolvedDataDir: string,
  fallbackReason: KeyUnavailableReason = "keyring_locked",
): KeyUnavailableError {
  const existingCiphertextFiles = detectExistingCiphertextSync(resolvedDataDir);
  if (error instanceof KeyUnavailableError) {
    return new KeyUnavailableError({
      reason: error.reason,
      dataDir: resolvedDataDir,
      existingCiphertextFiles,
      recoverySupported: error.recoverySupported,
      message: error.message,
      cause: error,
    });
  }
  return new KeyUnavailableError({
    reason: fallbackReason,
    dataDir: resolvedDataDir,
    existingCiphertextFiles,
    cause: error,
  });
}

function writeAndVerifyTargetSecretSync(
  targetKeyring: KeyringSecretBackend,
  keyId: string,
  secret: Buffer,
  resolvedDataDir: string,
): void {
  const writeCopy = Buffer.from(secret);
  let readBack: Buffer | null = null;
  try {
    try {
      targetKeyring.setSecret(keyId, writeCopy);
      readBack = targetKeyring.getSecret(keyId);
    } catch (error) {
      throw wrapLockedError(error, resolvedDataDir, "keyring_locked");
    }
    if (!readBack || readBack.length !== KEY_LENGTH || !timingSafeEqual(readBack, secret)) {
      throw new KeyUnavailableError({
        reason: "keyring_locked",
        dataDir: resolvedDataDir,
        existingCiphertextFiles: detectExistingCiphertextSync(resolvedDataDir),
        message:
          "Canonical daemon OS keyring accepted the migrated key but read-back verification failed; legacy safeStorage blob left intact.",
      });
    }
  } finally {
    zeroBuffer(writeCopy);
    zeroBuffer(readBack);
  }
}

/**
 * Idempotent, crash-safe, one-time atomic migration from Electron's legacy
 * `userData/keystore/*.safe` wrapped blob to the canonical daemon-owned OS keyring
 * (`osKeyringFor` / `createOsKeyringBackend`), eliminating Electron vs. headless
 * `AstraDaemon` keyring split-brain.
 *
 * Security invariants:
 * - Zero plaintext key material is ever written to disk (neither in `dataDir` nor `keystoreDir`).
 * - Raw key buffers are zeroed in RAM (`zeroBuffer`) before returning or throwing.
 * - Fails closed with `KeyUnavailableError` whenever either keyring is locked or unusable.
 * - Never destroys or overwrites a valid key; verifies read-back via `timingSafeEqual`
 *   before considering migration complete or retiring the legacy `.safe` blob.
 */
export function migrateElectronSafeStorageToDaemonKeyring(
  options: MigrateElectronSafeStorageOptions,
): MigrateElectronSafeStorageResult {
  if (!options.dataDir || options.dataDir.trim() === "") {
    throw new Error("migrateElectronSafeStorageToDaemonKeyring requires a non-empty dataDir.");
  }
  if (!options.keystoreDir || options.keystoreDir.trim() === "") {
    throw new Error("migrateElectronSafeStorageToDaemonKeyring requires a non-empty keystoreDir.");
  }

  const platform = options.platform ?? process.platform;
  const resolvedDataDir = resolve(options.dataDir);
  const resolvedKeystoreDir = resolve(options.keystoreDir);
  const keyFileName = options.keyFileName ?? DEFAULT_KEY_FILE_NAME;

  assertSafeKeystoreDirSync(resolvedKeystoreDir);

  let targetKeyring: KeyringSecretBackend;
  let targetBackend: OsKeyringProbeResult["backendName"] | "injected";
  if (options.targetKeyring) {
    const targetProbe = options.targetProbe ?? {
      platform,
      safeStorageAvailable: true,
      hasSecretService: true,
    };
    if (resolveLocalSecretBackend(targetProbe).backend !== "os-keyring") {
      return {
        status: "target-unavailable",
        migrated: false,
        keyId: null,
        sourceKeyId: null,
        verified: false,
        legacyBlobRetired: false,
        targetBackend: "injected",
        reason: "Injected target keyring is unavailable.",
      };
    }
    targetKeyring = options.targetKeyring;
    targetBackend = "injected";
  } else {
    const osProbe = (
      options.osKeyringFactory ?? (() => resolveCanonicalDaemonKeyring({ platform }))
    )();
    if (!osProbe.available || !osProbe.keyring) {
      return {
        status: "target-unavailable",
        migrated: false,
        keyId: null,
        sourceKeyId: null,
        verified: false,
        legacyBlobRetired: false,
        targetBackend: osProbe.backendName,
        ...(osProbe.reason !== undefined ? { reason: osProbe.reason } : {}),
      };
    }
    targetKeyring = osProbe.keyring;
    targetBackend = osProbe.backendName;
  }

  const storeId = readStoreIdFromDataDirSync(resolvedDataDir);
  const storeKeyId = storeId ? `astranavi:store:${storeId}:${keyFileName}` : null;
  const legacyKeyId = `astranavi:${resolvedDataDir}:${keyFileName}`;
  const canonicalKeyId = storeKeyId ?? legacyKeyId;
  const candidateKeyIds = storeKeyId ? [storeKeyId, legacyKeyId] : [legacyKeyId];

  const legacyBlob = findExistingSafeBlobSync(resolvedKeystoreDir, candidateKeyIds);

  let targetSecret: Buffer | null = null;
  let targetFoundKeyId: string | null = null;
  let legacySecret: Buffer | null = null;

  try {
    // 1. Check canonical target keyring first — fail closed if locked!
    try {
      const primary = targetKeyring.getSecret(canonicalKeyId);
      if (primary && primary.length === KEY_LENGTH) {
        targetSecret = primary;
        targetFoundKeyId = canonicalKeyId;
      } else if (storeKeyId) {
        const fallback = targetKeyring.getSecret(legacyKeyId);
        if (fallback && fallback.length === KEY_LENGTH) {
          targetSecret = fallback;
          targetFoundKeyId = legacyKeyId;
        }
      }
    } catch (error) {
      throw wrapLockedError(error, resolvedDataDir, "keyring_locked");
    }

    // 2. If canonical target keyring already holds a key:
    if (targetSecret !== null) {
      const targetOpensStore = verifyKeyOpensDataDirSync(resolvedDataDir, targetSecret, keyFileName);
      if (targetOpensStore) {
        // Promote path-bound legacy target entry to storeId-bound canonical entry when available.
        if (targetFoundKeyId !== canonicalKeyId) {
          writeAndVerifyTargetSecretSync(targetKeyring, canonicalKeyId, targetSecret, resolvedDataDir);
        }
        const retired =
          legacyBlob !== null && options.retireLegacyBlob === true
            ? retireLegacySafeBlobSync(resolvedKeystoreDir, legacyBlob.blobPath)
            : false;
        return {
          status: "already-migrated",
          migrated: false,
          keyId: canonicalKeyId,
          sourceKeyId: legacyBlob?.keyId ?? null,
          verified: true,
          legacyBlobRetired: retired,
          targetBackend,
        };
      }

      // Target key does NOT open the dataDir ciphertext/slots. If no legacy blob exists, fail closed.
      if (legacyBlob === null) {
        throw new KeyUnavailableError({
          reason: "key_missing_for_existing_ciphertext",
          dataDir: resolvedDataDir,
          existingCiphertextFiles: detectExistingCiphertextSync(resolvedDataDir),
          message: `The key held by the canonical daemon OS keyring does not open "${resolvedDataDir}" and no Electron safeStorage blob was found.`,
        });
      }
    }

    // 3. Target has no matching key. If there is no legacy `.safe` blob, nothing to migrate.
    if (legacyBlob === null) {
      return {
        status: "nothing-to-migrate",
        migrated: false,
        keyId: canonicalKeyId,
        sourceKeyId: null,
        verified: false,
        legacyBlobRetired: false,
        targetBackend,
      };
    }

    // 4. Unwrap legacy `.safe` blob via Electron `safeStorage` (fails closed when locked/basic_text).
    const legacyRing = createElectronSafeStorageKeyring(options.safeStorage, resolvedKeystoreDir, {
      platform,
    });
    try {
      legacySecret = legacyRing.getSecret(legacyBlob.keyId);
    } catch (error) {
      throw wrapLockedError(error, resolvedDataDir, "keyring_locked");
    }
    if (!legacySecret || legacySecret.length !== KEY_LENGTH) {
      throw new KeyUnavailableError({
        reason: "keyring_locked",
        dataDir: resolvedDataDir,
        existingCiphertextFiles: detectExistingCiphertextSync(resolvedDataDir),
        message: `Legacy Electron safeStorage blob "${legacyBlob.blobPath}" could not be unwrapped.`,
      });
    }

    // Verify unwrapped legacy key actually opens dataDir before writing into canonical OS keyring.
    if (!verifyKeyOpensDataDirSync(resolvedDataDir, legacySecret, keyFileName)) {
      throw new KeyUnavailableError({
        reason: "key_missing_for_existing_ciphertext",
        dataDir: resolvedDataDir,
        existingCiphertextFiles: detectExistingCiphertextSync(resolvedDataDir),
        message: `Unwrapped Electron safeStorage key does not match the encrypted data in "${resolvedDataDir}"; migration refused.`,
      });
    }

    // 5. Write atomically to canonical OS keyring and read back with constant-time comparison.
    writeAndVerifyTargetSecretSync(targetKeyring, canonicalKeyId, legacySecret, resolvedDataDir);

    const retired =
      options.retireLegacyBlob === true
        ? retireLegacySafeBlobSync(resolvedKeystoreDir, legacyBlob.blobPath)
        : false;

    return {
      status: "migrated",
      migrated: true,
      keyId: canonicalKeyId,
      sourceKeyId: legacyBlob.keyId,
      verified: true,
      legacyBlobRetired: retired,
      targetBackend,
    };
  } finally {
    zeroBuffer(targetSecret);
    zeroBuffer(legacySecret);
  }
}

export interface ResolveUnifiedDesktopKeyringOptions {
  dataDir: string;
  keystoreDir: string;
  safeStorage: ElectronSafeStorageLike;
  osKeyringFactory?: () => OsKeyringProbeResult;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  keyFileName?: string;
  retireLegacyBlob?: boolean;
}

export interface UnifiedDesktopKeyringResolution {
  source: "os-keyring" | "electron-safe-storage" | "none";
  backendName: OsKeyringProbeResult["backendName"] | "electron-safe-storage";
  keyring: KeyringSecretBackend | undefined;
  secretBackend: LocalSecretBackendProbe;
  migration: MigrateElectronSafeStorageResult;
  notice?: string;
}

/**
 * Resolves the canonical desktop keyring for Electron main process:
 * 0. Honors `ASTRA_NAVI_NO_OS_KEYRING=1` immediately — returns `source: "none"` without probing
 *    any OS keyring CLI or falling through to `safeStorage` / KWallet / Secret Service.
 * 1. Prefers the daemon-owned OS keyring (`resolveCanonicalDaemonKeyring`) and executes the
 *    idempotent one-time atomic migration from any legacy `userData/keystore/*.safe` blob.
 * 2. Falls back to `createElectronSafeStorageKeyring` ONLY when the headless OS keyring CLI
 *    is unavailable on this machine (e.g. Linux desktop with gnome-keyring over D-Bus but no
 *    `secret-tool` installed) while `safeStorage` is backed by a real OS credential store.
 * 3. Returns `source: "none"` (triggering interactive `T-5a` GUI passphrase unlock) when no
 *    real OS credential store is usable (e.g. Hyprland/Sway/NixOS or Linux `basic_text`).
 */
export function resolveUnifiedDesktopKeyring(
  options: ResolveUnifiedDesktopKeyringOptions,
): UnifiedDesktopKeyringResolution {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (env[NO_OS_KEYRING_ENV] === "1") {
    return {
      source: "none",
      backendName: "none",
      keyring: undefined,
      secretBackend: { platform, safeStorageAvailable: false, hasSecretService: false },
      migration: {
        status: "target-unavailable",
        migrated: false,
        keyId: null,
        sourceKeyId: null,
        verified: false,
        legacyBlobRetired: false,
        targetBackend: "none",
        reason: `OS keyring disabled via ${NO_OS_KEYRING_ENV}=1.`,
      },
      notice: `OS keyring disabled via ${NO_OS_KEYRING_ENV}=1; unlock interactively with a passphrase via GUI modal.`,
    };
  }
  const osProbe = (
    options.osKeyringFactory ?? (() => resolveCanonicalDaemonKeyring({ platform, env }))
  )();

  if (osProbe.available && osProbe.keyring) {
    const migration = migrateElectronSafeStorageToDaemonKeyring({
      dataDir: options.dataDir,
      keystoreDir: options.keystoreDir,
      safeStorage: options.safeStorage,
      targetKeyring: osProbe.keyring,
      targetProbe: osProbe.probe,
      platform,
      keyFileName: options.keyFileName,
      retireLegacyBlob: options.retireLegacyBlob,
    });
    return {
      source: "os-keyring",
      backendName: osProbe.backendName,
      keyring: osProbe.keyring,
      secretBackend: osProbe.probe,
      migration,
    };
  }

  const safeProbe = probeElectronSafeStorage(options.safeStorage, platform);
  if (resolveLocalSecretBackend(safeProbe).backend === "os-keyring") {
    return {
      source: "electron-safe-storage",
      backendName: "electron-safe-storage",
      keyring: createElectronSafeStorageKeyring(options.safeStorage, options.keystoreDir, {
        platform,
      }),
      secretBackend: safeProbe,
      migration: {
        status: "target-unavailable",
        migrated: false,
        keyId: null,
        sourceKeyId: null,
        verified: false,
        legacyBlobRetired: false,
        targetBackend: osProbe.backendName,
        ...(osProbe.reason !== undefined ? { reason: osProbe.reason } : {}),
      },
      notice:
        "Headless OS keyring tool unavailable; using Electron safeStorage. Install libsecret-tools/kwallet-query or use GUI passphrase unlock to share keys with a headless OS-service daemon.",
    };
  }

  return {
    source: "none",
    backendName: "none",
    keyring: undefined,
    secretBackend: { platform, safeStorageAvailable: false, hasSecretService: false },
    migration: {
      status: "target-unavailable",
      migrated: false,
      keyId: null,
      sourceKeyId: null,
      verified: false,
      legacyBlobRetired: false,
      targetBackend: osProbe.backendName,
      ...(osProbe.reason !== undefined ? { reason: osProbe.reason } : {}),
    },
    notice:
      "No usable OS credential store detected; unlock interactively with a passphrase via GUI modal.",
  };
}
