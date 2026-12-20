import { randomBytes, timingSafeEqual } from "node:crypto";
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
import { DatabaseSync } from "node:sqlite";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  formatRecoveryKey,
  hasPassphraseKeySlot,
  KEY_SLOTS_FILE,
  keySlotsStateFor,
  type KeyUnavailableError,
  type KeyUnavailableReason,
  openRecoveryKeySlot,
  openSlip39KeySlot,
  parseRecoveryKey,
  QUARANTINE_DIR_NAME,
  readFileNoFollow,
  RECOVERY_ENVELOPE_FILE,
  RECOVERY_ENVELOPE_MAGIC,
  unsealRecoveryEnvelopePayload,
  type KeyringSecretBackend,
} from "./encryptedStore.ts";
import { SEALED_MODEL_KEY_FILE } from "./modelKey.ts";
import { isHeldForLaterSetAside } from "./heldForLaterFiles.ts";
import {
  resolveLocalSecretBackend,
  zeroBuffer,
  type LocalSecretBackendProbe,
} from "./secrets.ts";
import {
  combineSlip39Shares,
  generateSlip39Shares,
  Slip39Error,
  type Slip39GenerationResult,
  type Slip39GroupSpec,
} from "./slip39Recovery.ts";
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
  /** Optional two-level SLIP-0039 Shamir recovery shards reconstructing the 256-bit recovery key. */
  slip39Shards?: readonly string[];
  /** Optional SLIP-0039 passphrase paired with `slip39Shards`. */
  slip39Passphrase?: string;
  keyring?: KeyringSecretBackend;
  secretBackend?: LocalSecretBackendProbe;
  rebindKeyring?: boolean;
  keyFileName?: string;
  /**
   * A new passphrase for her data: the recovered data key is wrapped by it in the key slots, on
   * the disk before the recovery returns, so the data opens with it (`ASTRA_NAVI_PASSPHRASE`)
   * from the next start. Required when the key came from the recovery key or the recovery
   * passphrase and there is no usable OS keyring to keep it in: the key would otherwise be gone
   * again at the next start. With a usable keyring it is added as well.
   */
  newPassphrase?: string;
}

export interface RecoverEncryptedStoreResult {
  store: EncryptedStore;
  method: "recovery-key" | "recovery-envelope" | "passphrase" | "slip39";
  reboundToKeyring: boolean;
  rotatedToKeyring: boolean;
  /** The new passphrase now opens the data: she starts with `ASTRA_NAVI_PASSPHRASE` set to it. */
  passphraseSet: boolean;
  /** Sealed files that no longer opened and were set aside while moving to the keyring. */
  setAside?: { name: string; why: string }[];
}

/**
 * Why a recovery that found the key cannot finish on a computer with no usable keyring: the
 * key would be kept nowhere, and the data would lock again at the next start.
 */
export const RECOVERY_NEEDS_PASSPHRASE_MESSAGE =
  "This computer has no usable OS keyring to keep her data key in, so after this recovery it would be locked again at the next start. Choose a new passphrase for her data and recover again with it (in Settings, or with astra recovery-key use); then start her with ASTRA_NAVI_PASSPHRASE set to that passphrase. Nothing was changed.";

/** Why a recovery stopped when the OS keyring took her data key but did not keep it. */
export const RECOVERY_KEYRING_DID_NOT_KEEP_MESSAGE =
  "The OS keyring took her data key but did not keep it, so it would be gone at the next start. Recover again with a new passphrase for her data (in Settings, or with astra recovery-key use --passphrase); then start her with ASTRA_NAVI_PASSPHRASE set to it.";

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

/** SQLite's "database is locked": another connection holds what this one asked for. */
const SQLITE_BUSY = 5;

/**
 * Whether her records (`her.db`) are open in another program right now: the app, her
 * background service, or an `astra` command running on its own. Each of them keeps the file
 * open while it runs, so an exclusive hold, asked for without waiting, is refused. The look
 * changes nothing in the file and keeps nothing open. False when there is no her.db (or it is
 * not a regular file, which the recovery itself refuses).
 */
export function herRecordsOpenElsewhere(dataDir: string): boolean {
  const file = join(resolve(dataDir), "her.db");
  try {
    if (!lstatSync(file).isFile()) return false;
  } catch {
    return false;
  }
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
    return false;
  } catch (error) {
    const code = (error as { errcode?: unknown }).errcode;
    if (typeof code === "number" && (code & 0xff) === SQLITE_BUSY) return true;
    throw error;
  } finally {
    db.close();
  }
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
  const cleanSlip39Shards = Array.isArray(options.slip39Shards)
    ? options.slip39Shards.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean)
    : [];

  if (!cleanKey && !cleanPassphrase && cleanSlip39Shards.length === 0) {
    throw new Error("Provide a recovery key, recovery passphrase, or SLIP-0039 recovery shards.");
  }
  if (options.newPassphrase !== undefined && options.newPassphrase.trim().length === 0) {
    throw new Error("The new passphrase cannot be empty or only spaces. Nothing was changed.");
  }
  const newPassphrase = options.newPassphrase;

  let method: RecoverEncryptedStoreResult["method"];
  let recoveredMasterKey: Buffer | null = null;
  let verifiedStore: EncryptedStore;

  if (cleanSlip39Shards.length > 0) {
    const combined = combineSlip39Shares(cleanSlip39Shards, options.slip39Passphrase ?? "");
    const slipKey = combined.masterSecret;
    if (slipKey.length !== KEY_LENGTH) {
      slipKey.fill(0);
      throw new Error(
        `SLIP-0039 shards recovered a ${slipKey.length * 8}-bit secret; encrypted storage requires a 256-bit (32-byte) key.`,
      );
    }
    const dataKey = openSlip39KeySlot(resolvedDir, slipKey) ?? slipKey;
    if (
      detectExistingCiphertextSync(resolvedDir).length === 0 &&
      keySlotsStateFor(resolvedDir, dataKey) === "stale"
    ) {
      slipKey.fill(0);
      throw new Error("These SLIP-0039 shards do not belong to the encrypted data in this folder.");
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
    method = "slip39";
  } else if (cleanKey) {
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

  // The key was found, and nothing has been changed yet. It must end up somewhere the next
  // start reads it from (the keyring, or a passphrase slot), or the data locks again.
  if (
    recoveredMasterKey !== null &&
    shouldRebind &&
    !keyringUsable &&
    newPassphrase === undefined
  ) {
    throw new Error(RECOVERY_NEEDS_PASSPHRASE_MESSAGE);
  }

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
      if (newPassphrase !== undefined) boundStore.setPassphrase(newPassphrase);
      const keyringId = boundStore.getKeyringId();
      options.keyring.setSecret(keyringId, Buffer.from(recoveredMasterKey));
      // Read back: a keyring that took the key without keeping it would leave it nowhere.
      const kept = options.keyring.getSecret(keyringId);
      const keptByKeyring = kept !== null && kept.equals(recoveredMasterKey);
      if (!keptByKeyring && newPassphrase === undefined) {
        throw new Error(RECOVERY_KEYRING_DID_NOT_KEEP_MESSAGE);
      }
      return {
        store: boundStore,
        method,
        reboundToKeyring: keptByKeyring,
        rotatedToKeyring: false,
        passphraseSet: newPassphrase !== undefined,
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
    // Sealed with the passphrase itself (from before key slots): first under a data key the
    // passphrase wraps, so the move to the keyring below can record both keys before it
    // changes anything (a crash in the middle of either leaves everything openable).
    await passStore.upgradeLegacyKeyMaterial();
    const newMasterKey = randomBytes(KEY_LENGTH);
    const rotated = await passStore.rotateKey(newMasterKey);
    if (newPassphrase !== undefined) passStore.setPassphrase(newPassphrase);
    return {
      store: passStore,
      method,
      reboundToKeyring: true,
      rotatedToKeyring: true,
      passphraseSet: newPassphrase !== undefined,
      ...(rotated.setAside.length > 0
        ? { setAside: rotated.setAside.map(({ name, why }) => ({ name, why })) }
        : {}),
    };
  }

  if (newPassphrase !== undefined) {
    // No keyring to keep the key in (or told not to use it): the new passphrase wraps it.
    const store =
      recoveredMasterKey !== null
        ? new EncryptedStore({
            dataDir: resolvedDir,
            key: recoveredMasterKey,
            secretBackend: options.secretBackend,
            keyFileName: options.keyFileName,
          })
        : verifiedStore;
    // A store sealed with its passphrase itself is first moved under a data key. (A key change
    // a crash cut short is left to the next start: the new slot wraps the key the others do.)
    if (recoveredMasterKey === null) await store.upgradeLegacyKeyMaterial();
    store.setPassphrase(newPassphrase);
    const reopened = new EncryptedStore({
      dataDir: resolvedDir,
      passphrase: newPassphrase,
      secretBackend: options.secretBackend,
      keyFileName: options.keyFileName,
    });
    reopened.verifyKeyAccess();
    return {
      store: reopened,
      method,
      reboundToKeyring: false,
      rotatedToKeyring: false,
      passphraseSet: true,
    };
  }

  return {
    store: verifiedStore,
    method,
    reboundToKeyring: false,
    rotatedToKeyring: false,
    passphraseSet: false,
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
    // Her held-for-later set-asides do not end in ".enc", but they hold the same words.
    if (!isRecoveryEnvelopeTarget(entry.name) && !isHeldForLaterSetAside(entry.name)) continue;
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

export interface RecoveryKeyPromptContext {
  /** Whether an unacknowledged recovery key is currently pending (default: true). */
  recoveryKeyPending?: boolean;
  /** Whether the encrypted store is currently locked / needs recovery right now. */
  locked?: boolean;
}

export interface SavedUserDataSignals {
  memoryCount?: number;
  conversationTurns?: number;
  hasSecrets?: boolean;
  notesCount?: number;
  missionsCount?: number;
}

/**
 * Returns true once the user has saved at least one piece of personal state
 * (memory, secret, conversation turn, note, or mission).
 */
export function hasSavedUserDataFromSignals(signals: SavedUserDataSignals): boolean {
  return (
    (signals.memoryCount ?? 0) > 0 ||
    (signals.conversationTurns ?? 0) > 0 ||
    signals.hasSecrets === true ||
    (signals.notesCount ?? 0) > 0 ||
    (signals.missionsCount ?? 0) > 0
  );
}

/**
 * Defers the Day-1 Recovery Key alarm until the user actually saves their first
 * memory or secret (`hasSavedUserData === true`), preventing premature backup modals
 * during empty onboarding while always prompting if storage is already locked.
 */
export function shouldPromptRecoveryKey(
  hasSavedUserData: boolean,
  context: RecoveryKeyPromptContext = {},
): boolean {
  if (context.locked === true) return true;
  const pending = context.recoveryKeyPending ?? true;
  if (!pending) return false;
  return hasSavedUserData === true;
}

export type DaemonUnlockStateKind =
  | "unlocked"
  | "locked_passphrase_required"
  | "locked_keyring_locked"
  | "locked_keyring_unavailable"
  | "locked_key_missing";

export interface DaemonUnlockStatus {
  unlocked: boolean;
  state: DaemonUnlockStateKind;
  reason: KeyUnavailableReason | null;
  hasExistingCiphertext: boolean;
  hasPassphraseSlot: boolean;
  hasRecoveryEnvelope: boolean;
  canUnlockWithPassphrase: boolean;
  canInitializePassphrase: boolean;
  hint: string;
}

export interface InspectDaemonUnlockStatusOptions {
  dataDir: string;
  unlocked: boolean;
  lockedError?: KeyUnavailableError | null;
  secretBackend?: LocalSecretBackendProbe;
}

/**
 * Produces a typed, UI-safe unlock state snapshot for `auth.unlockStatus` without
 * leaking raw filesystem paths or key material.
 */
export function inspectDaemonUnlockStatus(
  options: InspectDaemonUnlockStatusOptions,
): DaemonUnlockStatus {
  const resolvedDir = resolve(options.dataDir);
  const hasExistingCiphertext = detectExistingCiphertextSync(resolvedDir).length > 0;
  const hasPassphraseSlot = hasPassphraseKeySlot(resolvedDir);
  const hasEnvelope = hasRecoveryEnvelope(resolvedDir);

  if (options.unlocked) {
    return {
      unlocked: true,
      state: "unlocked",
      reason: null,
      hasExistingCiphertext,
      hasPassphraseSlot,
      hasRecoveryEnvelope: hasEnvelope,
      canUnlockWithPassphrase: false,
      canInitializePassphrase: false,
      hint: "Encrypted storage is unlocked.",
    };
  }

  const backendUnavailable =
    options.secretBackend !== undefined &&
    resolveLocalSecretBackend(options.secretBackend).backend !== "os-keyring";
  const reason: KeyUnavailableReason =
    options.lockedError?.reason ??
    (hasPassphraseSlot
      ? "passphrase_required"
      : backendUnavailable
        ? "keyring_unavailable"
        : hasExistingCiphertext
          ? "key_missing_for_existing_ciphertext"
          : "keyring_unavailable");

  let state: DaemonUnlockStateKind;
  switch (reason) {
    case "passphrase_required":
      state = "locked_passphrase_required";
      break;
    case "keyring_locked":
      state = "locked_keyring_locked";
      break;
    case "key_missing_for_existing_ciphertext":
      state = "locked_key_missing";
      break;
    case "keyring_unavailable":
    default:
      state = "locked_keyring_unavailable";
      break;
  }

  const canInitializePassphrase = !hasExistingCiphertext && !hasPassphraseSlot && !hasEnvelope;
  const canUnlockWithPassphrase =
    hasPassphraseSlot || hasEnvelope || reason === "passphrase_required";

  let hint: string;
  switch (state) {
    case "locked_passphrase_required":
      hint = "Enter your Astra Navi passphrase to unlock encrypted storage.";
      break;
    case "locked_keyring_locked":
      hint =
        "Your OS keyring is locked. Unlock your system keyring, or enter your passphrase if configured.";
      break;
    case "locked_key_missing":
      hint =
        "Encrypted data exists without its OS keyring key. Enter your passphrase or ANRK1 recovery key to unlock.";
      break;
    case "locked_keyring_unavailable":
    default:
      hint = canInitializePassphrase
        ? "No OS keyring detected (e.g. headless or tiling WM). Choose a passphrase to protect your local data."
        : "No OS keyring detected. Enter your passphrase or ANRK1 recovery key to unlock.";
      break;
  }

  return {
    unlocked: false,
    state,
    reason,
    hasExistingCiphertext,
    hasPassphraseSlot,
    hasRecoveryEnvelope: hasEnvelope,
    canUnlockWithPassphrase,
    canInitializePassphrase,
    hint,
  };
}

export interface UnlockStoreWithPassphraseOptions {
  dataDir: string;
  /**
   * Passphrase bytes (preferred) or UTF-8 string. Copied into an internal Buffer and
   * overwritten with zeros in `finally`; never written to `process.env` (`/proc/<pid>/environ`).
   */
  passphrase: Uint8Array | string;
  secretBackend?: LocalSecretBackendProbe;
  keyFileName?: string;
  /**
   * Allows initializing a brand-new passphrase-backed store on an empty `dataDir`
   * (first-run keyless Linux WM such as Hyprland/Sway/NixOS). Defaults to `false`.
   */
  initializeIfNew?: boolean;
  /** When true and `passphrase` is a `Uint8Array`, zeroes the caller's buffer in `finally`. */
  zeroInputBuffer?: boolean;
}

export interface UnlockStoreWithPassphraseOutcome {
  store: EncryptedStore;
  status: DaemonUnlockStatus;
  initializedNewStore: boolean;
}

/**
 * Unlocks (or initializes when `initializeIfNew: true` on an empty folder) an `EncryptedStore`
 * directly from an in-memory passphrase buffer without ever touching `ASTRA_NAVI_PASSPHRASE`
 * in `process.env`. Zeroes the internal passphrase buffer unconditionally before returning.
 */
export function unlockStoreWithPassphraseBuffer(
  options: UnlockStoreWithPassphraseOptions,
): UnlockStoreWithPassphraseOutcome {
  if (!options.dataDir || options.dataDir.trim() === "") {
    throw new Error("unlockStoreWithPassphraseBuffer requires a non-empty dataDir.");
  }
  const resolvedDir = resolve(options.dataDir);
  const passBuf =
    typeof options.passphrase === "string"
      ? Buffer.from(options.passphrase, "utf8")
      : Buffer.from(options.passphrase);

  try {
    const passText = passBuf.toString("utf8");
    if (passText.trim().length === 0) {
      throw new Error("Passphrase cannot be empty or whitespace.");
    }

    const existingCiphertext = detectExistingCiphertextSync(resolvedDir);
    const hasSlot = hasPassphraseKeySlot(resolvedDir);
    const hasEnvelope = hasRecoveryEnvelope(resolvedDir);
    const isFreshStore = existingCiphertext.length === 0 && !hasSlot && !hasEnvelope;

    if (isFreshStore && options.initializeIfNew !== true) {
      throw new Error(
        "No passphrase-protected store exists in this folder yet. Pass initializeIfNew: true to set a new passphrase.",
      );
    }

    const store = new EncryptedStore({
      dataDir: resolvedDir,
      passphrase: passText,
      secretBackend: options.secretBackend,
      keyFileName: options.keyFileName,
    });
    store.verifyKeyAccess();

    return {
      store,
      status: inspectDaemonUnlockStatus({
        dataDir: resolvedDir,
        unlocked: true,
        secretBackend: options.secretBackend,
      }),
      initializedNewStore: isFreshStore,
    };
  } finally {
    zeroBuffer(passBuf);
    if (options.zeroInputBuffer === true && typeof options.passphrase !== "string") {
      zeroBuffer(options.passphrase);
    }
  }
}

export interface DaemonAuthUnlockRpcResult {
  ok: boolean;
  status: DaemonUnlockStatus;
  initializedNewStore?: boolean;
  error?: string;
}

export interface DaemonAuthUnlockController {
  getUnlockStatus(): DaemonUnlockStatus;
  unlockWithPassphrase(
    passphraseBuf: Buffer,
    options?: { initializeIfNew?: boolean },
  ): Promise<DaemonAuthUnlockRpcResult> | DaemonAuthUnlockRpcResult;
}

export interface CreateDaemonAuthUnlockControllerOptions {
  dataDir: string;
  isUnlocked: () => boolean;
  getLockedError?: () => KeyUnavailableError | null;
  secretBackend?: LocalSecretBackendProbe;
  keyFileName?: string;
  onUnlocked: (
    store: EncryptedStore,
    meta: { initializedNewStore: boolean },
  ) => Promise<void> | void;
}

/**
 * Ready-to-wire controller for `DaemonIpcServer`'s `auth.unlockStatus` and
 * `auth.unlockWithPassphrase` RPCs. Always zeroes passphrase buffers after use and never
 * touches `ASTRA_NAVI_PASSPHRASE` in `process.env`.
 */
export function createDaemonAuthUnlockController(
  options: CreateDaemonAuthUnlockControllerOptions,
): DaemonAuthUnlockController {
  const getUnlockStatus = (): DaemonUnlockStatus =>
    inspectDaemonUnlockStatus({
      dataDir: options.dataDir,
      unlocked: options.isUnlocked(),
      lockedError: options.getLockedError?.() ?? null,
      secretBackend: options.secretBackend,
    });

  return {
    getUnlockStatus,
    async unlockWithPassphrase(
      passphraseBuf: Buffer,
      unlockOpts: { initializeIfNew?: boolean } = {},
    ): Promise<DaemonAuthUnlockRpcResult> {
      try {
        if (options.isUnlocked()) {
          return { ok: true, status: getUnlockStatus(), initializedNewStore: false };
        }
        const outcome = unlockStoreWithPassphraseBuffer({
          dataDir: options.dataDir,
          passphrase: passphraseBuf,
          secretBackend: options.secretBackend,
          keyFileName: options.keyFileName,
          initializeIfNew: unlockOpts.initializeIfNew,
          zeroInputBuffer: true,
        });
        await options.onUnlocked(outcome.store, {
          initializedNewStore: outcome.initializedNewStore,
        });
        return {
          ok: true,
          status: getUnlockStatus(),
          initializedNewStore: outcome.initializedNewStore,
        };
      } catch (error) {
        return {
          ok: false,
          status: getUnlockStatus(),
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        zeroBuffer(passphraseBuf);
      }
    },
  };
}

/**
 * Splits an `ANRK1-...` recovery key (or raw 32-byte key buffer) into human-readable two-level
 * SLIP-0039 Shamir recovery shards in volatile RAM (zero cloud escrow, zero plaintext disk writes).
 */
export function splitRecoveryKeyToSlip39Shards(options: {
  readonly recoveryKey: string | Uint8Array;
  readonly groupThreshold: number;
  readonly groups: readonly Slip39GroupSpec[];
  readonly passphrase?: string;
  readonly iterationExponent?: number;
  readonly extendable?: boolean;
}): Slip39GenerationResult {
  const keyBuf =
    typeof options.recoveryKey === "string"
      ? parseRecoveryKey(options.recoveryKey)
      : Buffer.from(options.recoveryKey);
  try {
    return generateSlip39Shares({
      masterSecret: keyBuf,
      groupThreshold: options.groupThreshold,
      groups: options.groups,
      ...(options.passphrase !== undefined ? { passphrase: options.passphrase } : {}),
      ...(options.iterationExponent !== undefined
        ? { iterationExponent: options.iterationExponent }
        : {}),
      ...(options.extendable !== undefined ? { extendable: options.extendable } : {}),
    });
  } finally {
    zeroBuffer(keyBuf);
  }
}

export type VerifySlip39VaultResult =
  | {
      readonly ok: true;
      readonly unlocksRealVault: true;
      readonly recoveredBits: number;
      readonly fingerprintSha256: string;
      readonly matchesExpected: boolean | null;
      readonly identifier: number;
      readonly groupThreshold: number;
      readonly groupCount: number;
      readonly usedGroupsCount: number;
      readonly usedSharesCount: number;
    }
  | {
      readonly ok: false;
      readonly unlocksRealVault: false;
      readonly errorCode: string;
      readonly error: string;
    };

/**
 * Reconstructs the 256-bit recovery secret from two-level SLIP-0039 shards and verifies it
 * directly against the ACTUAL sealed vault (`key-slots.json` / `recovery-envelope.json` +
 * ciphertext in `dataDir`). Unconditionally zeroizes both the reconstructed secret and the
 * unwrapped vault master key in `finally` before returning.
 */
export async function verifySlip39ShardsAgainstVault(options: {
  readonly dataDir: string;
  readonly mnemonics: readonly string[];
  readonly passphrase?: string;
  readonly expectedFingerprintSha256?: string | null;
  readonly keyFileName?: string;
  readonly secretBackend?: LocalSecretBackendProbe;
}): Promise<VerifySlip39VaultResult> {
  const resolvedDir = resolve(options.dataDir);
  const cleanMnemonics = options.mnemonics
    .filter((m): m is string => typeof m === "string")
    .map((m) => m.trim())
    .filter(Boolean);
  const expectedFp =
    typeof options.expectedFingerprintSha256 === "string" &&
    /^[0-9a-f]{64}$/i.test(options.expectedFingerprintSha256.trim())
      ? options.expectedFingerprintSha256.trim().toLowerCase()
      : null;

  let combined: ReturnType<typeof combineSlip39Shares>;
  try {
    combined = combineSlip39Shares(cleanMnemonics, options.passphrase ?? "");
  } catch (err: unknown) {
    return {
      ok: false,
      unlocksRealVault: false,
      errorCode: err instanceof Slip39Error ? err.code : "RECOVERY_FAILED",
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let unwrappedMasterKey: Buffer | null = null;
  try {
    const recoveredBits = combined.masterSecret.length * 8;
    if (combined.masterSecret.length !== KEY_LENGTH) {
      return {
        ok: false,
        unlocksRealVault: false,
        errorCode: "INVALID_KEY_LENGTH",
        error: `SLIP-0039 shards recovered a ${recoveredBits}-bit secret; encrypted vault requires a 256-bit recovery key.`,
      };
    }

    // 1. Primary dedicated SLIP-0039 slot (with legacy fallback to recovery slot in key-slots.json)
    unwrappedMasterKey = openSlip39KeySlot(resolvedDir, combined.masterSecret);

    // 2. Fallback: passphrase-sealed recovery-envelope.json if present
    if (unwrappedMasterKey === null && hasRecoveryEnvelope(resolvedDir)) {
      try {
        const envelopeRaw = (
          await readFileNoFollow(join(resolvedDir, RECOVERY_ENVELOPE_FILE))
        ).toString("utf8");
        unwrappedMasterKey = unsealRecoveryEnvelopePayload(
          envelopeRaw,
          formatRecoveryKey(combined.masterSecret),
        );
      } catch {
        unwrappedMasterKey = null;
      }
    }

    // 3. Fallback: shards split a raw exported master key matching key-slots.json keyCheck
    if (
      unwrappedMasterKey === null &&
      keySlotsStateFor(resolvedDir, combined.masterSecret) === "match"
    ) {
      unwrappedMasterKey = Buffer.from(combined.masterSecret);
    }

    if (unwrappedMasterKey === null) {
      return {
        ok: false,
        unlocksRealVault: false,
        errorCode: "VAULT_MISMATCH",
        error: "These shards do not unlock the current vault recovery envelope.",
      };
    }

    // Verify the unwrapped master key actually decrypts the vault's sealed files / her.db.
    try {
      const candidate = new EncryptedStore({
        dataDir: resolvedDir,
        key: unwrappedMasterKey,
        keyFileName: options.keyFileName,
        secretBackend: options.secretBackend,
      });
      candidate.verifyKeyAccess();
    } catch {
      return {
        ok: false,
        unlocksRealVault: false,
        errorCode: "VAULT_MISMATCH",
        error: "These shards do not unlock the current vault recovery envelope.",
      };
    }

    const matchesExpected =
      expectedFp === null
        ? null
        : timingSafeEqual(
            Buffer.from(combined.fingerprintSha256, "hex"),
            Buffer.from(expectedFp, "hex"),
          );

    return {
      ok: true,
      unlocksRealVault: true,
      recoveredBits,
      fingerprintSha256: combined.fingerprintSha256,
      matchesExpected,
      identifier: combined.identifier,
      groupThreshold: combined.groupThreshold,
      groupCount: combined.groupCount,
      usedGroupsCount: combined.usedGroupsCount,
      usedSharesCount: combined.usedSharesCount,
    };
  } finally {
    zeroBuffer(combined.masterSecret);
    if (unwrappedMasterKey !== null) {
      zeroBuffer(unwrappedMasterKey);
    }
  }
}
