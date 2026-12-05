import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, realpath, rename } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  formatRecoveryKey,
  KEY_SLOTS_FILE,
  keySlotsStateFor,
  openRecoveryKeySlot,
  parseRecoveryKey,
  QUARANTINE_DIR_NAME,
  readFileNoFollow,
  RECOVERY_ENVELOPE_FILE,
  RECOVERY_ENVELOPE_MAGIC,
  unsealRecoveryEnvelopePayload,
  type KeyringSecretBackend,
} from "./encryptedStore.ts";
import { resolveLocalSecretBackend, type LocalSecretBackendProbe } from "./secrets.ts";

export {
  formatRecoveryKey,
  parseRecoveryKey,
  RECOVERY_ENVELOPE_FILE,
  RECOVERY_ENVELOPE_MAGIC,
};

const KEY_LENGTH = 32;

export interface RecoverEncryptedStoreOptions {
  dataDir: string;
  recoveryKey?: string;
  recoveryPassphrase?: string;
  keyring?: KeyringSecretBackend;
  secretBackend?: LocalSecretBackendProbe;
  rebindKeyring?: boolean;
  keyFileName?: string;
}

export interface RecoverEncryptedStoreResult {
  store: EncryptedStore;
  method: "recovery-key" | "recovery-envelope" | "passphrase";
  reboundToKeyring: boolean;
  rotatedToKeyring: boolean;
  /** Sealed files that no longer opened and were set aside while moving to the keyring. */
  setAside?: { name: string; why: string }[];
}

export interface QuarantineLockedDataDirResult {
  quarantineDir: string | null;
  movedFiles: string[];
}

export function isRecoveryEnvelopeTarget(name: string): boolean {
  return (
    name.endsWith(".enc") ||
    name === "her.db" ||
    name === "her.db-wal" ||
    name === "her.db-shm" ||
    name === RECOVERY_ENVELOPE_FILE
  );
}

/**
 * Checks safely (without following symlinks) whether a passphrase-wrapped
 * `recovery-envelope.json` regular file exists in `dataDir`.
 */
export function hasRecoveryEnvelope(dataDir: string): boolean {
  if (!dataDir || typeof dataDir !== "string" || dataDir.trim() === "") return false;
  const envelopePath = join(resolve(dataDir), RECOVERY_ENVELOPE_FILE);
  try {
    const st = lstatSync(envelopePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/**
 * Recovers access to an encrypted `dataDir` using an `ANRK1-...` recovery key (the one shown
 * on first run opens the recovery slot in `key-slots.json`; one exported from Settings is the
 * data key itself), a `recovery-envelope.json` recovery passphrase, or the store passphrase.
 *
 * Verifies all existing `.enc` and sealed `her.db` ciphertext BEFORE touching `keyring`
 * or `dataDir`. When `rebindKeyring !== false` and `keyring` + `os-keyring` backend is
 * usable, re-binds (or rotates from `scrypt`) into the OS keyring.
 */
export async function recoverEncryptedStoreAccess(
  options: RecoverEncryptedStoreOptions,
): Promise<RecoverEncryptedStoreResult> {
  if (!options.dataDir || typeof options.dataDir !== "string" || options.dataDir.trim() === "") {
    throw new Error("recoverEncryptedStoreAccess requires a non-empty dataDir.");
  }
  const resolvedDir = resolve(options.dataDir);
  const cleanKey =
    typeof options.recoveryKey === "string" && options.recoveryKey.trim().length > 0
      ? options.recoveryKey.trim()
      : null;
  const cleanPassphrase =
    typeof options.recoveryPassphrase === "string" && options.recoveryPassphrase.trim().length > 0
      ? options.recoveryPassphrase
      : null;

  if (!cleanKey && !cleanPassphrase) {
    throw new Error("Provide a recovery key or recovery passphrase.");
  }

  let method: RecoverEncryptedStoreResult["method"];
  let recoveredMasterKey: Buffer | null = null;
  let verifiedStore: EncryptedStore;

  if (cleanKey) {
    const parsedKey = parseRecoveryKey(cleanKey);
    const dataKey = openRecoveryKeySlot(resolvedDir, parsedKey) ?? parsedKey;
    // With no ciphertext to authenticate against, the key check is the only proof of the key.
    if (
      detectExistingCiphertextSync(resolvedDir).length === 0 &&
      keySlotsStateFor(resolvedDir, dataKey) === "stale"
    ) {
      throw new Error("This recovery key does not belong to the encrypted data in this folder.");
    }
    const candidate = new EncryptedStore({
      dataDir: resolvedDir,
      key: dataKey,
      keyFileName: options.keyFileName,
      secretBackend: options.secretBackend,
    });
    candidate.verifyKeyAccess();
    recoveredMasterKey = dataKey;
    verifiedStore = candidate;
    method = "recovery-key";
  } else {
    const pass = cleanPassphrase as string;
    const envelopePath = join(resolvedDir, RECOVERY_ENVELOPE_FILE);
    let envelopeRaw: string | null = null;
    try {
      envelopeRaw = (await readFileNoFollow(envelopePath)).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    if (envelopeRaw !== null) {
      const unwrappedKey = unsealRecoveryEnvelopePayload(envelopeRaw, pass);
      const candidate = new EncryptedStore({
        dataDir: resolvedDir,
        key: unwrappedKey,
        keyFileName: options.keyFileName,
        secretBackend: options.secretBackend,
      });
      candidate.verifyKeyAccess();
      recoveredMasterKey = unwrappedKey;
      verifiedStore = candidate;
      method = "recovery-envelope";
    } else {
      const candidate = new EncryptedStore({
        dataDir: resolvedDir,
        passphrase: pass,
        keyFileName: options.keyFileName,
        secretBackend: options.secretBackend,
      });
      candidate.verifyKeyAccess();
      verifiedStore = candidate;
      method = "passphrase";
    }
  }

  const shouldRebind = options.rebindKeyring !== false;
  const backendRes = options.secretBackend
    ? resolveLocalSecretBackend(options.secretBackend)
    : options.keyring
      ? resolveLocalSecretBackend({
          platform: process.platform,
          safeStorageAvailable: true,
          hasSecretService: true,
        })
      : null;
  const keyringUsable = Boolean(options.keyring && backendRes?.backend === "os-keyring");

  if (shouldRebind && keyringUsable && options.keyring) {
    if (recoveredMasterKey !== null) {
      const boundStore = new EncryptedStore({
        dataDir: resolvedDir,
        key: recoveredMasterKey,
        keyring: options.keyring,
        secretBackend: options.secretBackend,
        keyFileName: options.keyFileName,
      });
      // A data dir without key slots gets a store id (so the keyring entry no longer depends
      // on its path) and a new recovery key, pending until the user has seen it.
      if (keySlotsStateFor(resolvedDir, recoveredMasterKey) !== "match") {
        boundStore.createNewRecoveryKey();
      }
      options.keyring.setSecret(boundStore.getKeyringId(), Buffer.from(recoveredMasterKey));
      return {
        store: boundStore,
        method,
        reboundToKeyring: true,
        rotatedToKeyring: false,
      };
    }

    // Recovered via the store passphrase: rotate onto a fresh OS-keyring master key, so the
    // old passphrase (and its key slot) no longer opens the data.
    const passStore = new EncryptedStore({
      dataDir: resolvedDir,
      passphrase: cleanPassphrase as string,
      keyring: options.keyring,
      secretBackend: options.secretBackend,
      keyFileName: options.keyFileName,
    });
    const newMasterKey = randomBytes(KEY_LENGTH);
    const rotated = await passStore.rotateKey(newMasterKey);
    return {
      store: passStore,
      method,
      reboundToKeyring: true,
      rotatedToKeyring: true,
      ...(rotated.setAside.length > 0
        ? { setAside: rotated.setAside.map(({ name, why }) => ({ name, why })) }
        : {}),
    };
  }

  return {
    store: verifiedStore,
    method,
    reboundToKeyring: false,
    rotatedToKeyring: false,
  };
}

/**
 * Moves locked encrypted data files (`*.enc`, `her.db*`, `recovery-envelope.json`) into
 * `<dataDir>/quarantined-locked/q-<random>/` (`0o700`) so a user can explicitly start
 * fresh without silent data destruction. Refuses symlinks and requires explicit confirmation.
 */
export async function quarantineLockedDataDir(
  dataDir: string,
  options: { confirmQuarantine: true } | { confirmQuarantine?: boolean },
): Promise<QuarantineLockedDataDirResult> {
  if (options?.confirmQuarantine !== true) {
    throw new Error("Quarantining locked encrypted data requires confirmQuarantine: true.");
  }
  if (!dataDir || typeof dataDir !== "string" || dataDir.trim() === "") {
    throw new Error("quarantineLockedDataDir requires a non-empty dataDir.");
  }
  const resolvedDir = resolve(dataDir);
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = await lstat(resolvedDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { quarantineDir: null, movedFiles: [] };
    }
    throw error;
  }
  if (dirStat.isSymbolicLink()) {
    throw new Error(`Refused symlink data directory: "${basename(resolvedDir)}".`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Data path is not a directory: "${basename(resolvedDir)}".`);
  }

  const realDir = await realpath(resolvedDir);
  const entries = await readdir(realDir, { withFileTypes: true });
  const candidates: string[] = [];

  for (const entry of entries) {
    if (!isRecoveryEnvelopeTarget(entry.name)) continue;
    const full = join(realDir, entry.name);
    const st = await lstat(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink target "${entry.name}".`);
    }
    if (!st.isFile()) {
      throw new Error(`Refused non-regular file "${entry.name}".`);
    }
    candidates.push(entry.name);
  }

  if (candidates.length === 0) {
    return { quarantineDir: null, movedFiles: [] };
  }

  candidates.sort();
  const quarantineRoot = join(realDir, QUARANTINE_DIR_NAME);
  try {
    const rootSt = await lstat(quarantineRoot);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw new Error('Refused unsafe "quarantined-locked" directory.');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
  }
  await chmod(quarantineRoot, 0o700).catch(() => undefined);

  // Named at random: a folder name is readable to anyone holding the disk, so it does not
  // say when the user started over.
  const quarantineDir = join(quarantineRoot, `q-${randomBytes(8).toString("hex")}`);
  await mkdir(quarantineDir, { recursive: true, mode: 0o700 });
  await chmod(quarantineDir, 0o700).catch(() => undefined);

  // The quarantined files keep a copy of the key slots that open them (the recovery key
  // still works there), made first so the data never sits there without it. The original
  // stays so the data dir keeps its store id; that copy is also what tells a new passphrase
  // that the slots here are stale.
  const slotsPath = join(realDir, KEY_SLOTS_FILE);
  const slotsSt = await lstat(slotsPath).catch(() => null);
  if (slotsSt?.isFile()) {
    await copyFile(slotsPath, join(quarantineDir, KEY_SLOTS_FILE));
    await chmod(join(quarantineDir, KEY_SLOTS_FILE), 0o600).catch(() => undefined);
  }
  const movedFiles: string[] = [];
  for (const name of candidates) {
    const src = join(realDir, name);
    const dst = join(quarantineDir, name);
    await rename(src, dst);
    await chmod(dst, 0o600).catch(() => undefined);
    movedFiles.push(name);
  }

  return { quarantineDir, movedFiles };
}
