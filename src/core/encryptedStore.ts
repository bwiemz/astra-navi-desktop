import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import {
  closeSync,
  type Dirent,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { constants as fsConstants, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertNoSymlinkFilesInDataDir,
  assertNotSymlinkSync,
  buildKeyUnavailableMessage,
  CRASH_AT_ENV,
  crashPointForTests,
  DEFAULT_KEY_SLOT,
  detectExistingCiphertextSync,
  encodeKeySlots,
  extractSealedEnvelopesFromWal,
  formatRecoveryKey,
  getScryptInvocationCount,
  hasActiveSlip39KeySlot,
  hasPassphraseKeySlot,
  hasSqliteWalHeader,
  isCipherAuthFailure,
  isRecord,
  isSelfCheckedSealedFile,
  isSetAsideNoteText,
  NON_ESSENTIAL_RECOVERABLE_SEALED_FILES,
  IV_LENGTH,
  KEPT_ASIDE_NAME,
  KEY_LENGTH,
  KEY_SLOTS_FILE,
  KEY_SLOTS_MAGIC,
  KEY_UPGRADE_LOCK_FILE,
  keyChangeBusyError,
  keyCheckFor,
  keyMatchesCheck,
  keyMatchesCheckValue,
  keySlotsStateFor,
  keySlotsWereQuarantined,
  KeyUnavailableError,
  LEGACY_TURN_CONTEXTS,
  MAGIC_AAD_PREFIX,
  newStoreId,
  noPassphraseMessage,
  openRecoveryKeySlot,
  openSlip39KeySlot,
  parseEnvelope,
  parseKeySlotsFile,
  parseRecoveryKey,
  parseStringArrayJson,
  PAUSE_AT_ENV,
  pausePointForTests,
  processIsAlive,
  QUARANTINE_DIR_NAME,
  readFileNoFollow,
  readFileNoFollowSync,
  readKeySlotsSync,
  readSetAsideNote,
  RECOVERY_ENVELOPE_FILE,
  RECOVERY_ENVELOPE_MAGIC,
  RECOVERY_KEY_PENDING_NOTICE,
  recoveryPassphraseOpens,
  SALT_LENGTH,
  scryptCounted,
  SEALED_FIELD_PREFIX,
  SealedFieldRejectedError,
  sealRecoveryEnvelopePayload,
  SELF_CHECKED_SEALED_FILES,
  selfCheckedFileNotice,
  setAsideNoteFor,
  setAsideNoteHasMore,
  setAsideWhy,
  SLOTS_WITH_CLOCK_TIME,
  TAG_LENGTH,
  turnFieldContext,
  unsealRecoveryEnvelopePayload,
  unwrapKeySlot,
  validateRelativeName,
  walContainsSealedMarker,
  weekdayToken,
  whatAPassphraseOpens,
  withExclusiveLockFile,
  withSqliteProbeHandle,
  wrapKeySlot,
  writeAtomicPrivateFileSync,
  type EncryptedEnvelope,
  type EncryptedStoreOptions,
  type ExclusiveLockFileOptions,
  type KeyAvailabilityStatus,
  type KeyringSecretBackend,
  type KeySlotsFile,
  type KeyUnavailableErrorOptions,
  type KeyUnavailableReason,
  type RecoveryKeySlot,
  type ScryptParams,
  type SetAsideSealedFile,
  type Slip39KeySlot,
} from "./cryptoPrimitives.ts";
import { assertDataDirWritable, isDataDirFrozen } from "./dataDirFreeze.ts";
import {
  renameReplacing,
  renameReplacingSync,
  syncFolder,
  syncFolderSync,
  tempPathBeside,
  writeFileDurably,
  writeFlushedFile,
  writeFlushedFileSync,
} from "./durableFile.ts";
import type { Memory } from "./memory.ts";
import { searchableText, tokenize } from "./memoryText.ts";
import { meansNoHardLinks, openNoFollowSync } from "./noFollowOpen.ts";
import { isInside } from "./pathHelpers.ts";
import {
  applyExtraColumns,
  metaText,
  readMetaDuringMigration,
  SEALED_CONTEXT,
  snapshotExtraColumns,
  tryReadMetaDuringMigration,
  type ExtraColumnsSnapshot,
} from "./sealedColumns.ts";
import { noteBeforeFirstSealedWrite } from "./sealedSince.ts";
import {
  resolveLocalSecretBackend,
  type LocalSecretBackendResolution,
} from "./secrets.ts";
import type { HerStore } from "./store.ts";
import {
  ACCEPT_LEFTOVER_OWNER_RULES_ENV,
  ACCEPT_UNSEALED_ROWS_ENV,
  acceptLeftoverOwnerRulesFromEnv,
  acceptUnsealedRowsFromEnv,
  createEncryptedPreMigrationBackup,
  createSqlitePreMigrationBackupSync,
  factMetaIsActive,
  getHerStoreOpener,
  hasSealedRowsMarker,
  hasUnsealedDataInDatabase,
  herDbHoldsUnsealedRowsSync,
  isOlderSealedHerDbSync,
  isPlainHerDb,
  listPreMigrationBackups,
  listUnsealedTablesInDatabase,
  migrateStorePlaintextToSealedSync,
  probeSqliteMigrationNeedSync,
  purgePreMigrationBackups,
  sealingWouldChangeRows,
  sealStoreRowsInTransaction,
  storeMayNeedSealing,
  UnsealedFileRefusedError,
  UnsealedRowsRefusedError,
} from "./storeMigration.ts";

// Preserve 100% of existing public exports from encryptedStore.ts
export {
  ACCEPT_LEFTOVER_OWNER_RULES_ENV,
  ACCEPT_UNSEALED_ROWS_ENV,
  acceptLeftoverOwnerRulesFromEnv,
  acceptUnsealedRowsFromEnv,
  CRASH_AT_ENV,
  createEncryptedPreMigrationBackup,
  createSqlitePreMigrationBackupSync,
  detectExistingCiphertextSync,
  formatRecoveryKey,
  getScryptInvocationCount,
  hasActiveSlip39KeySlot,
  hasPassphraseKeySlot,
  hasSealedRowsMarker,
  hasUnsealedDataInDatabase,
  herDbHoldsUnsealedRowsSync,
  isOlderSealedHerDbSync,
  isPlainHerDb,
  isSelfCheckedSealedFile,
  KEY_SLOTS_FILE,
  KEY_UPGRADE_LOCK_FILE,
  keySlotsStateFor,
  KeyUnavailableError,
  listPreMigrationBackups,
  listUnsealedTablesInDatabase,
  migrateStorePlaintextToSealedSync,
  NON_ESSENTIAL_RECOVERABLE_SEALED_FILES,
  noPassphraseMessage,
  openRecoveryKeySlot,
  openSlip39KeySlot,
  parseRecoveryKey,
  PAUSE_AT_ENV,
  probeSqliteMigrationNeedSync,
  processIsAlive,
  purgePreMigrationBackups,
  QUARANTINE_DIR_NAME,
  readFileNoFollow,
  readFileNoFollowSync,
  RECOVERY_ENVELOPE_FILE,
  RECOVERY_ENVELOPE_MAGIC,
  RECOVERY_KEY_PENDING_NOTICE,
  recoveryPassphraseOpens,
  SealedFieldRejectedError,
  sealingWouldChangeRows,
  sealRecoveryEnvelopePayload,
  sealStoreRowsInTransaction,
  SELF_CHECKED_SEALED_FILES,
  selfCheckedFileNotice,
  storeMayNeedSealing,
  turnFieldContext,
  UnsealedFileRefusedError,
  UnsealedRowsRefusedError,
  unsealRecoveryEnvelopePayload,
  whatAPassphraseOpens,
  withExclusiveLockFile,
  type EncryptedEnvelope,
  type EncryptedStoreOptions,
  type ExclusiveLockFileOptions,
  type KeyAvailabilityStatus,
  type KeyringSecretBackend,
  type KeyUnavailableErrorOptions,
  type KeyUnavailableReason,
  type ScryptParams,
  type SetAsideSealedFile,
  type Slip39KeySlot,
};


/**
 * Writes `bytes` to `targetPath` only if nothing is there yet; returns false when something
 * is. The bytes go to a temporary file (mode 0600), flushed to the disk, that is hard-linked
 * into place: `link()` refuses an existing target, and the file appears complete or not at
 * all. The folder is flushed once it is there, so it stays there.
 */
function createPrivateFileExclusiveSync(dir: string, targetPath: string, bytes: Buffer): boolean {
  assertDataDirWritable(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlinkSync(targetPath);
  const tmpPath = tempPathBeside(targetPath);
  try {
    writeFlushedFileSync(tmpPath, bytes);
    try {
      linkSync(tmpPath, targetPath);
      syncFolderSync(dir);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (!meansNoHardLinks(error)) throw error;
    }
    // No hard links on this filesystem: the whole file is renamed into place, which shows it
    // complete or not at all, but would replace one already there. So only the one maker
    // holding `<name>.creating` puts it there, and only if there is none yet.
    return renameIntoPlaceOnceSync(tmpPath, targetPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

/**
 * A `.creating` lock this old with nothing at its name was left by a maker that stopped: one
 * that holds it does so only for a look and a rename. Taken over sooner, after
 * `CREATING_LOCK_GONE_MS`, when the maker it names is gone; a maker in another sandbox looks
 * gone, so that much time is asked for even then.
 */
const CREATING_LOCK_STALE_MS = 60 * 1000;
const CREATING_LOCK_GONE_MS = 2 * 1000;
const CREATING_LOCK_POLL_MS = 20;

/** Blocks this thread for `ms` (a maker holds its `.creating` lock only for a rename). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The `{pid, token}` a `.creating` lock holds, or null when it cannot be read (yet). */
function creatingLockHolder(lockPath: string): { pid: number; token: string } | null {
  try {
    const parsed: unknown = JSON.parse(readFileNoFollowSync(lockPath).toString("utf8"));
    if (
      isRecord(parsed) &&
      typeof parsed["pid"] === "number" &&
      typeof parsed["token"] === "string"
    ) {
      return { pid: parsed["pid"], token: parsed["token"] };
    }
  } catch {
    // Gone, or being written this moment.
  }
  return null;
}

/**
 * Removes the `.creating` lock judged abandoned (`held`, holding `holder`), and no other: it is
 * moved aside first and looked at there, since another maker may have taken it over since.
 * One moved by mistake is put back (a lock taken in that moment then loses to it, and its
 * maker looks again before it puts anything in place).
 */
function takeOverCreatingLock(
  lockPath: string,
  held: Stats,
  holder: { token: string } | null,
): void {
  const aside = `${lockPath}.${randomBytes(8).toString("hex")}.stale`;
  try {
    renameSync(lockPath, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const moved = lstatSync(aside, { throwIfNoEntry: false });
  const same =
    moved !== undefined &&
    (holder !== null
      ? creatingLockHolder(aside)?.token === holder.token
      : moved.ino === held.ino && moved.mtimeMs === held.mtimeMs && moved.size === held.size);
  if (same) rmSync(aside, { force: true });
  else renameSync(aside, lockPath);
}

/**
 * Renames the complete file `tmpPath` to `targetPath` unless something is there already;
 * returns whether it did. Done holding `<target>.creating` (made with O_EXCL, holding a
 * process number and a random token), so of two makers at once only one renames and the
 * other finds its file; the one holding it looks again that the lock is still its own just
 * before it renames. A crash while it is held leaves that lock and never part of a file: the
 * next maker takes it over (see `CREATING_LOCK_STALE_MS`).
 */
function renameIntoPlaceOnceSync(tmpPath: string, targetPath: string): boolean {
  const lockPath = `${targetPath}.creating`;
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + 2 * CREATING_LOCK_STALE_MS;
  for (;;) {
    // Another maker's file is whole at the name once it is there.
    if (lstatSync(targetPath, { throwIfNoEntry: false })) return false;
    let fd: number | null = null;
    try {
      fd = openNoFollowSync(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (fd !== null) {
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
      } finally {
        closeSync(fd);
      }
      const stillOurs = (): boolean => creatingLockHolder(lockPath)?.token === token;
      try {
        if (stillOurs() && !lstatSync(targetPath, { throwIfNoEntry: false })) {
          // The same rename (nothing is at the name), tried again while Windows refuses it for
          // a moment because something has the new file open (a virus scan of it, say).
          renameReplacingSync(tmpPath, targetPath);
          syncFolderSync(dirname(targetPath));
          return true;
        }
      } finally {
        if (stillOurs()) rmSync(lockPath, { force: true });
      }
      // Taken over while this one held it: looked at again from the start.
      continue;
    }
    const held = lstatSync(lockPath, { throwIfNoEntry: false });
    if (!held) continue;
    if (!held.isFile()) {
      throw new Error(`Refused non-regular lock file "${basename(lockPath)}".`);
    }
    const holder = creatingLockHolder(lockPath);
    const age = Date.now() - held.mtimeMs;
    if (
      age > CREATING_LOCK_STALE_MS ||
      (age > CREATING_LOCK_GONE_MS && holder !== null && !processIsAlive(holder.pid))
    ) {
      takeOverCreatingLock(lockPath, held, holder);
      continue;
    }
    if (Date.now() > deadline) {
      throw Object.assign(
        new Error(
          `Another Astra Navi process is making "${basename(targetPath)}" and has not finished. Start again.`,
        ),
        { code: "ECREATINGBUSY" },
      );
    }
    sleepSync(CREATING_LOCK_POLL_MS);
  }
}

interface StoreRotationSnapshot {
  store: HerStore;
  turns: { id: number; said: string; reply: string }[];
  facts: {
    id: string;
    subject: string;
    field: string;
    value: string;
    text: string;
    quarantineReason: string | null;
    active: boolean;
  }[];
  edges: {
    id: string;
    sourceEntity: string;
    relation: string;
    targetEntity: string;
    namespace: string;
  }[];
  ownerRules: { id: string; text: string }[];
  episodes: { id: number; at: string; activeApp: string; summary: string }[];
  episodeContexts: {
    episodeId: number;
    windowTitle: string;
    fileUri: string;
    calendarEvent: string;
    participantsJson: string;
    transcriptExcerpt: string;
    url: string;
  }[];
  connectorItems: {
    id: string;
    sourceUri: string;
    title: string;
    text: string;
    tagsJson: string;
    metadataJson: string;
  }[];
  screenTimeline: {
    id: number;
    app: string;
    title: string;
    url: string;
    path: string;
  }[];
  actions: { id: number; detail: string }[];
  /** Columns sealed in `sealedColumns.ts` (episode apps, action tools, orders, games, vectors). */
  extra?: ExtraColumnsSnapshot;
}

/**
 * Authenticated AES-256-GCM at-rest store for Astra Navi memory, conversations,
 * and backups. Every record is sealed under one random data key (`hkdfSync` per record).
 * The data key lives in the OS keyring, or is wrapped by the user's passphrase in
 * `key-slots.json` (one `scryptSync` per process), and is also wrapped by a recovery key
 * that is shown to the user once. Fails closed without creating sibling plaintext key files.
 */
export class EncryptedStore {
  readonly dataDir: string;
  readonly secretBackendResolution: LocalSecretBackendResolution;
  /** Whether this store has written a sealed file yet (`beforeSealedWrite`). */
  private wroteSealedFile = false;
  /** Non-essential sealed files that failed to open while essential files verified the key. */
  private readonly damagedNonEssentialFiles = new Set<string>();

  private passphrase: string | null = null;
  private rawMasterKey: Buffer | null = null;
  private readonly keyFileName: string;
  private readonly keyring?: KeyringSecretBackend;
  private readonly hasExplicitSecretBackendProbe: boolean;
  private readonly scryptCache = new Map<string, Buffer>();
  private readonly attachedStores = new Set<HerStore>();
  private blindKeyCache: Buffer | null = null;
  private fieldSalt: Buffer | null = null;
  /**
   * Passphrase stores from before key slots (and portable `.anprof` staging) seal every
   * envelope with its own scrypt salt. Set once that has been established for this dataDir.
   */
  private legacyPassphrase = false;
  /** `undefined` until read; `null` when the data dir has no key slots. */
  private keySlotsCache: KeySlotsFile | null | undefined = undefined;
  /** The recovery key this process created and has not yet seen acknowledged. Memory only. */
  private pendingRecoverySecret: Buffer | null = null;
  /**
   * While a key change is unfinished (`keyChange` in the key slots): the data key it changes
   * from, which opens what is not re-sealed yet. Everything new is sealed with the new key.
   */
  private previousMasterKey: Buffer | null = null;
  /** Whether the key in hand has been looked at against an unfinished key change. */
  private keyChangeLooked = false;
  /** Made with the data key itself (a recovery, a staging copy): there is nowhere to read it again. */
  private readonly keyHandedIn: boolean;

  constructor(options: EncryptedStoreOptions) {
    if (!options.dataDir || typeof options.dataDir !== "string" || options.dataDir.trim() === "") {
      throw new Error("EncryptedStore requires a non-empty dataDir.");
    }
    this.dataDir = resolve(options.dataDir);

    if (options.passphrase !== undefined) {
      if (typeof options.passphrase !== "string" || options.passphrase.trim().length === 0) {
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles: detectExistingCiphertextSync(this.dataDir),
          message: "EncryptedStore passphrase cannot be empty or whitespace-only.",
        });
      }
      this.passphrase = options.passphrase;
    }

    if (options.key !== undefined) {
      if (options.key.length !== KEY_LENGTH) {
        throw new Error(`EncryptedStore key must be exactly ${KEY_LENGTH} bytes.`);
      }
      this.rawMasterKey = Buffer.from(options.key);
    }
    this.keyHandedIn = options.key !== undefined;

    this.keyFileName = validateRelativeName(options.keyFileName ?? DEFAULT_KEY_SLOT);
    this.keyring = options.keyring;
    this.hasExplicitSecretBackendProbe = options.secretBackend !== undefined;
    this.secretBackendResolution = resolveLocalSecretBackend(
      options.secretBackend ?? {
        platform: process.platform,
        safeStorageAvailable: Boolean(options.keyring),
        hasSecretService: Boolean(options.keyring),
      },
    );
  }

  /** Path-bound keyring id used before key slots existed; still looked up for old stores. */
  private legacyKeyringId(): string {
    return `astranavi:${this.dataDir}:${this.keyFileName}`;
  }

  private storeKeyringId(storeId: string): string {
    return `astranavi:store:${storeId}:${this.keyFileName}`;
  }

  /**
   * The keyring id follows the data dir's random store id, so a data dir that is moved or
   * restored to another path on the same machine still finds its key.
   */
  private keyringId(): string {
    const slots = this.peekKeySlots();
    return slots ? this.storeKeyringId(slots.storeId) : this.legacyKeyringId();
  }

  getKeyringId(): string {
    return this.keyringId();
  }

  private peekKeySlots(fresh = false): KeySlotsFile | null {
    if (fresh || this.keySlotsCache === undefined) {
      this.keySlotsCache = readKeySlotsSync(this.dataDir);
    }
    return this.keySlotsCache;
  }

  private writeKeySlots(slots: KeySlotsFile): void {
    assertNoSymlinkFilesInDataDir(this.dataDir);
    writeAtomicPrivateFileSync(
      this.dataDir,
      join(this.dataDir, KEY_SLOTS_FILE),
      encodeKeySlots(slots),
    );
    this.keySlotsCache = slots;
  }

  /**
   * Creates the key slots file only if there is none yet (first run). Returns false when
   * another process created it first, so the caller adopts that one instead of sealing data
   * under a key whose slots were replaced.
   */
  private createKeySlotsExclusive(slots: KeySlotsFile): boolean {
    assertDataDirWritable(this.dataDir);
    assertNoSymlinkFilesInDataDir(this.dataDir);
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const target = join(this.dataDir, KEY_SLOTS_FILE);
    const bytes = encodeKeySlots(slots);
    const tmpPath = tempPathBeside(target);
    // On the disk before it has a name: the slots appear whole, or not at all, even after a
    // power cut (the folder is flushed once they are there).
    writeFlushedFileSync(tmpPath, bytes);
    try {
      // link() refuses an existing target, and the file appears complete or not at all.
      linkSync(tmpPath, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (!meansNoHardLinks(error)) throw error;
      // No hard links on this filesystem: exclusive create of the file itself, flushed.
      try {
        writeFlushedFileSync(target, bytes);
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw fallbackError;
      }
    } finally {
      rmSync(tmpPath, { force: true });
    }
    syncFolderSync(this.dataDir);
    this.keySlotsCache = slots;
    return true;
  }

  /**
   * Given the data key found (in the keyring, behind a slot, or handed in), returns the key to
   * seal with. While a key change is unfinished, that is the new key whichever of the two was
   * found, and the old one is kept to open what is not re-sealed yet (`previousMasterKey`).
   * A key that is neither of the change's comes back as it is, for the caller to judge.
   */
  private adoptUnfinishedKeyChange(found: Buffer): Buffer {
    this.keyChangeLooked = true;
    this.previousMasterKey = null;
    let slots: KeySlotsFile | null;
    try {
      slots = this.peekKeySlots();
    } catch (error) {
      // A key handed in is used as it is when the slots cannot be read (a recovery from a
      // damaged key-slots.json); a key found through the slots has read them already.
      if (this.keyHandedIn) return found;
      throw error;
    }
    const change = slots?.keyChange;
    if (!slots || !change || slots.keyCheck === undefined) return found;
    const isOld = keyMatchesCheckValue(found, slots.keyCheck, slots.storeId);
    const isNew = keyMatchesCheckValue(found, change.nextKeyCheck, slots.storeId);
    if (!isOld && !isNew) return found;
    let other: Buffer;
    try {
      other = isOld
        ? unwrapKeySlot(change.next, "next-key", slots.storeId, found)
        : unwrapKeySlot(change.previous, "previous-key", slots.storeId, found);
    } catch (error) {
      throw new Error(
        `The unfinished key change recorded in ${KEY_SLOTS_FILE} of "${this.dataDir}" is damaged: the key found does not open the other one. Nothing was changed.`,
        { cause: error },
      );
    }
    const otherCheck = isOld ? change.nextKeyCheck : slots.keyCheck;
    if (!keyMatchesCheckValue(other, otherCheck, slots.storeId)) {
      throw new Error(
        `The unfinished key change recorded in ${KEY_SLOTS_FILE} of "${this.dataDir}" is damaged: its two keys do not match their checks. Nothing was changed.`,
      );
    }
    this.previousMasterKey = isOld ? Buffer.from(found) : other;
    return isOld ? other : Buffer.from(found);
  }

  /**
   * The data key the passphrase and recovery slots wrap: while a key change is unfinished, the
   * old one (its journal opens the new one from it), otherwise the one in hand.
   */
  private slotsKey(): Buffer | null {
    return this.previousMasterKey ?? this.rawMasterKey;
  }

  /** Whether a key change was cut short and is not finished yet. */
  hasUnfinishedKeyChange(): boolean {
    try {
      return this.peekKeySlots(true)?.keyChange !== undefined;
    } catch {
      return false;
    }
  }

  private lookupKeyringSecret(keyring: KeyringSecretBackend): {
    secret: Buffer | null;
    viaLegacyId: boolean;
  } {
    const slots = this.peekKeySlots();
    if (slots) {
      const byStore = keyring.getSecret(this.storeKeyringId(slots.storeId));
      if (byStore && byStore.length === KEY_LENGTH) return { secret: byStore, viaLegacyId: false };
    }
    const legacy = keyring.getSecret(this.legacyKeyringId());
    if (legacy && legacy.length === KEY_LENGTH) return { secret: legacy, viaLegacyId: true };
    return { secret: null, viaLegacyId: false };
  }

  /** Fresh key slots for `master`, keeping the store id, with a new unacknowledged recovery slot. */
  private freshKeySlots(
    master: Buffer,
    storeId: string,
    passphrase: string | null,
  ): { slots: KeySlotsFile; recoverySecret: Buffer } {
    const recoverySecret = randomBytes(KEY_LENGTH);
    const slots: KeySlotsFile = {
      magic: KEY_SLOTS_MAGIC,
      version: 1,
      storeId,
      keyCheck: keyCheckFor(master, storeId),
      ...(passphrase !== null
        ? { passphrase: wrapKeySlot(master, "passphrase", storeId, passphrase) }
        : {}),
      recovery: {
        ...wrapKeySlot(master, "recovery", storeId, recoverySecret),
        acknowledged: false,
      },
    };
    return { slots, recoverySecret };
  }

  /**
   * After the data key was obtained from the OS keyring: gives an old store a location-free
   * store id, and replaces key slots that belong to an earlier key. Best effort: the store is
   * already unlocked, and the old keyring id keeps working if this cannot be written.
   */
  private reconcileKeySlotsForKeyring(master: Buffer, viaLegacyId: boolean): void {
    // Mid key change the slots hold both keys; finishing the change writes them anew.
    if (this.previousMasterKey !== null) return;
    try {
      const slots = this.peekKeySlots();
      if (slots && keyMatchesCheck(master, slots) && slots.keyCheck !== undefined) {
        if (!slots.recovery) {
          const recoverySecret = randomBytes(KEY_LENGTH);
          this.writeKeySlots({
            ...slots,
            recovery: {
              ...wrapKeySlot(master, "recovery", slots.storeId, recoverySecret),
              acknowledged: false,
            },
          });
          this.pendingRecoverySecret = recoverySecret;
        }
      } else {
        const { slots: next, recoverySecret } = this.freshKeySlots(
          master,
          slots?.storeId ?? newStoreId(),
          null,
        );
        this.writeKeySlots(next);
        this.pendingRecoverySecret = recoverySecret;
      }
      if (viaLegacyId && this.keyring) {
        const current = this.peekKeySlots();
        if (current)
          this.keyring.setSecret(this.storeKeyringId(current.storeId), Buffer.from(master));
      }
    } catch (error) {
      console.warn("[encrypted-store] could not update key slots:", error);
    }
  }

  private unlockWithPassphrase(passphrase: string): {
    mode: "scrypt" | "hkdf";
    secret: string | Buffer;
  } {
    if (this.legacyPassphrase) return { mode: "scrypt", secret: passphrase };
    const slots = this.peekKeySlots();
    let master: Buffer | null = null;
    if (slots?.passphrase) {
      try {
        master = unwrapKeySlot(slots.passphrase, "passphrase", slots.storeId, passphrase);
      } catch (error) {
        const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
        // Stale only when "Start fresh" moved the data they open aside with a copy of them,
        // and nothing is encrypted here since: a mistyped passphrase never replaces them.
        if (existingCiphertextFiles.length > 0 || !keySlotsWereQuarantined(this.dataDir)) {
          throw new KeyUnavailableError({
            reason: "passphrase_required",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            message: `The passphrase does not unlock the encrypted data in "${this.dataDir}". Check ASTRA_NAVI_PASSPHRASE, or recover with your ANRK1 recovery key.`,
            cause: error,
          });
        }
        console.warn(
          `[encrypted-store] the data in "${this.dataDir}" was moved aside by "Start fresh" (its key slots went with it): setting up a new key for this passphrase.`,
        );
      }
    }
    if (slots && master === null && !slots.passphrase && slots.keyCheck !== undefined) {
      master = this.unlockKeyringDataWithPassphrase(passphrase, slots);
    }
    if (slots && master !== null) {
      this.rawMasterKey = this.adoptUnfinishedKeyChange(master);
      if (!slots.recovery && this.previousMasterKey === null) {
        try {
          const recoverySecret = randomBytes(KEY_LENGTH);
          this.writeKeySlots({
            ...slots,
            recovery: {
              ...wrapKeySlot(master, "recovery", slots.storeId, recoverySecret),
              acknowledged: false,
            },
          });
          this.pendingRecoverySecret = recoverySecret;
        } catch (error) {
          console.warn("[encrypted-store] could not create a recovery key slot:", error);
        }
      }
      // The key to seal with: mid key change, the new one, whichever the slot opened.
      return { mode: "hkdf", secret: this.rawMasterKey };
    }

    if (detectExistingCiphertextSync(this.dataDir).length > 0) {
      // Sealed before key slots existed: readable with per-envelope scrypt until
      // `upgradeLegacyKeyMaterial()` re-seals it under a wrapped data key.
      this.legacyPassphrase = true;
      return { mode: "scrypt", secret: passphrase };
    }

    assertNoSymlinkFilesInDataDir(this.dataDir);
    const generated = randomBytes(KEY_LENGTH);
    const { slots: next, recoverySecret } = this.freshKeySlots(
      generated,
      slots?.storeId ?? newStoreId(),
      passphrase,
    );
    if (slots) {
      this.writeKeySlots(next);
    } else if (!this.createKeySlotsExclusive(next)) {
      // Another process set this data dir up first: use its key.
      this.keySlotsCache = undefined;
      return this.unlockWithPassphrase(passphrase);
    }
    this.pendingRecoverySecret = recoverySecret;
    this.rawMasterKey = generated;
    return { mode: "hkdf", secret: generated };
  }

  /**
   * A passphrase given for data whose key slots hold no passphrase slot: its key is kept by the
   * OS keyring and the recovery key. The passphrase opens it when it is the recovery passphrase
   * set for it in Settings (`recovery-envelope.json`). Otherwise this says plainly that the data
   * has no passphrase, and tries nothing else. Null only when "Start fresh" moved the data these
   * slots open away with a copy of them (the passphrase then sets up a new key, as it would in a
   * new folder).
   */
  private unlockKeyringDataWithPassphrase(passphrase: string, slots: KeySlotsFile): Buffer | null {
    const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
    let envelope: string | null = null;
    try {
      envelope = readFileNoFollowSync(join(this.dataDir, RECOVERY_ENVELOPE_FILE)).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (envelope !== null) {
      let key: Buffer;
      try {
        key = unsealRecoveryEnvelopePayload(envelope, passphrase);
      } catch (error) {
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          message: `ASTRA_NAVI_PASSPHRASE does not open the data in "${this.dataDir}": the data has no passphrase of its own (its key is kept by the OS keyring), and this is not its recovery passphrase. Check it, unset it to open the data with the OS keyring, or use your recovery key: astra recovery-key use. Nothing was changed.`,
          cause: error,
        });
      }
      const change = slots.keyChange;
      if (
        !keyMatchesCheck(key, slots) &&
        !(change && keyMatchesCheckValue(key, change.nextKeyCheck, slots.storeId))
      ) {
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          message: `The recovery passphrase file in "${this.dataDir}" opens a key that is not this data's. Unset ASTRA_NAVI_PASSPHRASE to open the data with the OS keyring, or use your recovery key: astra recovery-key use. Nothing was changed.`,
        });
      }
      return key;
    }
    if (existingCiphertextFiles.length === 0 && keySlotsWereQuarantined(this.dataDir)) return null;
    throw new KeyUnavailableError({
      reason: "passphrase_required",
      dataDir: this.dataDir,
      existingCiphertextFiles,
      message: noPassphraseMessage(this.dataDir),
    });
  }

  private wrapKeyringError(error: unknown, existingCiphertextFiles: readonly string[]): KeyUnavailableError {
    if (error instanceof KeyUnavailableError) {
      return new KeyUnavailableError({
        reason: error.reason,
        dataDir: this.dataDir,
        existingCiphertextFiles,
        recoverySupported: error.recoverySupported,
        message: error.message,
        cause: error,
      });
    }
    return new KeyUnavailableError({
      reason: "keyring_locked",
      dataDir: this.dataDir,
      existingCiphertextFiles,
      cause: error,
    });
  }

  private ensureKeyMaterial(): { mode: "scrypt" | "hkdf"; secret: string | Buffer } {
    if (this.rawMasterKey !== null) {
      // A key handed in (a recovery, a staging copy) may be either key of a change cut short.
      if (!this.keyChangeLooked)
        this.rawMasterKey = this.adoptUnfinishedKeyChange(this.rawMasterKey);
      return { mode: "hkdf", secret: this.rawMasterKey };
    }
    if (this.passphrase !== null) {
      return this.unlockWithPassphrase(this.passphrase);
    }

    const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
    if (this.secretBackendResolution.backend === "os-keyring" && this.keyring) {
      let found: { secret: Buffer | null; viaLegacyId: boolean };
      try {
        found = this.lookupKeyringSecret(this.keyring);
      } catch (error) {
        throw this.wrapKeyringError(error, existingCiphertextFiles);
      }

      if (found.secret) {
        this.rawMasterKey = this.adoptUnfinishedKeyChange(Buffer.from(found.secret));
        const slots = this.peekKeySlots();
        // Mid key change, the key found was checked against one of the change's two keys.
        const slotsMatch =
          this.previousMasterKey !== null ||
          (slots?.keyCheck !== undefined && keyMatchesCheck(this.rawMasterKey, slots));
        if (!slotsMatch && existingCiphertextFiles.length > 0) {
          // The slots are about to be rewritten for this key: first prove it opens the data,
          // so a stale keyring entry can never destroy the slots that do.
          try {
            this.verifyExistingCiphertextAccess();
          } catch (error) {
            this.rawMasterKey = null;
            throw new KeyUnavailableError({
              reason: "key_missing_for_existing_ciphertext",
              dataDir: this.dataDir,
              existingCiphertextFiles,
              message: `The key the OS keyring holds for "${this.dataDir}" does not open the encrypted data there, so nothing was changed. ${slots?.passphrase !== undefined ? "Set ASTRA_NAVI_PASSPHRASE to this data's passphrase, or recover" : "Recover"} with your ANRK1 recovery key.`,
              cause: error,
            });
          }
        }
        this.reconcileKeySlotsForKeyring(this.rawMasterKey, found.viaLegacyId);
        return { mode: "hkdf", secret: this.rawMasterKey };
      }

      if (existingCiphertextFiles.length > 0) {
        if (this.peekKeySlots()?.passphrase !== undefined) {
          throw new KeyUnavailableError({
            reason: "key_missing_for_existing_ciphertext",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            message: `The encrypted data in "${this.dataDir}" is protected by a passphrase. Set ASTRA_NAVI_PASSPHRASE to that passphrase and start again, or recover with your ANRK1 recovery key.`,
          });
        }
        throw new KeyUnavailableError({
          reason: "key_missing_for_existing_ciphertext",
          dataDir: this.dataDir,
          existingCiphertextFiles,
        });
      }

      assertNoSymlinkFilesInDataDir(this.dataDir);
      const generated = randomBytes(KEY_LENGTH);
      const slotsLookedUp = this.keySlotsCache ?? null;
      const existingSlots = this.peekKeySlots(true);
      if (slotsLookedUp === null && existingSlots !== null) {
        // Another process set this data dir up since the keyring was checked: use its key.
        return this.ensureKeyMaterial();
      }
      const { slots, recoverySecret } = this.freshKeySlots(
        generated,
        existingSlots?.storeId ?? newStoreId(),
        null,
      );
      try {
        this.keyring.setSecret(this.storeKeyringId(slots.storeId), generated);
      } catch (error) {
        throw this.wrapKeyringError(error, existingCiphertextFiles);
      }
      if (existingSlots) {
        this.writeKeySlots(slots);
      } else if (!this.createKeySlotsExclusive(slots)) {
        // Another process set this data dir up first (its key is in the keyring before its
        // slots are written): use that key.
        this.keySlotsCache = undefined;
        return this.ensureKeyMaterial();
      }
      this.pendingRecoverySecret = recoverySecret;
      this.rawMasterKey = generated;
      return { mode: "hkdf", secret: this.rawMasterKey };
    }

    const reason: KeyUnavailableReason =
      this.hasExplicitSecretBackendProbe || this.keyring !== undefined
        ? "keyring_unavailable"
        : existingCiphertextFiles.length > 0
          ? "key_missing_for_existing_ciphertext"
          : "passphrase_required";
    throw new KeyUnavailableError({
      reason,
      dataDir: this.dataDir,
      existingCiphertextFiles,
    });
  }

  /** Returns non-essential sealed files skipped during startup verification so stores can recover them. */
  getDamagedNonEssentialFiles(): string[] {
    return [...this.damagedNonEssentialFiles].sort();
  }

  /** How many of her sealed files open with the key in hand, and the names of those that do not. */
  private sealedFilesByWhetherTheyOpen(): { opened: number; unopened: string[] } {
    let opened = 0;
    const unopened: string[] = [];
    if (!existsSync(this.dataDir)) return { opened, unopened };
    for (const entry of readdirSync(this.dataDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.endsWith(".tmp") || !entry.name.endsWith(".enc")) continue;
      try {
        const raw = readFileNoFollowSync(join(this.dataDir, entry.name)).toString("utf8");
        if (isSetAsideNoteText(raw)) continue;
        this.unseal(raw, entry.name);
        opened += 1;
      } catch {
        unopened.push(entry.name);
      }
    }
    return { opened, unopened: unopened.sort() };
  }

  /** What is said when the key is right and something sealed with it no longer opens. */
  private damagedSealedFileError(unopened: readonly string[], cause: unknown): Error {
    const which = unopened.length > 0 ? unopened.join(", ") : "a sealed row of her.db";
    return new Error(
      `Encrypted data in "${this.dataDir}" is damaged: ${which} does not open with the key that opens the rest. Nothing was changed.`,
      { cause },
    );
  }

  /**
   * Opens `raw`, the file `name` of her data folder, to check her key. One that is not an
   * envelope at all (a readable file, another program's) is refused by its name alone, never
   * its path; one that is an envelope and does not open is left to the caller to judge (the
   * wrong key, or a damaged file).
   */
  private unsealToCheck(raw: string, name: string): void {
    try {
      this.unseal(raw, name);
    } catch (error) {
      if (isCipherAuthFailure(error)) throw error;
      const reason = error instanceof Error ? error.message.replace(/\.$/, "") : String(error);
      throw new Error(
        `"${name}" in her data folder does not open as one of her sealed files (${reason}). If it is not one of hers, move it out of the folder and try again. Nothing was changed.`,
        { cause: error },
      );
    }
  }

  private verifyExistingCiphertextAccess(): void {
    if (!existsSync(this.dataDir)) return;
    assertNoSymlinkFilesInDataDir(this.dataDir);

    const entries = readdirSync(this.dataDir, { withFileTypes: true });
    const selfChecked: string[] = [];
    const nonEssential: string[] = [];
    let verified = 0;
    this.damagedNonEssentialFiles.clear();
    for (const entry of entries) {
      if (entry.name.endsWith(".tmp")) continue;
      const quarantinedMatch = /^(.+\.enc)\.unopened-[0-9a-f]{16}$/.exec(entry.name);
      if (quarantinedMatch) {
        const baseName = quarantinedMatch[1] ?? "";
        if (NON_ESSENTIAL_RECOVERABLE_SEALED_FILES.has(baseName)) {
          this.damagedNonEssentialFiles.add(baseName);
        }
        continue;
      }
      if (!entry.name.endsWith(".enc")) continue;
      if (isSelfCheckedSealedFile(entry.name)) {
        selfChecked.push(entry.name);
        continue;
      }
      if (NON_ESSENTIAL_RECOVERABLE_SEALED_FILES.has(entry.name)) {
        nonEssential.push(entry.name);
        continue;
      }
      const targetPath = join(this.dataDir, entry.name);
      const raw = readFileNoFollowSync(targetPath).toString("utf8");
      this.unsealToCheck(raw, entry.name);
      verified += 1;
    }
    if (verified > 0) {
      for (const name of nonEssential) {
        const srcPath = join(this.dataDir, name);
        const raw = readFileNoFollowSync(srcPath).toString("utf8");
        if (isSetAsideNoteText(raw)) continue;
        try {
          this.unseal(raw, name);
        } catch {
          this.damagedNonEssentialFiles.add(name);
          const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
          const asideName = `${name}.unopened-${digest}`;
          const asidePath = join(this.dataDir, asideName);
          try {
            if (existsSync(asidePath)) rmSync(asidePath, { force: true });
            renameSync(srcPath, asidePath);
            console.warn(
              `[encryptedStore] non-essential sealed file "${name}" could not be opened; quarantined as "${asideName}" so startup can recover cleanly.`,
            );
          } catch (quarantineError) {
            console.warn(
              `[encryptedStore] non-essential sealed file "${name}" could not be opened and could not be quarantined:`,
              quarantineError instanceof Error ? quarantineError.message : quarantineError,
            );
          }
        }
      }
    }
    // A damaged one of these is not taken for the wrong key once her own files have opened
    // with it: its owner refuses just that feature and says how to reset it. Alone, they are
    // all there is to tell the key by, so they are checked like any other.
    if (verified === 0) {
      for (const name of [...selfChecked, ...nonEssential]) {
        const raw = readFileNoFollowSync(join(this.dataDir, name)).toString("utf8");
        // The note a key change left in a set-aside file's place was sealed with no key.
        if (isSetAsideNoteText(raw)) continue;
        this.unsealToCheck(raw, name);
      }
    }

    const dbPath = join(this.dataDir, "her.db");
    if (!existsSync(dbPath)) return;

    const verifiedPrefixes = new Set<string>();
    const walPath = `${dbPath}-wal`;
    let decrypting = false;
    const probe = withSqliteProbeHandle(dbPath, (db) => {
      const tables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as { name?: unknown }[]
        )
          .map((row) => (typeof row.name === "string" ? row.name : ""))
          .filter(Boolean),
      );

      if (tables.has("turns")) {
        const row = db
          .prepare(
            "SELECT id, said, reply FROM turns WHERE said LIKE 'enc:v1:%' OR reply LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as { id: number; said: string; reply: string } | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.said === "string" && this.isSealedField(row.said)) {
            this.unsealTurnFieldForMigration(row.said, row.id, "said");
          }
          if (typeof row.reply === "string" && this.isSealedField(row.reply)) {
            this.unsealTurnFieldForMigration(row.reply, row.id, "reply");
          }
          decrypting = false;
          verifiedPrefixes.add("turn");
        }
      }

      if (tables.has("memory_facts")) {
        const row = db
          .prepare(
            "SELECT id, subject, field, value, text, quarantine_reason FROM memory_facts WHERE text LIKE 'enc:v1:%' OR subject LIKE 'enc:v1:%' OR field LIKE 'enc:v1:%' OR value LIKE 'enc:v1:%' OR quarantine_reason LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              subject: string;
              field: string;
              value: string;
              text: string;
              quarantine_reason: string | null;
            }
          | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.text === "string" && this.isSealedField(row.text)) {
            this.unsealField(row.text, `fact:${row.id}:text`);
          }
          if (typeof row.subject === "string" && this.isSealedField(row.subject)) {
            this.unsealField(row.subject, `fact:${row.id}:subject`);
          }
          if (typeof row.field === "string" && this.isSealedField(row.field)) {
            this.unsealField(row.field, `fact:${row.id}:field`);
          }
          if (typeof row.value === "string" && this.isSealedField(row.value)) {
            this.unsealField(row.value, `fact:${row.id}:value`);
          }
          if (typeof row.quarantine_reason === "string" && this.isSealedField(row.quarantine_reason)) {
            this.unsealField(row.quarantine_reason, `fact:${row.id}:quarantine_reason`);
          }
          decrypting = false;
          verifiedPrefixes.add("fact");
        }
      }

      if (tables.has("memory_edges")) {
        const row = db
          .prepare(
            "SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges WHERE source_entity LIKE 'enc:v1:%' OR relation LIKE 'enc:v1:%' OR target_entity LIKE 'enc:v1:%' OR namespace LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              source_entity: string;
              relation: string;
              target_entity: string;
              namespace: string;
            }
          | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.source_entity === "string" && this.isSealedField(row.source_entity)) {
            this.unsealField(row.source_entity, `edge:${row.id}:source`);
          }
          if (typeof row.relation === "string" && this.isSealedField(row.relation)) {
            this.unsealField(row.relation, `edge:${row.id}:relation`);
          }
          if (typeof row.target_entity === "string" && this.isSealedField(row.target_entity)) {
            this.unsealField(row.target_entity, `edge:${row.id}:target`);
          }
          if (typeof row.namespace === "string" && this.isSealedField(row.namespace)) {
            this.unsealField(row.namespace, `edge:${row.id}:namespace`);
          }
          decrypting = false;
          verifiedPrefixes.add("edge");
        }
      }

      if (tables.has("owner_rules")) {
        const row = db
          .prepare("SELECT id, text FROM owner_rules WHERE text LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: string; text: string } | undefined;
        if (row && typeof row.text === "string" && this.isSealedField(row.text)) {
          decrypting = true;
          this.unsealField(row.text, `owner_rule:${row.id}:text`);
          decrypting = false;
          verifiedPrefixes.add("owner_rule");
        }
      }

      if (tables.has("episodes")) {
        const row = db
          .prepare("SELECT id, summary FROM episodes WHERE summary LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: number; summary: string } | undefined;
        if (row && typeof row.summary === "string" && this.isSealedField(row.summary)) {
          decrypting = true;
          this.unsealField(row.summary, `ep:${row.id}:summary`);
          decrypting = false;
          verifiedPrefixes.add("ep_summary");
        }
      }

      if (tables.has("episode_contexts")) {
        const row = db
          .prepare(
            "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts WHERE window_title LIKE 'enc:v1:%' OR file_uri LIKE 'enc:v1:%' OR calendar_event LIKE 'enc:v1:%' OR participants_json LIKE 'enc:v1:%' OR transcript_excerpt LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              episode_id: number;
              window_title: string;
              file_uri: string;
              calendar_event: string;
              participants_json: string;
              transcript_excerpt: string;
              url: string;
            }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.window_title, `ep:${row.episode_id}:window_title`],
            [row.file_uri, `ep:${row.episode_id}:file_uri`],
            [row.calendar_event, `ep:${row.episode_id}:calendar_event`],
            [row.participants_json, `ep:${row.episode_id}:participants`],
            [row.transcript_excerpt, `ep:${row.episode_id}:transcript`],
            [row.url, `ep:${row.episode_id}:url`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("ep_ctx");
        }
      }

      if (tables.has("connector_items")) {
        const row = db
          .prepare(
            "SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items WHERE source_uri LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR text LIKE 'enc:v1:%' OR tags_json LIKE 'enc:v1:%' OR metadata_json LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              source_uri: string;
              title: string;
              text: string;
              tags_json: string;
              metadata_json: string;
            }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.source_uri, `conn:${row.id}:source_uri`],
            [row.title, `conn:${row.id}:title`],
            [row.text, `conn:${row.id}:text`],
            [row.tags_json, `conn:${row.id}:tags`],
            [row.metadata_json, `conn:${row.id}:metadata`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("conn");
        }
      }

      if (tables.has("screen_timeline")) {
        const row = db
          .prepare(
            "SELECT id, app, title, url, path FROM screen_timeline WHERE app LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' OR path LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | { id: number; app: string; title: string; url: string; path: string }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.app, `st:${row.id}:app`],
            [row.title, `st:${row.id}:title`],
            [row.url, `st:${row.id}:url`],
            [row.path, `st:${row.id}:path`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("st");
        }
      }

      if (tables.has("actions")) {
        const row = db
          .prepare("SELECT id, detail FROM actions WHERE detail LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: number; detail: string } | undefined;
        if (row && typeof row.detail === "string" && this.isSealedField(row.detail)) {
          decrypting = true;
          this.unsealField(row.detail, `action:${row.id}:detail`);
          decrypting = false;
          verifiedPrefixes.add("action");
        }
      }
    });

    if (!probe.ok && probe.symlinkRefused) {
      throw probe.error;
    }
    if (probe.empty) return;
    if (!probe.ok) {
      if (decrypting || !probe.hadWal) {
        throw probe.error;
      }
    }

    if (probe.hadWal && (!probe.ok || !hasSqliteWalHeader(walPath))) {
      const walEnvelopes = extractSealedEnvelopesFromWal(walPath);
      const latestByPrefix = new Map<string, { rawJson: string; context?: string }>();
      for (const env of walEnvelopes) {
        const prefix = env.context?.split(":")[0] ?? "field";
        latestByPrefix.set(prefix, env);
      }
      let unsealedFromWal = 0;
      for (const [prefix, env] of latestByPrefix.entries()) {
        if (
          (prefix === "turn" && verifiedPrefixes.has("turn")) ||
          (prefix === "fact" && verifiedPrefixes.has("fact")) ||
          (prefix === "edge" && verifiedPrefixes.has("edge")) ||
          (prefix === "owner_rule" && verifiedPrefixes.has("owner_rule")) ||
          (prefix === "action" && verifiedPrefixes.has("action")) ||
          (prefix === "conn" && verifiedPrefixes.has("conn")) ||
          (prefix === "st" && verifiedPrefixes.has("st")) ||
          (prefix === "ep" && verifiedPrefixes.has("ep_summary") && verifiedPrefixes.has("ep_ctx"))
        ) {
          continue;
        }
        this.unseal(env.rawJson, env.context);
        unsealedFromWal += 1;
      }
      if (unsealedFromWal === 0 && walContainsSealedMarker(walPath)) {
        throw new Error(
          `Encrypted WAL data in "${basename(walPath)}" could not be replayed or verified.`,
        );
      }
      if (!probe.ok && walEnvelopes.length === 0) {
        throw probe.error;
      }
    }
  }

  /**
   * Probes key availability and authenticates existing ciphertext (`.enc` envelopes and
   * sealed `her.db` rows) without creating sibling key files or WAL/SHM sidecars.
   */
  verifyKeyAccess(): KeyAvailabilityStatus {
    assertNoSymlinkFilesInDataDir(this.dataDir);
    const material = this.ensureKeyMaterial();
    if (material.mode === "scrypt") {
      this.fieldSalt ??= randomBytes(SALT_LENGTH);
      this.deriveEnvelopeKey("scrypt", this.fieldSalt, "field");
      this.getBlindKey();
      // Sealed with the passphrase itself (before key slots, or just re-sealed under a new
      // passphrase): there is no key slot to tell a wrong passphrase by, so the first file
      // that does not open is where it shows. That is the locked answer, not a cipher error.
      try {
        this.verifyExistingCiphertextAccess();
      } catch (error) {
        if (!isCipherAuthFailure(error)) throw error;
        // A passphrase that opens some of her files is the right one: what does not open
        // is damaged, and saying "wrong passphrase" would send the user after the wrong thing.
        const sealed = this.sealedFilesByWhetherTheyOpen();
        if (sealed.opened > 0) throw this.damagedSealedFileError(sealed.unopened, error);
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles: detectExistingCiphertextSync(this.dataDir),
          message: `The passphrase does not unlock the encrypted data in "${this.dataDir}". Check ASTRA_NAVI_PASSPHRASE. Nothing was changed.`,
          cause: error,
        });
      }
      return this.getKeyStatus();
    }
    try {
      this.verifyExistingCiphertextAccess();
    } catch (error) {
      if (!isCipherAuthFailure(error)) throw error;
      // The key itself was checked against its slot, so this is a file that was changed.
      throw this.damagedSealedFileError(this.sealedFilesByWhetherTheyOpen().unopened, error);
    }
    // Her key opens her data: key slots that still say when they were made are written
    // again without it. Never before, so a start that cannot unlock writes nothing.
    // Read again first: another of her programs may have written the slots meanwhile.
    const slots = this.peekKeySlots(true);
    if (slots && SLOTS_WITH_CLOCK_TIME.has(slots)) this.dropClockTimeFromKeySlots(slots);
    return this.getKeyStatus();
  }

  /**
   * The tidy-up `verifyKeyAccess()` does once her key has opened her data. A check must not
   * fail because it could not run: in a folder frozen for a restore nothing more may be
   * written (`dataDirFreeze.ts`), so it is left for the next start; any other failure leaves
   * the slots as they were (the atomic write changes nothing until it is complete) and is said.
   */
  private dropClockTimeFromKeySlots(slots: KeySlotsFile): void {
    if (isDataDirFrozen(this.dataDir)) return;
    try {
      this.writeKeySlots({ ...slots });
    } catch (error) {
      console.warn(
        `[encrypted-store] the key slots still say when they were made; the next start tries again: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Returns a copy of the resolved key material (passphrase or 32-byte master key) so
   * staging operations (such as portable `.anprof` re-sealing) can run in a temp dir
   * without mutating `sourceDataDir` or the OS keyring.
   */
  getStagingKeyMaterial():
    | { mode: "passphrase"; passphrase: string }
    | { mode: "raw-key"; key: Buffer } {
    const material = this.ensureKeyMaterial();
    if (material.mode === "scrypt" && typeof material.secret === "string") {
      return { mode: "passphrase", passphrase: material.secret };
    }
    return { mode: "raw-key", key: Buffer.from(material.secret as Buffer) };
  }

  /**
   * Clones this store's resolved key material into an isolated staging directory with
   * no OS keyring handle so `rotateKey()` never mutates the live keyring.
   */
  cloneForStaging(stageDir: string): EncryptedStore {
    const material = this.getStagingKeyMaterial();
    return material.mode === "passphrase"
      ? new EncryptedStore({ dataDir: stageDir, passphrase: material.passphrase })
      : new EncryptedStore({ dataDir: stageDir, key: material.key });
  }

  /**
   * Writes a `0o600` passphrase-wrapped `recovery-envelope.json` file in `dataDir` so the
   * user can recover access if the OS keyring secret is lost. Never stores plaintext key material.
   */
  async createRecoveryEnvelope(recoveryPassphrase: string): Promise<void> {
    this.verifyKeyAccess();
    if (this.passphrase !== null || this.rawMasterKey === null) {
      throw new Error(
        "Recovery passphrase envelope is only supported when using OS keyring or raw-key mode.",
      );
    }
    const envelopeBytes = sealRecoveryEnvelopePayload(this.rawMasterKey, recoveryPassphrase);
    const targetPath = join(this.dataDir, RECOVERY_ENVELOPE_FILE);
    await this.writeAtomicPrivate(targetPath, envelopeBytes);
  }

  /**
   * Re-seals a passphrase store that predates key slots (one scrypt per envelope and per
   * process salt, so it slowed down with every session) under a random data key wrapped by
   * the same passphrase. Returns true when an upgrade ran. Safe to call on any store.
   */
  async upgradeLegacyKeyMaterial(): Promise<boolean> {
    // A key change a crash cut short is finished first, in every mode.
    const finished = await this.finishUnfinishedKeyChange();
    if (this.passphrase === null) return finished;
    this.ensureKeyMaterial();
    const needed = (): boolean =>
      this.legacyPassphrase || this.peekKeySlots(true)?.resealPending === true;
    if (!needed()) return false;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    return withExclusiveLockFile(join(this.dataDir, KEY_UPGRADE_LOCK_FILE), async () => {
      // Another process may have upgraded (or begun to) while this one waited: look again.
      this.forgetKeyMaterial();
      this.ensureKeyMaterial();
      if (this.legacyPassphrase) {
        await this.rotateKeyHoldingLock(randomBytes(KEY_LENGTH), { keepPassphrase: true });
        return true;
      }
      // An upgrade that was interrupted after its key slots were written: finish re-sealing.
      if (needed() && this.rawMasterKey !== null) {
        await this.rotateKeyHoldingLock(Buffer.from(this.rawMasterKey), { keepPassphrase: true });
        return true;
      }
      return finished;
    });
  }

  /**
   * Finishes a key change a crash or a power cut stopped (`keyChange` in the key slots): what
   * is still sealed with the old key is re-sealed with the new one, the keyring is given the
   * new key (keyring mode) or the passphrase wraps it (passphrase mode), and the old key is
   * dropped. Until then everything opens, with one key or the other. Returns whether there
   * was one to finish. Done holding the upgrade lock, like the passphrase upgrade.
   */
  async finishUnfinishedKeyChange(): Promise<boolean> {
    this.ensureKeyMaterial();
    if (!this.hasUnfinishedKeyChange()) return false;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    return withExclusiveLockFile(join(this.dataDir, KEY_UPGRADE_LOCK_FILE), async () => {
      // Another process may have finished it while this one waited: look again.
      if (this.keyHandedIn) {
        const key = this.rawMasterKey;
        this.keySlotsCache = undefined;
        this.keyChangeLooked = false;
        if (key !== null) this.rawMasterKey = this.adoptUnfinishedKeyChange(key);
      } else {
        this.forgetKeyMaterial();
        this.ensureKeyMaterial();
      }
      if (
        this.peekKeySlots()?.keyChange === undefined ||
        this.rawMasterKey === null ||
        this.previousMasterKey === null
      ) {
        return false;
      }
      await this.rotateKeyHoldingLock(Buffer.from(this.rawMasterKey), {
        keepPassphrase: this.passphrase !== null,
      });
      return true;
    });
  }

  /**
   * Wraps her data key (unlocked) with `passphrase` in the key slots, replacing any passphrase
   * there was, so the data opens with that passphrase (`ASTRA_NAVI_PASSPHRASE`) as well as by
   * whatever opened it now. The data key itself, the recovery slot and the keyring stay as they
   * are. On the disk before this returns.
   */
  setPassphrase(passphrase: string): void {
    if (typeof passphrase !== "string" || passphrase.trim().length === 0) {
      throw new Error("The passphrase cannot be empty or only spaces.");
    }
    assertDataDirWritable(this.dataDir);
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) {
      throw new Error(
        "Her data is sealed with an older passphrase format: start Astra Navi once with that passphrase so it is upgraded, then set a new one.",
      );
    }
    const current = this.peekKeySlots(true);
    if (current?.resealPending) {
      throw new Error(
        "Her data is still being moved off its older passphrase format: start Astra Navi once with that passphrase to finish it first.",
      );
    }
    const storeId = current?.storeId ?? newStoreId();
    let next: KeySlotsFile;
    if (current && current.keyCheck !== undefined && keyMatchesCheck(master, current)) {
      next = { ...current, passphrase: wrapKeySlot(master, "passphrase", storeId, passphrase) };
    } else {
      const fresh = this.freshKeySlots(master, storeId, passphrase);
      next = fresh.slots;
      this.pendingRecoverySecret?.fill(0);
      this.pendingRecoverySecret = fresh.recoverySecret;
    }
    this.writeKeySlots(next);
  }

  /**
   * Drops the cached data key and key slots, so the next use reads them from disk again.
   * (Per-envelope scrypt results stay cached: they depend only on the passphrase and salt.)
   */
  private forgetKeyMaterial(): void {
    this.rawMasterKey = null;
    this.previousMasterKey = null;
    this.keyChangeLooked = false;
    this.legacyPassphrase = false;
    this.keySlotsCache = undefined;
    this.blindKeyCache = null;
    this.fieldSalt = null;
  }

  /** True when a recovery key was created for this data dir and the user has not confirmed saving it. */
  isRecoveryKeyPending(): boolean {
    try {
      const slots = this.peekKeySlots(true);
      return Boolean(slots?.recovery && !slots.recovery.acknowledged);
    } catch {
      return false;
    }
  }

  /**
   * The recovery key to show the user, while it is pending. If this process did not create
   * the current one (it is never stored in plaintext), a new one replaces it.
   */
  takePendingRecoveryKey(): string | null {
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) return null;
    const slots = this.peekKeySlots(true);
    if (!slots?.recovery || slots.recovery.acknowledged) return null;
    if (this.pendingRecoverySecret !== null) {
      try {
        const opened = unwrapKeySlot(
          slots.recovery,
          "recovery",
          slots.storeId,
          this.pendingRecoverySecret,
        );
        if (opened.equals(master)) return formatRecoveryKey(this.pendingRecoverySecret);
      } catch {
        // Replaced by another process; make a new one below.
      }
    }
    return this.createNewRecoveryKey();
  }

  /**
   * Makes a new recovery key (the old one stops working), stores only the data key wrapped
   * by it, and returns it for showing once. It stays pending until acknowledged.
   */
  createNewRecoveryKey(): string {
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) {
      throw new Error(
        "A recovery key can only be made once the data key is unlocked (start Astra Navi once so a passphrase store is upgraded).",
      );
    }
    const current = this.peekKeySlots(true);
    const secret = randomBytes(KEY_LENGTH);
    const storeId = current?.storeId ?? newStoreId();
    const recovery: RecoveryKeySlot = {
      ...wrapKeySlot(master, "recovery", storeId, secret),
      acknowledged: false,
    };
    const next: KeySlotsFile =
      current && current.keyCheck !== undefined && keyMatchesCheck(master, current)
        ? { ...current, recovery }
        : {
            magic: KEY_SLOTS_MAGIC,
            version: 1,
            storeId,
            keyCheck: keyCheckFor(master, storeId),
            recovery,
          };
    this.writeKeySlots(next);
    this.pendingRecoverySecret?.fill(0);
    this.pendingRecoverySecret = secret;
    return formatRecoveryKey(secret);
  }

  /**
   * Creates a fresh 256-bit SLIP-0039 master secret bound to an independent `slip39` key slot in
   * `key-slots.json`. Strictly preserves any existing `recovery` slot (and its `acknowledged`
   * flag) so generating recovery shards NEVER overwrites the user's written-down recovery key and
   * NEVER causes the "Save your recovery key" banner to reappear or invalidate shards on restart.
   *
   * Callers MUST zeroize the returned buffer (`secret.fill(0)`) immediately after splitting.
   */
  createSlip39RecoverySecret(): Buffer {
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) {
      throw new Error(
        "SLIP-0039 recovery shards can only be made once the data key is unlocked (start Astra Navi once so a passphrase store is upgraded).",
      );
    }
    const current = this.peekKeySlots(true);
    const secret = randomBytes(KEY_LENGTH);
    const fingerprintSha256 = createHash("sha256").update(secret).digest("hex");
    const storeId = current?.storeId ?? newStoreId();
    const slip39: Slip39KeySlot = {
      ...wrapKeySlot(master, "slip39", storeId, secret),
      fingerprintSha256,
    };
    const next: KeySlotsFile =
      current && current.keyCheck !== undefined && keyMatchesCheck(master, current)
        ? { ...current, slip39 }
        : {
            magic: KEY_SLOTS_MAGIC,
            version: 1,
            storeId,
            keyCheck: keyCheckFor(master, storeId),
            ...(current?.passphrase ? { passphrase: current.passphrase } : {}),
            ...(current?.recovery ? { recovery: current.recovery } : {}),
            slip39,
          };
    this.writeKeySlots(next);
    return secret;
  }

  /**
   * Records that the user saved the recovery key. Checks that `recoveryKey` (or the one this
   * process created) really opens the data key before marking it, and forgets it from memory.
   */
  acknowledgeRecoveryKey(recoveryKey?: string): boolean {
    const slots = this.peekKeySlots(true);
    if (!slots?.recovery) return false;
    const secret =
      recoveryKey !== undefined ? parseRecoveryKey(recoveryKey) : this.pendingRecoverySecret;
    if (secret === null) return false;
    let opened: Buffer;
    try {
      opened = unwrapKeySlot(slots.recovery, "recovery", slots.storeId, secret);
    } catch {
      return false;
    }
    const master = this.slotsKey();
    if (master !== null && !opened.equals(master)) return false;
    this.writeKeySlots({ ...slots, recovery: { ...slots.recovery, acknowledged: true } });
    this.pendingRecoverySecret?.fill(0);
    this.pendingRecoverySecret = null;
    return true;
  }

  /**
   * Opens a sealed column value strictly: an empty value stays empty, but plaintext and
   * ciphertexts sealed for another row or column are rejected instead of being trusted.
   */
  openSealedField(value: string, context: string): string {
    if (value === "") return "";
    if (!this.isSealedField(value)) throw new SealedFieldRejectedError(context, "plaintext");
    try {
      return this.unsealField(value, context);
    } catch (error) {
      if (error instanceof KeyUnavailableError) throw error;
      throw new SealedFieldRejectedError(context, "foreign", error);
    }
  }

  /** Opens a turn column bound to its row (see `turnFieldContext`). */
  openTurnField(value: string, id: number, column: "said" | "reply"): string {
    return this.openSealedField(value, turnFieldContext(id, column));
  }

  /** The context a sealed field was sealed with, as recorded (authenticated) in its envelope. */
  sealedFieldContext(sealed: string): string | undefined {
    if (!this.isSealedField(sealed)) return undefined;
    try {
      const json = Buffer.from(sealed.slice(SEALED_FIELD_PREFIX.length), "base64").toString("utf8");
      return parseEnvelope(json).context;
    } catch {
      return undefined;
    }
  }

  /** Migration only: also accepts the contexts turns had before they were bound to their row. */
  unsealTurnFieldForMigration(sealed: string, id: number, column: "said" | "reply"): string {
    const recorded = this.sealedFieldContext(sealed);
    const context =
      recorded === LEGACY_TURN_CONTEXTS[column] ? recorded : turnFieldContext(id, column);
    return this.unsealField(sealed, context);
  }

  /** True when a sealed turn column still carries a context not bound to its row. */
  isLegacyTurnField(sealed: string, column: "said" | "reply"): boolean {
    return this.sealedFieldContext(sealed) === LEGACY_TURN_CONTEXTS[column];
  }

  /** Non-throwing inspection of key material availability and existing ciphertext. */
  getKeyStatus(): KeyAvailabilityStatus {
    const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
    const ciphertextDetected = existingCiphertextFiles.length > 0;

    if (this.passphrase !== null) {
      return {
        available: true,
        reason: null,
        mode: "passphrase",
        dataDir: this.dataDir,
        existingCiphertextFiles,
        ciphertextDetected,
        recoverySupported: true,
        message: null,
      };
    }

    if (this.rawMasterKey !== null) {
      return {
        available: true,
        reason: null,
        mode:
          this.keyring && this.secretBackendResolution.backend === "os-keyring"
            ? "os-keyring"
            : "raw-key",
        dataDir: this.dataDir,
        existingCiphertextFiles,
        ciphertextDetected,
        recoverySupported: true,
        message: null,
      };
    }

    if (this.secretBackendResolution.backend === "os-keyring" && this.keyring) {
      try {
        const existing = this.lookupKeyringSecret(this.keyring).secret;
        if (existing && existing.length === KEY_LENGTH) {
          return {
            available: true,
            reason: null,
            mode: "os-keyring",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            ciphertextDetected,
            recoverySupported: true,
            message: null,
          };
        }
        if (ciphertextDetected) {
          const reason: KeyUnavailableReason = "key_missing_for_existing_ciphertext";
          return {
            available: false,
            reason,
            mode: "unavailable",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            ciphertextDetected,
            recoverySupported: true,
            message: buildKeyUnavailableMessage(reason, this.dataDir, existingCiphertextFiles),
          };
        }
        return {
          available: true,
          reason: null,
          mode: "os-keyring",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          ciphertextDetected: false,
          recoverySupported: true,
          message: null,
        };
      } catch (error) {
        const wrapped = this.wrapKeyringError(error, existingCiphertextFiles);
        return {
          available: false,
          reason: wrapped.reason,
          mode: "unavailable",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          ciphertextDetected,
          recoverySupported: wrapped.recoverySupported,
          message: wrapped.message,
        };
      }
    }

    const reason: KeyUnavailableReason =
      this.hasExplicitSecretBackendProbe || this.keyring !== undefined
        ? "keyring_unavailable"
        : ciphertextDetected
          ? "key_missing_for_existing_ciphertext"
          : "passphrase_required";
    return {
      available: false,
      reason,
      mode: "unavailable",
      dataDir: this.dataDir,
      existingCiphertextFiles,
      ciphertextDetected,
      recoverySupported: true,
      message: buildKeyUnavailableMessage(reason, this.dataDir, existingCiphertextFiles),
    };
  }

  private deriveEnvelopeKey(kdf: "scrypt" | "hkdf", salt: Buffer, context: string): Buffer {
    if (kdf === "scrypt") {
      // Per-envelope scrypt: passphrase stores from before key slots, and portable backups.
      if (this.passphrase === null) {
        this.ensureKeyMaterial();
        throw new Error(
          "Encrypted payload requires a passphrase, but store is using keyring/raw-key mode.",
        );
      }
      const cacheKey = `${salt.toString("hex")}:${this.passphrase}`;
      let master = this.scryptCache.get(cacheKey);
      if (!master) {
        master = scryptCounted(this.passphrase, salt);
        if (this.scryptCache.size > 16) this.scryptCache.clear();
        this.scryptCache.set(cacheKey, master);
      }
      return Buffer.from(hkdfSync("sha256", master, salt, `${MAGIC_AAD_PREFIX}${context}`, KEY_LENGTH));
    }

    const material = this.ensureKeyMaterial();
    if (material.mode !== "hkdf" || typeof material.secret === "string") {
      throw new KeyUnavailableError({
        reason: "passphrase_required",
        dataDir: this.dataDir,
        existingCiphertextFiles: [],
        message: `Data in "${this.dataDir}" is sealed with a data key held by the OS keyring or a recovery key; a passphrase alone cannot open it. Unlock the OS keyring, or recover with your ANRK1 recovery key.`,
      });
    }
    return Buffer.from(
      hkdfSync("sha256", material.secret, salt, `${MAGIC_AAD_PREFIX}${context}`, KEY_LENGTH),
    );
  }

  private getBlindKey(): Buffer {
    if (this.blindKeyCache) return this.blindKeyCache;
    const material = this.ensureKeyMaterial();
    const fixedSalt = Buffer.from("astranavi-fts-blind-salt-v1", "utf8");
    const master =
      material.mode === "scrypt" && typeof material.secret === "string"
        ? scryptCounted(material.secret, fixedSalt)
        : typeof material.secret === "string"
          ? Buffer.from(material.secret, "utf8")
          : material.secret;
    this.blindKeyCache = Buffer.from(
      hkdfSync("sha256", master, fixedSalt, "astranavi-fts-blind-v1", KEY_LENGTH),
    );
    return this.blindKeyCache;
  }

  /**
   * Derives a deterministic, non-reversible HMAC token safe for FTS5 indexing when
   * SQLite columns are encrypted at rest.
   */
  blindToken(token: string): string {
    const normalized = token.trim().toLowerCase();
    if (!normalized) return "";
    const digest = createHmac("sha256", this.getBlindKey()).update(normalized, "utf8").digest("hex");
    return `bt_${digest.slice(0, 24)}`;
  }

  /** Encrypts `plaintext` into a self-contained authenticated AES-256-GCM envelope. */
  seal(plaintext: Buffer | string, context = "record", explicitSalt?: Buffer): EncryptedEnvelope {
    const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8");
    const material = this.ensureKeyMaterial();
    // Without a data key every envelope's key is scrypt of the passphrase and its salt: what
    // this process writes shares one salt (as sealed fields do), so it costs one scrypt, not
    // one per file. Each envelope still has its own IV, and the context goes into its key.
    const salt =
      explicitSalt ??
      (material.mode === "scrypt"
        ? (this.fieldSalt ??= randomBytes(SALT_LENGTH))
        : randomBytes(SALT_LENGTH));
    const iv = randomBytes(IV_LENGTH);
    const key = this.deriveEnvelopeKey(material.mode, salt, context);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${MAGIC_AAD_PREFIX}${context}`, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      version: 1,
      alg: "aes-256-gcm",
      kdf: material.mode,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      context,
    };
  }

  /** Decrypts and authenticates an `EncryptedEnvelope` (or JSON string thereof). */
  unseal(envelopeInput: EncryptedEnvelope | string, expectedContext?: string): Buffer {
    const envelope = parseEnvelope(envelopeInput);
    const context = expectedContext ?? envelope.context ?? "record";
    if (expectedContext && envelope.context && envelope.context !== expectedContext) {
      throw new Error(`Encrypted envelope context mismatch: expected "${expectedContext}".`);
    }
    const salt = Buffer.from(envelope.salt, "base64");
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");

    if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
      throw new Error("Invalid encrypted envelope: truncated or malformed cryptographic parameters.");
    }

    const open = (key: Buffer): Buffer => {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(Buffer.from(`${MAGIC_AAD_PREFIX}${context}`, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    };
    const key = this.deriveEnvelopeKey(envelope.kdf, salt, context);
    try {
      return open(key);
    } catch (error) {
      // Mid key change (a crash cut it short): what is not re-sealed yet opens with the old key.
      const previous = this.previousMasterKey;
      if (envelope.kdf !== "hkdf" || previous === null || !isCipherAuthFailure(error)) throw error;
      return open(
        Buffer.from(
          hkdfSync("sha256", previous, salt, `${MAGIC_AAD_PREFIX}${context}`, KEY_LENGTH),
        ),
      );
    }
  }

  /** Encrypts an individual string field (e.g. a SQLite text column) into an authenticated token. */
  sealField(plaintext: string, context = "field"): string {
    if (!this.fieldSalt) {
      this.fieldSalt = randomBytes(SALT_LENGTH);
    }
    const env = this.seal(plaintext, context, this.fieldSalt);
    return `${SEALED_FIELD_PREFIX}${Buffer.from(JSON.stringify(env), "utf8").toString("base64")}`;
  }

  /** Decrypts a field encrypted with `sealField`. */
  unsealField(sealed: string, context = "field"): string {
    if (!sealed.startsWith(SEALED_FIELD_PREFIX)) {
      throw new Error("Expected an encrypted field token.");
    }
    const json = Buffer.from(sealed.slice(SEALED_FIELD_PREFIX.length), "base64").toString("utf8");
    return this.unseal(json, context).toString("utf8");
  }

  isSealedField(value: string): boolean {
    return value.startsWith(SEALED_FIELD_PREFIX);
  }

  /** Registers an open `HerStore` so `rotateKey()` atomically re-seals SQLite columns & blind tokens. */
  registerAttachedStore(store: HerStore): void {
    this.attachedStores.add(store);
  }

  /** Unregisters a closed `HerStore`. */
  unregisterAttachedStore(store: HerStore): void {
    this.attachedStores.delete(store);
  }

  private unsealIfSealed(value: string, context: string): string {
    return this.isSealedField(value) ? this.unsealField(value, context) : value;
  }

  private resolveSafeTarget(name: string): { safeName: string; targetPath: string } {
    const safeName = validateRelativeName(name);
    const targetPath = resolve(this.dataDir, safeName);
    if (!isInside(targetPath, this.dataDir) || targetPath === this.dataDir) {
      throw new Error(`Refused path escape outside EncryptedStore dataDir: "${name}".`);
    }
    return { safeName, targetPath };
  }

  private async assertNotSymlink(path: string): Promise<void> {
    try {
      const st = await lstat(path);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink target "${basename(path)}".`);
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular file "${basename(path)}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  /**
   * Replaces `targetPath` with `bytes`, mode 0600, so that it holds the old bytes or all of
   * the new ones after a crash or a power cut, and the new ones once this returns.
   */
  private async writeAtomicPrivate(targetPath: string, bytes: Buffer): Promise<void> {
    assertDataDirWritable(targetPath);
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await this.assertNotSymlink(targetPath);
    await writeFileDurably(targetPath, bytes);
  }

  /**
   * Once, just before this store's first sealed write: which plain files in the folder are hers
   * is read or noted then (`sealedSince.ts`), while the folder is as this program of hers found
   * it. Whichever of her programs first seals a file in a folder an older version left plain
   * notes that version's files before its own file could make the folder look sealed already.
   */
  private beforeSealedWrite(): void {
    if (this.wroteSealedFile) return;
    this.wroteSealedFile = true;
    noteBeforeFirstSealedWrite(this);
  }

  /** Encrypts and atomically writes `name` inside `dataDir` with mode `0o600`. */
  async writeEncrypted(name: string, plaintext: Buffer | string): Promise<void> {
    this.beforeSealedWrite();
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const envelope = this.seal(plaintext, safeName);
    const encoded = Buffer.from(JSON.stringify(envelope, null, 2), "utf8");
    await this.writeAtomicPrivate(targetPath, encoded);
  }

  /** Synchronously encrypts and atomically writes `name` inside `dataDir` with mode `0o600`. */
  writeEncryptedSync(name: string, plaintext: Buffer | string): void {
    this.beforeSealedWrite();
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const envelope = this.seal(plaintext, safeName);
    const encoded = Buffer.from(JSON.stringify(envelope, null, 2), "utf8");
    writeAtomicPrivateFileSync(this.dataDir, targetPath, encoded);
  }

  /**
   * Seals `plaintext` into `name` only if there is no `name` yet, and returns whether this
   * call made it. For a file made once and then only read (a key that other files are sealed
   * with): when two of her programs make it at the same moment, the second finds the first's
   * in place and must go on with that one, never write over it. The sealed bytes go into a
   * temporary file first and are then hard-linked into place, which refuses an existing name
   * and makes the file appear whole or not at all.
   */
  createEncryptedSync(name: string, plaintext: Buffer | string): boolean {
    this.beforeSealedWrite();
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const encoded = Buffer.from(JSON.stringify(this.seal(plaintext, safeName), null, 2), "utf8");
    return createPrivateFileExclusiveSync(this.dataDir, targetPath, encoded);
  }

  /** Reads and decrypts `name` from `dataDir`, verifying authenticity and context binding. */
  async readEncrypted(name: string): Promise<Buffer> {
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const raw = (await readFileNoFollow(targetPath)).toString("utf8");
    try {
      return this.unseal(raw, safeName);
    } catch (error) {
      if (error instanceof KeyUnavailableError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes(safeName)) throw error;
      throw new Error(`Could not open sealed file "${safeName}": ${msg}`, { cause: error });
    }
  }

  /** Synchronously reads and decrypts `name` from `dataDir`, verifying authenticity and context binding. */
  readEncryptedSync(name: string): Buffer {
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const raw = readFileNoFollowSync(targetPath).toString("utf8");
    try {
      return this.unseal(raw, safeName);
    } catch (error) {
      if (error instanceof KeyUnavailableError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes(safeName)) throw error;
      throw new Error(`Could not open sealed file "${safeName}": ${msg}`, { cause: error });
    }
  }

  private applyStoreRotationSnapshot(
    snap: StoreRotationSnapshot,
    memoriesById: Map<string, Memory>,
  ): void {
    const { store } = snap;
    const hasTurnWords = store.hasTable("turn_words");
    const hasMemoryWords = store.hasTable("memory_words");
    const hasMemoryTrigrams = store.hasTable("memory_trigrams");
    const hasEpisodeWords = store.hasTable("episode_words");
    const hasConnectorWords = store.hasTable("connector_words");

    const contextByEpId = new Map(snap.episodeContexts.map((c) => [c.episodeId, c]));

    store.together(() => {
      if (snap.extra) applyExtraColumns(store, this, snap.extra);
      for (const turn of snap.turns) {
        store.run(
          "UPDATE turns SET said = ?, reply = ? WHERE id = ?",
          this.sealField(turn.said, turnFieldContext(turn.id, "said")),
          this.sealField(turn.reply, turnFieldContext(turn.id, "reply")),
          turn.id,
        );
        if (hasTurnWords) {
          store.run("DELETE FROM turn_words WHERE rowid = ?", turn.id);
          const fts = tokenize(`${turn.said} ${turn.reply}`)
            .map((t) => this.blindToken(t))
            .filter(Boolean)
            .join(" ");
          if (fts) {
            store.run("INSERT INTO turn_words (rowid, words) VALUES (?, ?)", turn.id, fts);
          }
        }
      }

      for (const fact of snap.facts) {
        store.run(
          "UPDATE memory_facts SET subject = ?, field = ?, value = ?, text = ?, quarantine_reason = ? WHERE id = ?",
          fact.subject ? this.sealField(fact.subject, `fact:${fact.id}:subject`) : "",
          fact.field ? this.sealField(fact.field, `fact:${fact.id}:field`) : "",
          fact.value ? this.sealField(fact.value, `fact:${fact.id}:value`) : "",
          this.sealField(fact.text, `fact:${fact.id}:text`),
          fact.quarantineReason
            ? this.sealField(fact.quarantineReason, `fact:${fact.id}:quarantine_reason`)
            : fact.quarantineReason,
          fact.id,
        );
        if (hasMemoryWords) {
          store.run("DELETE FROM memory_words WHERE id = ?", fact.id);
          if (fact.active) {
            const memObj = memoriesById.get(fact.id);
            const rawText = memObj
              ? searchableText(memObj)
              : [fact.text, fact.subject, fact.field, fact.value].filter(Boolean).join(" ");
            const fts = tokenize(rawText)
              .map((t) => this.blindToken(t))
              .filter(Boolean)
              .join(" ");
            if (fts) {
              store.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", fact.id, fts);
            }
          }
        }
        if (hasMemoryTrigrams) {
          store.run("DELETE FROM memory_trigrams WHERE id = ?", fact.id);
        }
      }

      for (const edge of snap.edges) {
        store.run(
          "UPDATE memory_edges SET source_entity = ?, relation = ?, target_entity = ?, namespace = ? WHERE id = ?",
          this.sealField(edge.sourceEntity, `edge:${edge.id}:source`),
          this.sealField(edge.relation, `edge:${edge.id}:relation`),
          this.sealField(edge.targetEntity, `edge:${edge.id}:target`),
          edge.namespace ? this.sealField(edge.namespace, `edge:${edge.id}:namespace`) : "",
          edge.id,
        );
      }

      for (const rule of snap.ownerRules) {
        store.run(
          "UPDATE owner_rules SET text = ? WHERE id = ?",
          this.sealField(rule.text, `owner_rule:${rule.id}:text`),
          rule.id,
        );
      }

      for (const ctx of snap.episodeContexts) {
        store.run(
          `UPDATE episode_contexts
           SET window_title = ?, file_uri = ?, calendar_event = ?, participants_json = ?,
               transcript_excerpt = ?, url = ?
           WHERE episode_id = ?`,
          ctx.windowTitle
            ? this.sealField(ctx.windowTitle, `ep:${ctx.episodeId}:window_title`)
            : "",
          ctx.fileUri ? this.sealField(ctx.fileUri, `ep:${ctx.episodeId}:file_uri`) : "",
          ctx.calendarEvent
            ? this.sealField(ctx.calendarEvent, `ep:${ctx.episodeId}:calendar_event`)
            : "",
          this.sealField(ctx.participantsJson, `ep:${ctx.episodeId}:participants`),
          ctx.transcriptExcerpt
            ? this.sealField(ctx.transcriptExcerpt, `ep:${ctx.episodeId}:transcript`)
            : "",
          ctx.url ? this.sealField(ctx.url, `ep:${ctx.episodeId}:url`) : "",
          ctx.episodeId,
        );
      }

      for (const ep of snap.episodes) {
        store.run(
          "UPDATE episodes SET summary = ? WHERE id = ?",
          this.sealField(ep.summary, `ep:${ep.id}:summary`),
          ep.id,
        );
        if (hasEpisodeWords) {
          store.run("DELETE FROM episode_words WHERE episode_id = ?", ep.id);
          const ctx = contextByEpId.get(ep.id);
          const participants = ctx ? parseStringArrayJson(ctx.participantsJson) : [];
          const rawText = [
            ep.summary,
            ep.activeApp,
            weekdayToken(ep.at),
            ctx?.windowTitle ?? "",
            ctx?.fileUri ?? "",
            ctx?.calendarEvent ?? "",
            ...participants,
            ctx?.transcriptExcerpt ?? "",
            ctx?.url ?? "",
          ]
            .filter(Boolean)
            .join(" ");
          const words = tokenize(rawText)
            .map((t) => this.blindToken(t))
            .filter(Boolean)
            .join(" ");
          if (words) {
            store.run("INSERT INTO episode_words (episode_id, words) VALUES (?, ?)", ep.id, words);
          }
        }
      }

      for (const item of snap.connectorItems) {
        store.run(
          `UPDATE connector_items
           SET source_uri = ?, title = ?, text = ?, tags_json = ?, metadata_json = ?
           WHERE id = ?`,
          this.sealField(item.sourceUri, `conn:${item.id}:source_uri`),
          item.title ? this.sealField(item.title, `conn:${item.id}:title`) : "",
          this.sealField(item.text, `conn:${item.id}:text`),
          this.sealField(item.tagsJson, `conn:${item.id}:tags`),
          this.sealField(item.metadataJson, `conn:${item.id}:metadata`),
          item.id,
        );
        if (hasConnectorWords) {
          store.run("DELETE FROM connector_words WHERE id = ?", item.id);
          const rawForIndex = `${item.title} ${item.text} ${item.sourceUri}`;
          const words = tokenize(rawForIndex)
            .map((t) => this.blindToken(t))
            .filter(Boolean)
            .join(" ");
          if (words) {
            store.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", item.id, words);
          }
        }
      }

      for (const st of snap.screenTimeline) {
        store.run(
          "UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ? WHERE id = ?",
          this.sealField(st.app, `st:${st.id}:app`),
          st.title ? this.sealField(st.title, `st:${st.id}:title`) : "",
          st.url ? this.sealField(st.url, `st:${st.id}:url`) : "",
          st.path ? this.sealField(st.path, `st:${st.id}:path`) : "",
          st.id,
        );
      }

      for (const act of snap.actions) {
        store.run(
          "UPDATE actions SET detail = ? WHERE id = ?",
          this.sealField(act.detail, `action:${act.id}:detail`),
          act.id,
        );
      }
    });
  }

  /**
   * Rotates the encryption key/passphrase across all encrypted files in `dataDir` AND
   * all sealed SQLite columns + FTS5 `blindToken` indexes in attached / local `HerStore`
   * databases. Reads and verifies all files and rows with the current key before mutating,
   * stages `.enc` writes, runs strict `vacuum()`, and rolls back cleanly on any failure.
   *
   * A string seals everything in the portable per-envelope scrypt format (used for `.anprof`
   * backups). A key becomes the new data key; with `keepPassphrase` the store stays unlocked
   * by its passphrase, which then wraps the new key in `key-slots.json`. Key slots that
   * wrapped the old key are replaced, and a new recovery key is made pending.
   *
   * All or nothing: a file that does not open stops it before anything is changed, and a
   * failure later puts every file, her.db, the key slots and the keyring back under the old
   * key. The one exception is a damaged `SELF_CHECKED_SEALED_FILES` file, which its owner
   * copes with: it is set aside (kept as `<name>.unopened-<random>`, with a note in its place
   * that does not open either, so its feature stays refused until the user resets it), the
   * rest is rotated, and `setAside` says what to tell the user.
   */
  /**
   * The key slots a key change writes, on the disk, before any of her data changes, so that a
   * crash at any later point leaves every file openable and the next start finishes the change.
   * Null when nothing needs saying: no key slots here (a staging copy, whose caller holds both
   * keys), the same data key again, or a change whose journal is on the disk already.
   *
   * - From one data key to another: the slots as they are (passphrase, recovery and key check
   *   still those of the old key), each key wrapped by the other (`keyChange`).
   * - From the passphrase itself (per-envelope seals, before key slots) to a data key: the
   *   passphrase wraps the new key until every envelope is re-sealed (`resealPending`), whatever
   *   holds the key afterwards.
   * - From a data key to the passphrase itself (the portable format): the passphrase wraps the
   *   old key until then, so with it both the old seals and the new ones open.
   */
  private keyChangeJournalFor(
    origKeySlots: KeySlotsFile | null,
    nextKeySlots: KeySlotsFile | null,
    prevRawMasterKey: Buffer | null,
    prevPassphrase: string | null,
    newKeyOrPassphrase: string | Uint8Array,
    keepPassphrase: boolean,
  ): KeySlotsFile | null {
    if (origKeySlots?.keyChange) return null;
    if (typeof newKeyOrPassphrase === "string") {
      if (origKeySlots === null || prevRawMasterKey === null) return null;
      const { storeId } = origKeySlots;
      return {
        ...origKeySlots,
        keyCheck: keyCheckFor(prevRawMasterKey, storeId),
        passphrase: wrapKeySlot(prevRawMasterKey, "passphrase", storeId, newKeyOrPassphrase),
        resealPending: true,
      };
    }
    const newKey = Buffer.from(newKeyOrPassphrase);
    if (prevRawMasterKey !== null && origKeySlots !== null && !prevRawMasterKey.equals(newKey)) {
      const { storeId } = origKeySlots;
      return {
        ...origKeySlots,
        keyCheck: keyCheckFor(prevRawMasterKey, storeId),
        keyChange: {
          next: wrapKeySlot(newKey, "next-key", storeId, prevRawMasterKey),
          previous: wrapKeySlot(prevRawMasterKey, "previous-key", storeId, newKey),
          nextKeyCheck: keyCheckFor(newKey, storeId),
        },
      };
    }
    if (prevRawMasterKey === null && prevPassphrase !== null && nextKeySlots !== null) {
      return {
        ...nextKeySlots,
        passphrase:
          nextKeySlots.passphrase ??
          wrapKeySlot(newKey, "passphrase", nextKeySlots.storeId, prevPassphrase),
        resealPending: true,
      };
    }
    // The same key again, kept by the passphrase: an upgrade cut short being finished.
    if (keepPassphrase && nextKeySlots !== null) return { ...nextKeySlots, resealPending: true };
    return null;
  }

  async rotateKey(
    newKeyOrPassphrase: string | Uint8Array,
    options: { store?: HerStore; keepPassphrase?: boolean } = {},
  ): Promise<{ rotatedFiles: number; rotatedStores: number; setAside: SetAsideSealedFile[] }> {
    if (typeof newKeyOrPassphrase === "string") {
      if (newKeyOrPassphrase.trim().length === 0) {
        throw new Error("EncryptedStore new passphrase cannot be empty or whitespace-only.");
      }
    } else if (newKeyOrPassphrase.length !== KEY_LENGTH) {
      throw new Error(`EncryptedStore new key must be ${KEY_LENGTH} bytes.`);
    }
    assertDataDirWritable(this.dataDir);
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    // One key change at a time, in all of her programs: the lock a start finishing a change
    // (or the passphrase upgrade) holds. Held by another, this one is refused, not queued.
    return withExclusiveLockFile(
      join(this.dataDir, KEY_UPGRADE_LOCK_FILE),
      () => this.rotateKeyHoldingLock(newKeyOrPassphrase, options),
      { waitMs: 0, heldTooLong: keyChangeBusyError },
    );
  }

  /** `rotateKey`, for a caller that holds `KEY_UPGRADE_LOCK_FILE` already. */
  private async rotateKeyHoldingLock(
    newKeyOrPassphrase: string | Uint8Array,
    options: { store?: HerStore; keepPassphrase?: boolean },
  ): Promise<{ rotatedFiles: number; rotatedStores: number; setAside: SetAsideSealedFile[] }> {
    assertDataDirWritable(this.dataDir);
    this.verifyKeyAccess();

    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    assertNoSymlinkFilesInDataDir(this.dataDir);
    const entries = await readdir(this.dataDir, { withFileTypes: true });
    const pending: { name: string; targetPath: string; plaintext: Buffer; origBytes: Buffer }[] = [];
    // Self-checked files that do not open: set aside once everything else is ready to commit.
    const damaged: { name: string; targetPath: string; origBytes: Buffer }[] = [];
    const setAside: SetAsideSealedFile[] = [];
    const memoriesById = new Map<string, Memory>();
    let origRecoveryEnvelope: Buffer | null = null;

    for (const entry of entries) {
      if (entry.name.endsWith(".tmp")) continue;
      // Kept aside because it did not open: it is not hers to re-seal, and must not stop this.
      if (KEPT_ASIDE_NAME.test(entry.name)) continue;
      // Key slots wrap the key itself and are rewritten below, not re-sealed.
      if (entry.name === KEY_SLOTS_FILE) continue;
      const targetPath = join(this.dataDir, entry.name);
      const st = await lstat(targetPath);
      if (entry.name === RECOVERY_ENVELOPE_FILE) {
        if (st.isSymbolicLink()) {
          throw new Error(`Refused symlink target "${entry.name}".`);
        }
        if (!st.isFile()) {
          throw new Error(`Refused non-regular file "${entry.name}".`);
        }
        origRecoveryEnvelope = await readFileNoFollow(targetPath);
        continue;
      }
      if (st.isDirectory()) {
        if (entry.name.endsWith(".enc")) {
          throw new Error(`Refused non-regular file "${entry.name}".`);
        }
        continue;
      }
      if (st.isSymbolicLink()) {
        if (entry.name.endsWith(".enc")) {
          throw new Error(`Refused symlink target "${entry.name}".`);
        }
        continue;
      }
      if (st.isSocket() && !entry.name.endsWith(".enc")) {
        continue;
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular file "${entry.name}".`);
      }

      let origBytes: Buffer;
      let raw: string;
      try {
        origBytes = await readFileNoFollow(targetPath);
        raw = origBytes.toString("utf8");
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ELOOP" ||
          (error instanceof Error && error.message.startsWith("Refused "))
        ) {
          throw error;
        }
        continue;
      }
      const selfChecked = isSelfCheckedSealedFile(entry.name);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        if (selfChecked) {
          damaged.push({ name: entry.name, targetPath, origBytes });
          continue;
        }
        if (entry.name.endsWith(".enc")) {
          throw new Error(`Invalid encrypted envelope in "${entry.name}".`);
        }
        continue;
      }
      if (
        !isRecord(parsed) ||
        parsed["version"] !== 1 ||
        parsed["alg"] !== "aes-256-gcm" ||
        typeof parsed["ciphertext"] !== "string"
      ) {
        if (selfChecked) {
          // Set aside by an earlier key change and not reset since: the note stays as it is.
          const note = readSetAsideNote(parsed);
          if (note) {
            setAside.push({
              name: entry.name,
              keptAs: note.keptAs,
              why: setAsideWhy(entry.name, note.keptAs),
            });
          } else damaged.push({ name: entry.name, targetPath, origBytes });
          continue;
        }
        if (entry.name.endsWith(".enc")) {
          throw new Error(`Invalid encrypted envelope in "${entry.name}".`);
        }
        continue;
      }
      let plaintext: Buffer;
      try {
        plaintext = this.unseal(raw, entry.name);
      } catch (error) {
        // Any other file that does not open stops the change, before anything is touched.
        if (!selfChecked) throw error;
        damaged.push({ name: entry.name, targetPath, origBytes });
        continue;
      }
      pending.push({ name: entry.name, targetPath, plaintext, origBytes });
      if (entry.name === "memory.enc") {
        try {
          const memFile = JSON.parse(plaintext.toString("utf8")) as { memories?: unknown };
          if (Array.isArray(memFile.memories)) {
            for (const m of memFile.memories) {
              if (isRecord(m) && typeof m["id"] === "string") {
                memoriesById.set(m["id"], m as unknown as Memory);
              }
            }
          }
        } catch {
          // Non-fatal: fallback uses columns from memory_facts.
        }
      }
    }

    const storesToRotate = new Set<HerStore>();
    for (const s of this.attachedStores) {
      if (s.isOpen) storesToRotate.add(s);
    }
    if (options.store && options.store.isOpen) {
      storesToRotate.add(options.store);
    }

    let tempStore: HerStore | null = null;
    const defaultDbPath = resolve(join(this.dataDir, "her.db"));
    if (
      existsSync(defaultDbPath) &&
      ![...storesToRotate].some(
        (s) => s.filePath !== ":memory:" && resolve(s.filePath) === defaultDbPath,
      )
    ) {
      // Reached from the app's main process too (recovery in Settings, the passphrase upgrade
      // at start): a wait for another program that holds her.db leaves the thread free.
      const openStore = getHerStoreOpener() ?? (await import("./store.ts")).HerStore.open;
      tempStore = await openStore(defaultDbPath, { encryptedStore: this });
      storesToRotate.add(tempStore);
    }

    const storeSnapshots: StoreRotationSnapshot[] = [];

    try {
      for (const store of storesToRotate) {
        // Pre-flight strict vacuum before mutating any keys or files (catches txDepth > 0 / busy readers early).
        store.vacuum({ strict: true });

        const turns = store.hasTable("turns")
          ? store
              .all<{ id: number; said: string; reply: string }>(
                "SELECT id, said, reply FROM turns",
              )
              .map((row) => ({
                id: row.id,
                said: this.openTurnField(row.said, row.id, "said"),
                reply: this.openTurnField(row.reply, row.id, "reply"),
              }))
          : [];

        const facts = store.hasTable("memory_facts")
          ? store
              .all<{
                id: string;
                subject: string;
                field: string;
                value: string;
                text: string;
                quarantine_reason: string | null;
                meta: string;
              }>(
                "SELECT id, subject, field, value, text, quarantine_reason, meta FROM memory_facts",
              )
              .map((row) => ({
                id: row.id,
                subject: row.subject ? this.unsealIfSealed(row.subject, `fact:${row.id}:subject`) : "",
                field: row.field ? this.unsealIfSealed(row.field, `fact:${row.id}:field`) : "",
                value: row.value ? this.unsealIfSealed(row.value, `fact:${row.id}:value`) : "",
                text: this.unsealIfSealed(row.text, `fact:${row.id}:text`),
                quarantineReason:
                  row.quarantine_reason !== null
                    ? row.quarantine_reason
                      ? this.unsealIfSealed(row.quarantine_reason, `fact:${row.id}:quarantine_reason`)
                      : ""
                    : null,
                active: factMetaIsActive(
                  tryReadMetaDuringMigration(this, "memory_facts", [row.id], row.meta),
                ),
              }))
          : [];

        const edges = store.hasTable("memory_edges")
          ? store
              .all<{
                id: string;
                source_entity: string;
                relation: string;
                target_entity: string;
                namespace: string;
              }>("SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges")
              .map((row) => ({
                id: row.id,
                sourceEntity: this.unsealIfSealed(row.source_entity, `edge:${row.id}:source`),
                relation: this.unsealIfSealed(row.relation, `edge:${row.id}:relation`),
                targetEntity: this.unsealIfSealed(row.target_entity, `edge:${row.id}:target`),
                namespace: row.namespace
                  ? this.unsealIfSealed(row.namespace, `edge:${row.id}:namespace`)
                  : "",
              }))
          : [];

        const ownerRules = store.hasTable("owner_rules")
          ? store
              .all<{ id: string; text: string }>("SELECT id, text FROM owner_rules")
              .map((row) => ({
                id: row.id,
                text: this.unsealIfSealed(row.text, `owner_rule:${row.id}:text`),
              }))
          : [];

        const episodes = store.hasTable("episodes")
          ? store
              .all<{ id: number; meta: string; active_app: string; summary: string }>(
                "SELECT id, meta, active_app, summary FROM episodes",
              )
              .map((row) => ({
                id: row.id,
                at:
                  metaText(readMetaDuringMigration(this, "episodes", [row.id], row.meta), "at") ??
                  "",
                activeApp: this.unsealIfSealed(row.active_app, SEALED_CONTEXT.episodeApp(row.id)),
                summary: this.unsealIfSealed(row.summary, `ep:${row.id}:summary`),
              }))
          : [];

        const episodeContexts = store.hasTable("episode_contexts")
          ? store
              .all<{
                episode_id: number;
                window_title: string;
                file_uri: string;
                calendar_event: string;
                participants_json: string;
                transcript_excerpt: string;
                url: string;
              }>(
                "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts",
              )
              .map((row) => ({
                episodeId: row.episode_id,
                windowTitle: row.window_title
                  ? this.unsealIfSealed(row.window_title, `ep:${row.episode_id}:window_title`)
                  : "",
                fileUri: row.file_uri
                  ? this.unsealIfSealed(row.file_uri, `ep:${row.episode_id}:file_uri`)
                  : "",
                calendarEvent: row.calendar_event
                  ? this.unsealIfSealed(row.calendar_event, `ep:${row.episode_id}:calendar_event`)
                  : "",
                participantsJson: row.participants_json
                  ? this.unsealIfSealed(row.participants_json, `ep:${row.episode_id}:participants`)
                  : "[]",
                transcriptExcerpt: row.transcript_excerpt
                  ? this.unsealIfSealed(row.transcript_excerpt, `ep:${row.episode_id}:transcript`)
                  : "",
                url: row.url ? this.unsealIfSealed(row.url, `ep:${row.episode_id}:url`) : "",
              }))
          : [];

        const connectorItems = store.hasTable("connector_items")
          ? store
              .all<{
                id: string;
                source_uri: string;
                title: string;
                text: string;
                tags_json: string;
                metadata_json: string;
              }>(
                "SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items",
              )
              .map((row) => ({
                id: row.id,
                sourceUri: this.unsealIfSealed(row.source_uri, `conn:${row.id}:source_uri`),
                title: row.title ? this.unsealIfSealed(row.title, `conn:${row.id}:title`) : "",
                text: this.unsealIfSealed(row.text, `conn:${row.id}:text`),
                tagsJson: this.unsealIfSealed(row.tags_json, `conn:${row.id}:tags`),
                metadataJson: this.unsealIfSealed(row.metadata_json, `conn:${row.id}:metadata`),
              }))
          : [];

        const screenTimeline = store.hasTable("screen_timeline")
          ? store
              .all<{ id: number; app: string; title: string; url: string; path: string }>(
                "SELECT id, app, title, url, path FROM screen_timeline",
              )
              .map((row) => ({
                id: row.id,
                app: this.unsealIfSealed(row.app, `st:${row.id}:app`),
                title: row.title ? this.unsealIfSealed(row.title, `st:${row.id}:title`) : "",
                url: row.url ? this.unsealIfSealed(row.url, `st:${row.id}:url`) : "",
                path: row.path ? this.unsealIfSealed(row.path, `st:${row.id}:path`) : "",
              }))
          : [];

        const actions = store.hasTable("actions")
          ? store
              .all<{ id: number; detail: string }>("SELECT id, detail FROM actions")
              .map((row) => ({
                id: row.id,
                detail: this.unsealIfSealed(row.detail, `action:${row.id}:detail`),
              }))
          : [];

        storeSnapshots.push({
          store,
          turns,
          facts,
          edges,
          ownerRules,
          episodes,
          episodeContexts,
          connectorItems,
          screenTimeline,
          actions,
          extra: snapshotExtraColumns(store, this),
        });
      }

      const prevPassphrase = this.passphrase;
      const prevRawMasterKey = this.rawMasterKey ? Buffer.from(this.rawMasterKey) : null;
      const prevFieldSalt = this.fieldSalt ? Buffer.from(this.fieldSalt) : null;
      const prevBlindKeyCache = this.blindKeyCache ? Buffer.from(this.blindKeyCache) : null;
      const useOsKeyring =
        typeof newKeyOrPassphrase !== "string" &&
        this.keyring !== undefined &&
        this.secretBackendResolution.backend === "os-keyring";
      let prevKeyringSecret: Buffer | null = null;
      if (useOsKeyring && this.keyring) {
        try {
          const existingSecret = this.keyring.getSecret(this.keyringId());
          prevKeyringSecret = existingSecret ? Buffer.from(existingSecret) : prevRawMasterKey;
        } catch (error) {
          throw this.wrapKeyringError(error, detectExistingCiphertextSync(this.dataDir));
        }
      }

      const prevLegacyPassphrase = this.legacyPassphrase;
      const prevPreviousMasterKey = this.previousMasterKey
        ? Buffer.from(this.previousMasterKey)
        : null;
      const prevKeyChangeLooked = this.keyChangeLooked;
      const keepPassphrase =
        options.keepPassphrase === true &&
        typeof newKeyOrPassphrase !== "string" &&
        prevPassphrase !== null;
      // Key slots that wrapped the old key are replaced: for a new data key, by slots for it
      // (with a new pending recovery key); for the portable passphrase format, by the store id alone.
      const keySlotsPath = join(this.dataDir, KEY_SLOTS_FILE);
      const origKeySlots = this.peekKeySlots(true);
      const origKeySlotsBytes = origKeySlots ? readFileNoFollowSync(keySlotsPath) : null;
      let nextKeySlots: KeySlotsFile | null = null;
      let nextRecoverySecret: Buffer | null = null;
      if (typeof newKeyOrPassphrase === "string") {
        if (origKeySlots) {
          nextKeySlots = { magic: KEY_SLOTS_MAGIC, version: 1, storeId: origKeySlots.storeId };
        }
      } else if (origKeySlots || keepPassphrase) {
        const fresh = this.freshKeySlots(
          Buffer.from(newKeyOrPassphrase),
          origKeySlots?.storeId ?? newStoreId(),
          keepPassphrase ? prevPassphrase : null,
        );
        nextKeySlots = fresh.slots;
        nextRecoverySecret = fresh.recoverySecret;
      }
      const journal = this.keyChangeJournalFor(
        origKeySlots,
        nextKeySlots,
        prevRawMasterKey,
        prevPassphrase,
        newKeyOrPassphrase,
        keepPassphrase,
      );
      let keySlotsReplaced = false;

      const restoreInMemoryKeyState = (): void => {
        this.scryptCache.clear();
        this.passphrase = prevPassphrase;
        this.rawMasterKey = prevRawMasterKey ? Buffer.from(prevRawMasterKey) : null;
        this.previousMasterKey = prevPreviousMasterKey ? Buffer.from(prevPreviousMasterKey) : null;
        this.keyChangeLooked = prevKeyChangeLooked;
        this.fieldSalt = prevFieldSalt ? Buffer.from(prevFieldSalt) : null;
        this.blindKeyCache = prevBlindKeyCache ? Buffer.from(prevBlindKeyCache) : null;
        this.legacyPassphrase = prevLegacyPassphrase;
        this.keySlotsCache = origKeySlots;
      };

      const stagedFiles: {
        item: (typeof pending)[number];
        tmpPath: string;
      }[] = [];
      const committedRenames: typeof stagedFiles = [];
      const movedAside: { item: (typeof damaged)[number]; asidePath: string }[] = [];
      const mutatedStores: StoreRotationSnapshot[] = [];
      let keyringUpdated = false;
      let recoveryEnvelopeRemoved = false;

      try {
        // 1. Switch in-memory key material first (without touching external keyring or disk yet).
        this.scryptCache.clear();
        this.blindKeyCache = null;
        this.fieldSalt = null;
        if (typeof newKeyOrPassphrase !== "string") {
          this.passphrase = keepPassphrase ? prevPassphrase : null;
          this.rawMasterKey = Buffer.from(newKeyOrPassphrase);
          this.legacyPassphrase = false;
        } else {
          this.passphrase = newKeyOrPassphrase;
          this.rawMasterKey = null;
          this.legacyPassphrase = true;
        }
        this.keyChangeLooked = true;

        // 2. Stage all new `.enc` temp files in `dataDir` (each on the disk before it is renamed
        // into place) before mutating keyring or SQLite.
        for (const item of pending) {
          await this.assertNotSymlink(item.targetPath);
          const reWrapped = this.seal(item.plaintext, item.name);
          const encoded = Buffer.from(JSON.stringify(reWrapped, null, 2), "utf8");
          if (!this.unseal(encoded.toString("utf8"), item.name).equals(item.plaintext)) {
            throw new Error(`Key rotation verification failed for staged "${item.name}".`);
          }
          const tmpPath = tempPathBeside(item.targetPath);
          await writeFlushedFile(tmpPath, encoded);
          stagedFiles.push({ item, tmpPath });
        }

        // 2b. Before any of her data changes, the key slots say how to open both the old seals
        // and the new ones (`keyChange`, `resealPending`), on the disk: a crash from here on
        // leaves every file openable, and the next start finishes the change.
        if (journal !== null) {
          await this.writeAtomicPrivate(keySlotsPath, encodeKeySlots(journal));
          keySlotsReplaced = true;
          this.keySlotsCache = journal;
        }
        crashPointForTests("key-change:after-journal");
        await pausePointForTests("key-change:after-journal");

        // 3. Re-seal SQLite stores and strictly vacuum + truncate WAL.
        for (const snap of storeSnapshots) {
          mutatedStores.push(snap);
          this.applyStoreRotationSnapshot(snap, memoriesById);
          snap.store.vacuum({ strict: true });
        }
        crashPointForTests("key-change:after-her-db");

        // 4. Persist OS keyring secret after staging & SQLite vacuum succeed.
        if (useOsKeyring && this.keyring && typeof newKeyOrPassphrase !== "string") {
          let kept: Buffer | null;
          try {
            this.keyring.setSecret(this.keyringId(), Buffer.from(newKeyOrPassphrase));
            keyringUpdated = true;
            kept = this.keyring.getSecret(this.keyringId());
          } catch (error) {
            throw this.wrapKeyringError(error, detectExistingCiphertextSync(this.dataDir));
          }
          // The slots that end the change name no other place for the new key: a keyring that
          // took it without keeping it would leave it nowhere.
          if (!kept || !kept.equals(Buffer.from(newKeyOrPassphrase))) {
            throw new KeyUnavailableError({
              reason: "keyring_locked",
              dataDir: this.dataDir,
              existingCiphertextFiles: detectExistingCiphertextSync(this.dataDir),
              message: `The OS keyring did not keep the new key for "${this.dataDir}", so the key change was stopped. Her data opens as it did before.`,
            });
          }
        }
        crashPointForTests("key-change:after-keyring");

        // 5. Set damaged self-checked files aside, each with a note in its place; then
        // atomically finalize staged `.enc` renames and invalidate stale recovery envelope.
        for (const item of damaged) {
          // Named at random and with no time in the note: both are readable to anyone
          // holding the disk, and neither should say when her key was changed.
          const keptAs = `${item.name}.unopened-${randomBytes(8).toString("hex")}`;
          const asidePath = join(this.dataDir, keptAs);
          const note = setAsideNoteFor(item.name, keptAs);
          const why = setAsideWhy(item.name, keptAs);
          await this.assertNotSymlink(item.targetPath);
          await rename(item.targetPath, asidePath);
          movedAside.push({ item, asidePath });
          await this.writeAtomicPrivate(
            item.targetPath,
            Buffer.from(`${JSON.stringify(note, null, 2)}\n`, "utf8"),
          );
          setAside.push({ name: item.name, keptAs, why });
        }
        for (const staged of stagedFiles) {
          await this.assertNotSymlink(staged.item.targetPath);
          await renameReplacing(staged.tmpPath, staged.item.targetPath);
          committedRenames.push(staged);
        }
        if (origRecoveryEnvelope !== null) {
          const envelopePath = join(this.dataDir, RECOVERY_ENVELOPE_FILE);
          await this.assertNotSymlink(envelopePath);
          await rm(envelopePath, { force: true });
          recoveryEnvelopeRemoved = true;
        }
        // Every rename on the disk before the slots stop saying how to open the old seals.
        await syncFolder(this.dataDir);
        crashPointForTests("key-change:after-files");
        if (nextKeySlots !== null) {
          await this.writeAtomicPrivate(keySlotsPath, encodeKeySlots(nextKeySlots));
          keySlotsReplaced = true;
          this.keySlotsCache = nextKeySlots;
          if (nextRecoverySecret !== null) {
            this.pendingRecoverySecret?.fill(0);
            this.pendingRecoverySecret = nextRecoverySecret;
          }
        }
        this.previousMasterKey = null;
      } catch (error) {
        // Whether every file is back under the previous key; until it is, key slots that open
        // both keys stay in place (`keyChange`, `resealPending`): the next start finishes it.
        let rolledBack = true;
        // Clean up any unrenamed staged temp files.
        for (const staged of stagedFiles) {
          await rm(staged.tmpPath, { force: true }).catch(() => undefined);
        }
        // Best-effort restore any `.enc` files that were already renamed.
        for (const committed of committedRenames) {
          await this.writeAtomicPrivate(committed.item.targetPath, committed.item.origBytes).catch(
            () => {
              rolledBack = false;
            },
          );
        }
        // What was set aside goes back to its place, over the note left there.
        // (If it cannot be moved back it stays set aside, with its note: it opened with
        // neither key, so this leaves nothing half-rotated.)
        for (const moved of movedAside) {
          await rename(moved.asidePath, moved.item.targetPath).catch(() => {
            console.warn(
              `[encrypted-store] ${basename(moved.item.targetPath)} stays set aside as ${basename(moved.asidePath)}: it could not be moved back.`,
            );
          });
        }
        if (recoveryEnvelopeRemoved && origRecoveryEnvelope !== null) {
          await this.writeAtomicPrivate(
            join(this.dataDir, RECOVERY_ENVELOPE_FILE),
            origRecoveryEnvelope,
          ).catch(() => undefined);
        }
        // Restore in-memory key state back to the previous key.
        restoreInMemoryKeyState();
        // Best-effort restore keyring secret if it was mutated.
        if (keyringUpdated && this.keyring && prevKeyringSecret) {
          try {
            this.keyring.setSecret(this.keyringId(), Buffer.from(prevKeyringSecret));
          } catch {
            // Preserve original failure error. The keyring keeps the new key, which the
            // journal still opens the old one with.
            rolledBack = false;
          }
        }
        // Re-seal any mutated SQLite stores back to the previous key.
        for (const snap of mutatedStores) {
          try {
            this.applyStoreRotationSnapshot(snap, memoriesById);
            if (!snap.store.vacuum({ strict: false })) {
              snap.store.settle();
            }
          } catch {
            rolledBack = false;
            // Preserve original failure error.
          }
        }
        if (keySlotsReplaced && rolledBack) {
          await (
            origKeySlotsBytes !== null
              ? this.writeAtomicPrivate(keySlotsPath, origKeySlotsBytes)
              : rm(keySlotsPath, { force: true })
          ).catch(() => undefined);
        } else if (keySlotsReplaced) {
          // Looked at again at the next use: the journal on the disk opens both keys.
          this.keySlotsCache = undefined;
          this.keyChangeLooked = false;
        }
        throw error;
      }

      for (const entry of setAside) console.warn(`[encrypted-store] ${entry.why}`);
      return { rotatedFiles: pending.length, rotatedStores: storeSnapshots.length, setAside };
    } finally {
      if (tempStore && tempStore.isOpen) {
        tempStore.close();
      }
    }
  }
}


/** An older version's stamp: `2026-11-02T10-11-12-123Z`, then a few random hex digits. */
const TIMED_STAMP = String.raw`\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{6,8}`;
const TIMED_BACKUP_RE = new RegExp(String.raw`^pre-migration\.([^/\\]+)\.${TIMED_STAMP}\.enc$`);
const TIMED_QUARANTINE_RE = new RegExp(`^${TIMED_STAMP}$`);
const TIMED_UNOPENED_RE = /^(.+\.unopened-)\d{13}$/;

/**
 * Writes a recovery envelope again without the time an older version recorded in it. The
 * time was never part of what is sealed, so the envelope opens as before. True when it did.
 */
async function dropRecoveryEnvelopeTime(folder: string): Promise<boolean> {
  const file = join(folder, RECOVERY_ENVELOPE_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readFileNoFollow(file)).toString("utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!isRecord(parsed) || !("createdAt" in parsed)) return false;
  const kept = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== "createdAt"));
  writeAtomicPrivateFileSync(folder, file, Buffer.from(JSON.stringify(kept, null, 2), "utf8"));
  return true;
}

/** The same for the copy of the key slots "Start fresh" keeps beside what it set aside. */
async function dropKeySlotsCopyTime(folder: string): Promise<boolean> {
  const file = join(folder, KEY_SLOTS_FILE);
  let raw: string;
  try {
    raw = (await readFileNoFollow(file)).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const slots = parseKeySlotsFile(raw);
  if (!SLOTS_WITH_CLOCK_TIME.has(slots)) return false;
  writeAtomicPrivateFileSync(folder, file, encodeKeySlots(slots));
  return true;
}

/**
 * Takes out the clock times an older version left readable beside her sealed files: in
 * the names of the folders "Start fresh" moved locked data into, of the files that would
 * not open and of the backups made before a migration, and inside the recovery envelope
 * and the key slots kept with data set aside. A name is readable to anyone holding the
 * disk, and these said when the user started over, when a file was found damaged and when
 * her data was brought forward. Folders and unopened files are renamed (their bytes are
 * not hers to open); a backup is sealed again under its new name, since a sealed file is
 * bound to its name, and the old one removed only once the new one reads back the same.
 * Needs her key, so it runs after her data is unlocked: a start that stays locked changes
 * nothing. Each thing is tried on its own: what cannot be replaced is left for the next
 * start and named in the error thrown at the end. Returns what was replaced.
 */
/**
 * The folder a list of rejected settings that no longer opens is moved to
 * (`sealedConfigFile.ts`). Not the data folder itself: a key change re-seals every sealed
 * file there and stops at one it cannot open.
 */
export const UNOPENED_SETTINGS_DIR = "config-rejected-unopened";
/** Larger than any set-aside note: a file this size is sealed data, never read as a note. */
const SET_ASIDE_NOTE_MAX_BYTES = 4096;
/** What a development build called a file it moved there: by the clock time. */
const TIMED_UNOPENED_SETTINGS_RE = /^(.+\.enc\.)\d{13}$/;

export async function dropOldClockTimes(enc: EncryptedStore): Promise<string[]> {
  const dataDir = resolve(enc.dataDir);
  const replaced: string[] = [];
  const failed: string[] = [];
  const untimed = (): string => randomBytes(8).toString("hex");
  const attempt = async (what: string, fn: () => Promise<boolean>): Promise<void> => {
    try {
      if (await fn()) replaced.push(what);
    } catch (error) {
      failed.push(`${what} (${error instanceof Error ? error.message : String(error)})`);
    }
  };

  let entries: Dirent[] = [];
  try {
    entries = await readdir(dataDir, { withFileTypes: true });
  } catch {
    // No data folder yet.
  }
  for (const entry of entries) {
    // A link is never followed: `isFile` is false for one.
    if (!entry.isFile()) continue;
    const unopened = TIMED_UNOPENED_RE.exec(entry.name);
    const backup = TIMED_BACKUP_RE.exec(entry.name);
    if (unopened) {
      await attempt(entry.name, async () => {
        const keptAs = `${unopened[1] ?? ""}${untimed()}`;
        // The note a key change left in the file's place names it, and said when. Written
        // first: if the rename then fails, the next start does both again.
        const owner = (unopened[1] ?? "").replace(/\.unopened-$/, "");
        const notePath = join(dataDir, owner);
        const raw = await readFileNoFollow(notePath).catch(() => null);
        if (raw !== null && isSetAsideNoteText(raw.toString("utf8"))) {
          const note = setAsideNoteFor(owner, keptAs);
          writeAtomicPrivateFileSync(
            dataDir,
            notePath,
            Buffer.from(`${JSON.stringify(note, null, 2)}\n`, "utf8"),
          );
        }
        await rename(join(dataDir, entry.name), join(dataDir, keptAs));
        return true;
      });
    } else if (backup) {
      await attempt(entry.name, async () => {
        const bytes = await enc.readEncrypted(entry.name);
        const name = `pre-migration.${backup[1] ?? "data"}.${untimed()}.enc`;
        await enc.writeEncrypted(name, bytes);
        if (!(await enc.readEncrypted(name)).equals(bytes)) {
          await rm(join(dataDir, name), { force: true });
          throw new Error("it did not read back the same under its new name");
        }
        await rm(join(dataDir, entry.name), { force: true });
        return true;
      });
    } else if (entry.name === RECOVERY_ENVELOPE_FILE) {
      await attempt(entry.name, () => dropRecoveryEnvelopeTime(dataDir));
    } else if (entry.name.endsWith(".enc")) {
      // A note an older version left in a set-aside file's place kept a sentence and when it
      // was written: rewritten to names only. A note is small; a sealed file is not read here.
      const path = join(dataDir, entry.name);
      const size = (await lstat(path).catch(() => null))?.size ?? Infinity;
      if (size > SET_ASIDE_NOTE_MAX_BYTES) continue;
      const raw = await readFileNoFollow(path).catch(() => null);
      if (raw === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        continue;
      }
      const note = readSetAsideNote(parsed);
      if (!note || !setAsideNoteHasMore(parsed)) continue;
      await attempt(entry.name, () => {
        writeAtomicPrivateFileSync(
          dataDir,
          path,
          Buffer.from(
            `${JSON.stringify(setAsideNoteFor(note.name, note.keptAs), null, 2)}\n`,
            "utf8",
          ),
        );
        return Promise.resolve(true);
      });
    }
  }

  const unopenedSettings = join(dataDir, UNOPENED_SETTINGS_DIR);
  let setAside: Dirent[] = [];
  try {
    if ((await lstat(unopenedSettings)).isDirectory()) {
      setAside = await readdir(unopenedSettings, { withFileTypes: true });
    }
  } catch {
    // No such folder.
  }
  for (const entry of setAside) {
    const timed = entry.isFile() ? TIMED_UNOPENED_SETTINGS_RE.exec(entry.name) : null;
    if (!timed) continue;
    await attempt(`${UNOPENED_SETTINGS_DIR}/${entry.name}`, async () => {
      await rename(
        join(unopenedSettings, entry.name),
        join(unopenedSettings, `${timed[1] ?? ""}${untimed()}`),
      );
      return true;
    });
  }

  const quarantineRoot = join(dataDir, QUARANTINE_DIR_NAME);
  let folders: Dirent[] = [];
  try {
    // A link is never followed: only a real folder of hers is looked into.
    if ((await lstat(quarantineRoot)).isDirectory()) {
      folders = await readdir(quarantineRoot, { withFileTypes: true });
    }
  } catch {
    // No such folder.
  }
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    let name = folder.name;
    if (TIMED_QUARANTINE_RE.test(name)) {
      const renamed = `q-${untimed()}`;
      await attempt(`${QUARANTINE_DIR_NAME}/${name}`, async () => {
        await rename(join(quarantineRoot, name), join(quarantineRoot, renamed));
        name = renamed;
        return true;
      });
    }
    const inside = join(quarantineRoot, name);
    await attempt(`${QUARANTINE_DIR_NAME}/${name}/${KEY_SLOTS_FILE}`, () =>
      dropKeySlotsCopyTime(inside),
    );
    await attempt(`${QUARANTINE_DIR_NAME}/${name}/${RECOVERY_ENVELOPE_FILE}`, () =>
      dropRecoveryEnvelopeTime(inside),
    );
  }
  if (failed.length > 0) {
    throw new Error(`${failed.length} could not be replaced: ${failed.join("; ")}`);
  }
  return replaced;
}

