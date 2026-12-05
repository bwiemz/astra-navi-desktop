import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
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
import { SEALED_MODEL_KEY_FILE } from "./modelKey.ts";
import { resolveLocalSecretBackend, type LocalSecretBackendProbe } from "./secrets.ts";
import { PRE_RESTORE_BACKUPS_DIR, SNAPSHOTS_DIR } from "./snapshotVault.ts";

export {
  formatRecoveryKey,
  parseRecoveryKey,
  RECOVERY_ENVELOPE_FILE,
  RECOVERY_ENVELOPE_MAGIC,
};

const KEY_LENGTH = 32;

/** The folders of copies `snapshot-key.enc` opens: set aside whenever they are there. */
const COPY_FOLDERS: readonly string[] = [SNAPSHOTS_DIR, PRE_RESTORE_BACKUPS_DIR];
/**
 * The imported character model and the key an older version kept readable for it: set aside
 * when `model-key.enc` is, since that is the key it is packed with.
 */
const MODEL_FILES: readonly string[] = ["model.astranavi", "model.aichan", "model.key"];

/**
 * What is sealed with a key of its own, which is sealed with her data key (`snapshot-key.enc`,
 * `model-key.enc`): when the data key is lost and what it seals is set aside, these go with
 * their keys into the same folder, so the old key opens all of it there if it turns up again,
 * and nothing is left in the data folder that no key there opens.
 */
export const SET_ASIDE_WITH_THEIR_KEYS: readonly string[] = [...COPY_FOLDERS, ...MODEL_FILES];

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
 * fresh without silent data destruction, and with them what their keys open
 * (`SET_ASIDE_WITH_THEIR_KEYS`: the folders of copies, and the model when `model-key.enc`
 * goes); `movedFiles` names every file and folder moved. Refuses symlinks and requires
 * explicit confirmation.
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

  // What the keys of her copies and of her model open goes with them, checked like the rest
  // before anything moves.
  const withTheirKeys = [
    ...COPY_FOLDERS,
    ...(candidates.includes(SEALED_MODEL_KEY_FILE) ? MODEL_FILES : []),
  ];
  for (const name of withTheirKeys) {
    const st = await lstat(join(realDir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink target "${name}".`);
    }
    const folder = COPY_FOLDERS.includes(name);
    if (folder ? !st.isDirectory() : !st.isFile()) {
      throw new Error(`Refused ${folder ? "non-directory" : "non-regular file"} "${name}".`);
    }
    candidates.push(name);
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
  const modes = new Map<string, number>();
  try {
    for (const name of candidates) {
      const src = join(realDir, name);
      const dst = join(quarantineDir, name);
      const before = await lstat(src);
      await rename(src, dst);
      modes.set(name, before.mode & 0o7777);
      movedFiles.push(name);
      await chmod(dst, COPY_FOLDERS.includes(name) ? 0o700 : 0o600).catch(() => undefined);
    }
  } catch (error) {
    // Half of it set aside is neither her data nor a fresh start: what was moved goes back
    // as it was, and the error says what happened. Only what cannot go back stays set aside.
    const notBack: string[] = [];
    for (const name of [...movedFiles].reverse()) {
      try {
        await rename(join(quarantineDir, name), join(realDir, name));
        await chmod(join(realDir, name), modes.get(name) ?? 0o600).catch(() => undefined);
      } catch {
        notBack.push(name);
      }
    }
    const why = error instanceof Error ? error.message : String(error);
    if (notBack.length > 0) {
      throw new Error(
        `Setting her locked data aside failed (${why}), and ${notBack.sort().join(", ")} could not be moved back: kept in ${quarantineDir}.`,
        { cause: error },
      );
    }
    await rm(quarantineDir, { recursive: true, force: true }).catch(() => undefined);
    await rmdir(quarantineRoot).catch(() => undefined);
    throw new Error(`Setting her locked data aside failed, and nothing was set aside: ${why}`, {
      cause: error,
    });
  }

  return { quarantineDir, movedFiles };
}
