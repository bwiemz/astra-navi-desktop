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
import { constants as fsConstants, lstat, mkdir, readdir, rename } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertNoSymlinkFilesInDataDir,
  assertNotSymlinkSync,
  CRASH_AT_ENV,
  crashPointForTests,
  DEFAULT_KEY_SLOT,
  detectExistingCiphertextSync,
  encodeKeySlots,
  formatRecoveryKey,
  getScryptInvocationCount,
  hasActiveSlip39KeySlot,
  hasPassphraseKeySlot,
  isCipherAuthFailure,
  isRecord,
  isSelfCheckedSealedFile,
  isSetAsideNoteText,
  NON_ESSENTIAL_RECOVERABLE_SEALED_FILES,
  IV_LENGTH,
  KEY_LENGTH,
  KEY_SLOTS_FILE,
  KEY_SLOTS_MAGIC,
  KEY_UPGRADE_LOCK_FILE,
  keyChangeBusyError,
  keyMatchesCheck,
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
  parseRecoveryKey,
  PAUSE_AT_ENV,
  pausePointForTests,
  processIsAlive,
  QUARANTINE_DIR_NAME,
  readFileNoFollow,
  readFileNoFollowSync,
  readKeySlotsSync,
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
  SLOTS_WITH_CLOCK_TIME,
  TAG_LENGTH,
  turnFieldContext,
  unsealRecoveryEnvelopePayload,
  unwrapKeySlot,
  validateRelativeName,
  whatAPassphraseOpens,
  withExclusiveLockFile,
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
  type ScryptParams,
  type SetAsideSealedFile,
  type Slip39KeySlot,
} from "./cryptoPrimitives.ts";
import { assertDataDirWritable, isDataDirFrozen } from "./dataDirFreeze.ts";
import {
  renameReplacingSync,
  syncFolderSync,
  tempPathBeside,
  writeFileDurably,
  writeFlushedFileSync,
} from "./durableFile.ts";
import {
  dropKeySlotsCopyTime,
  dropRecoveryEnvelopeTime,
  reencryptTimedBackup,
  rewriteSetAsideNoteBeforeRename,
  TIMED_BACKUP_RE,
  TIMED_QUARANTINE_RE,
  TIMED_UNOPENED_RE,
  TIMED_UNOPENED_SETTINGS_RE,
  tryRewriteAgedSetAsideNote,
} from "./encryptedStore/clockTimes.ts";
import {
  adoptUnfinishedKeyChangeFromSlots,
  buildKeyStatus,
  buildNextRecoveryKeySlots,
  buildNextSlip39KeySlots,
  createKeySlotsExclusiveSync,
  freshKeySlotsFor,
  keyChangeJournalForSlots,
  unlockKeyringDataWithPassphraseHelper,
  wrapKeyringErrorFor,
} from "./encryptedStore/keySlots.ts";
import {
  finalizeRotationFiles,
  rollbackRotationState,
  stageRotationFiles,
} from "./encryptedStore/rotationCommit.ts";
import {
  applyStoreRotationSnapshotInParts,
  applyStoreRotationSnapshotToStore,
  captureStoreRotationSnapshot,
  collectRotationPendingEntries,
} from "./encryptedStore/rotationSnapshot.ts";
import {
  sealedFilesByWhetherTheyOpenSync,
  unsealToCheckSync,
  verifySqliteAndWalAccess,
} from "./encryptedStore/storeProbe.ts";
import type {
  KeyMaterialResult,
  RotationMovedAside,
  RotationStagedFile,
  StoreRotationSnapshot,
} from "./encryptedStore/types.ts";
import { meansNoHardLinks, openNoFollowSync } from "./noFollowOpen.ts";
import { isInside } from "./pathHelpers.ts";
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
    return renameIntoPlaceOnceSync(tmpPath, targetPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

const CREATING_LOCK_STALE_MS = 60 * 1000;
const CREATING_LOCK_GONE_MS = 2 * 1000;
const CREATING_LOCK_POLL_MS = 20;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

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

function renameIntoPlaceOnceSync(tmpPath: string, targetPath: string): boolean {
  const lockPath = `${targetPath}.creating`;
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + 2 * CREATING_LOCK_STALE_MS;
  for (;;) {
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
          renameReplacingSync(tmpPath, targetPath);
          syncFolderSync(dirname(targetPath));
          return true;
        }
      } finally {
        if (stillOurs()) rmSync(lockPath, { force: true });
      }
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
  private wroteSealedFile = false;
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
  private legacyPassphrase = false;
  private keySlotsCache: KeySlotsFile | null | undefined = undefined;
  private pendingRecoverySecret: Buffer | null = null;
  private previousMasterKey: Buffer | null = null;
  private keyChangeLooked = false;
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

  private legacyKeyringId(): string {
    return `astranavi:${this.dataDir}:${this.keyFileName}`;
  }

  private storeKeyringId(storeId: string): string {
    return `astranavi:store:${storeId}:${this.keyFileName}`;
  }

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

  private createKeySlotsExclusive(slots: KeySlotsFile): boolean {
    const created = createKeySlotsExclusiveSync(this.dataDir, slots);
    if (created) this.keySlotsCache = slots;
    return created;
  }

  private adoptUnfinishedKeyChange(found: Buffer): Buffer {
    this.keyChangeLooked = true;
    const { activeKey, previousMasterKey } = adoptUnfinishedKeyChangeFromSlots(
      this.dataDir,
      found,
      () => this.peekKeySlots(),
      this.keyHandedIn,
    );
    this.previousMasterKey = previousMasterKey;
    return activeKey;
  }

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

  private reconcileKeySlotsForKeyring(master: Buffer, viaLegacyId: boolean): void {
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
        const { slots: next, recoverySecret } = freshKeySlotsFor(
          master,
          slots?.storeId ?? newStoreId(),
          null,
        );
        this.writeKeySlots(next);
        this.pendingRecoverySecret = recoverySecret;
      }
      if (viaLegacyId && this.keyring) {
        const current = this.peekKeySlots();
        if (current) {
          this.keyring.setSecret(this.storeKeyringId(current.storeId), Buffer.from(master));
        }
      }
    } catch (error) {
      console.warn("[encrypted-store] could not update key slots:", error);
    }
  }

  private unlockWithPassphrase(passphrase: string): KeyMaterialResult {
    if (this.legacyPassphrase) return { mode: "scrypt", secret: passphrase };
    const slots = this.peekKeySlots();
    let master: Buffer | null = null;
    if (slots?.passphrase) {
      try {
        master = unwrapKeySlot(slots.passphrase, "passphrase", slots.storeId, passphrase);
      } catch (error) {
        const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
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
      master = unlockKeyringDataWithPassphraseHelper(this.dataDir, passphrase, slots);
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
      return { mode: "hkdf", secret: this.rawMasterKey };
    }

    if (detectExistingCiphertextSync(this.dataDir).length > 0) {
      this.legacyPassphrase = true;
      return { mode: "scrypt", secret: passphrase };
    }

    assertNoSymlinkFilesInDataDir(this.dataDir);
    const generated = randomBytes(KEY_LENGTH);
    const { slots: next, recoverySecret } = freshKeySlotsFor(
      generated,
      slots?.storeId ?? newStoreId(),
      passphrase,
    );
    if (slots) {
      this.writeKeySlots(next);
    } else if (!this.createKeySlotsExclusive(next)) {
      this.keySlotsCache = undefined;
      return this.unlockWithPassphrase(passphrase);
    }
    this.pendingRecoverySecret = recoverySecret;
    this.rawMasterKey = generated;
    return { mode: "hkdf", secret: generated };
  }

  private wrapKeyringError(error: unknown, existingCiphertextFiles: readonly string[]): KeyUnavailableError {
    return wrapKeyringErrorFor(this.dataDir, error, existingCiphertextFiles);
  }

  private ensureKeyMaterial(): KeyMaterialResult {
    if (this.rawMasterKey !== null) {
      if (!this.keyChangeLooked) {
        this.rawMasterKey = this.adoptUnfinishedKeyChange(this.rawMasterKey);
      }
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
        const slotsMatch =
          this.previousMasterKey !== null ||
          (slots?.keyCheck !== undefined && keyMatchesCheck(this.rawMasterKey, slots));
        if (!slotsMatch && existingCiphertextFiles.length > 0) {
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
        return this.ensureKeyMaterial();
      }
      const { slots, recoverySecret } = freshKeySlotsFor(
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

  private damagedSealedFileError(unopened: readonly string[], cause: unknown): Error {
    const which = unopened.length > 0 ? unopened.join(", ") : "a sealed row of her.db";
    return new Error(
      `Encrypted data in "${this.dataDir}" is damaged: ${which} does not open with the key that opens the rest. Nothing was changed.`,
      { cause },
    );
  }

  private verifyExistingCiphertextAccess(): void {
    if (!existsSync(this.dataDir)) return;
    assertNoSymlinkFilesInDataDir(this.dataDir);

    const entries = readdirSync(this.dataDir, { withFileTypes: true });
    const selfChecked: string[] = [];
    const nonEssential: string[] = [];
    let verified = 0;
    this.damagedNonEssentialFiles.clear();
    const unsealFn = (raw: string, name?: string): Buffer => this.unseal(raw, name);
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
      unsealToCheckSync(raw, entry.name, unsealFn);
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
    if (verified === 0) {
      for (const name of [...selfChecked, ...nonEssential]) {
        const raw = readFileNoFollowSync(join(this.dataDir, name)).toString("utf8");
        if (isSetAsideNoteText(raw)) continue;
        unsealToCheckSync(raw, name, unsealFn);
      }
    }

    verifySqliteAndWalAccess(this.dataDir, {
      isSealedField: (v) => this.isSealedField(v),
      unsealField: (s, ctx) => this.unsealField(s, ctx),
      unsealTurnFieldForMigration: (s, id, col) => this.unsealTurnFieldForMigration(s, id, col),
      unseal: unsealFn,
    });
  }

  /**
   * Probes key availability and authenticates existing ciphertext (`.enc` envelopes and
   * sealed `her.db` rows) without creating sibling key files or WAL/SHM sidecars.
   */
  verifyKeyAccess(): KeyAvailabilityStatus {
    assertNoSymlinkFilesInDataDir(this.dataDir);
    const material = this.ensureKeyMaterial();
    const unsealFn = (raw: string, name?: string): Buffer => this.unseal(raw, name);
    if (material.mode === "scrypt") {
      this.fieldSalt ??= randomBytes(SALT_LENGTH);
      this.deriveEnvelopeKey("scrypt", this.fieldSalt, "field");
      this.getBlindKey();
      try {
        this.verifyExistingCiphertextAccess();
      } catch (error) {
        if (!isCipherAuthFailure(error)) throw error;
        const sealed = sealedFilesByWhetherTheyOpenSync(this.dataDir, unsealFn);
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
      throw this.damagedSealedFileError(
        sealedFilesByWhetherTheyOpenSync(this.dataDir, unsealFn).unopened,
        error,
      );
    }
    const slots = this.peekKeySlots(true);
    if (slots && SLOTS_WITH_CLOCK_TIME.has(slots)) this.dropClockTimeFromKeySlots(slots);
    return this.getKeyStatus();
  }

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
   * Re-seals a passphrase store that predates key slots under a random data key wrapped by
   * the same passphrase. Returns true when an upgrade ran. Safe to call on any store.
   */
  async upgradeLegacyKeyMaterial(): Promise<boolean> {
    const finished = await this.finishUnfinishedKeyChange();
    if (this.passphrase === null) return finished;
    this.ensureKeyMaterial();
    const needed = (): boolean =>
      this.legacyPassphrase || this.peekKeySlots(true)?.resealPending === true;
    if (!needed()) return false;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    return withExclusiveLockFile(join(this.dataDir, KEY_UPGRADE_LOCK_FILE), async () => {
      this.forgetKeyMaterial();
      this.ensureKeyMaterial();
      if (this.legacyPassphrase) {
        await this.rotateKeyHoldingLock(randomBytes(KEY_LENGTH), { keepPassphrase: true });
        return true;
      }
      if (needed() && this.rawMasterKey !== null) {
        await this.rotateKeyHoldingLock(Buffer.from(this.rawMasterKey), { keepPassphrase: true });
        return true;
      }
      return finished;
    });
  }

  /**
   * Finishes a key change a crash or a power cut stopped (`keyChange` in the key slots).
   */
  async finishUnfinishedKeyChange(): Promise<boolean> {
    this.ensureKeyMaterial();
    if (!this.hasUnfinishedKeyChange()) return false;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    return withExclusiveLockFile(join(this.dataDir, KEY_UPGRADE_LOCK_FILE), async () => {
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

  /** Wraps her unlocked data key with `passphrase` in the key slots. */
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
      const fresh = freshKeySlotsFor(master, storeId, passphrase);
      next = fresh.slots;
      this.pendingRecoverySecret?.fill(0);
      this.pendingRecoverySecret = fresh.recoverySecret;
    }
    this.writeKeySlots(next);
  }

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

  /** The recovery key to show the user, while it is pending. */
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

  /** Makes a new recovery key, stores only the data key wrapped by it, and returns it once. */
  createNewRecoveryKey(): string {
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) {
      throw new Error(
        "A recovery key can only be made once the data key is unlocked (start Astra Navi once so a passphrase store is upgraded).",
      );
    }
    const { next, secret } = buildNextRecoveryKeySlots(this.peekKeySlots(true), master);
    this.writeKeySlots(next);
    this.pendingRecoverySecret?.fill(0);
    this.pendingRecoverySecret = secret;
    return formatRecoveryKey(secret);
  }

  /** Creates a fresh 256-bit SLIP-0039 master secret bound to an independent `slip39` key slot. */
  createSlip39RecoverySecret(): Buffer {
    this.ensureKeyMaterial();
    const master = this.slotsKey();
    if (master === null) {
      throw new Error(
        "SLIP-0039 recovery shards can only be made once the data key is unlocked (start Astra Navi once so a passphrase store is upgraded).",
      );
    }
    const { next, secret } = buildNextSlip39KeySlots(this.peekKeySlots(true), master);
    this.writeKeySlots(next);
    return secret;
  }

  /** Records that the user saved the recovery key after verifying it opens the data key. */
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

  /** Opens a sealed column value strictly, rejecting plaintext or foreign-context ciphertexts. */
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
    return buildKeyStatus({
      dataDir: this.dataDir,
      passphrase: this.passphrase,
      rawMasterKey: this.rawMasterKey,
      keyring: this.keyring,
      hasExplicitSecretBackendProbe: this.hasExplicitSecretBackendProbe,
      secretBackendResolution: this.secretBackendResolution,
      lookupKeyringSecret: (kr) => this.lookupKeyringSecret(kr),
    });
  }

  private deriveEnvelopeKey(kdf: "scrypt" | "hkdf", salt: Buffer, context: string): Buffer {
    if (kdf === "scrypt") {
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

  /** Derives a deterministic, non-reversible HMAC token safe for FTS5 indexing. */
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

  private async writeAtomicPrivate(targetPath: string, bytes: Buffer): Promise<void> {
    assertDataDirWritable(targetPath);
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await this.assertNotSymlink(targetPath);
    await writeFileDurably(targetPath, bytes);
  }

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

  /** Seals `plaintext` into `name` only if there is no `name` yet, returning whether it created it. */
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
    return withExclusiveLockFile(
      join(this.dataDir, KEY_UPGRADE_LOCK_FILE),
      () => this.rotateKeyHoldingLock(newKeyOrPassphrase, options),
      { waitMs: 0, heldTooLong: keyChangeBusyError },
    );
  }

  private async rotateKeyHoldingLock(
    newKeyOrPassphrase: string | Uint8Array,
    options: { store?: HerStore; keepPassphrase?: boolean },
  ): Promise<{ rotatedFiles: number; rotatedStores: number; setAside: SetAsideSealedFile[] }> {
    assertDataDirWritable(this.dataDir);
    this.verifyKeyAccess();

    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    assertNoSymlinkFilesInDataDir(this.dataDir);
    const { pending, damaged, setAside, memoriesById, origRecoveryEnvelope } =
      await collectRotationPendingEntries(this.dataDir, (raw, name) => this.unseal(raw, name));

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
      const openStore = getHerStoreOpener() ?? (await import("./store.ts")).HerStore.open;
      tempStore = await openStore(defaultDbPath, { encryptedStore: this });
      storesToRotate.add(tempStore);
    }

    const storeSnapshots: StoreRotationSnapshot[] = [];

    try {
      for (const store of storesToRotate) {
        store.vacuum({ strict: true });
        storeSnapshots.push(captureStoreRotationSnapshot(store, this));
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
        const fresh = freshKeySlotsFor(
          Buffer.from(newKeyOrPassphrase),
          origKeySlots?.storeId ?? newStoreId(),
          keepPassphrase ? prevPassphrase : null,
        );
        nextKeySlots = fresh.slots;
        nextRecoverySecret = fresh.recoverySecret;
      }
      const journal = keyChangeJournalForSlots(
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

      const stagedFiles: RotationStagedFile[] = [];
      const committedRenames: RotationStagedFile[] = [];
      const movedAside: RotationMovedAside[] = [];
      const mutatedStores: StoreRotationSnapshot[] = [];
      let keyringUpdated = false;
      let recoveryEnvelopeRemoved = false;

      try {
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

        await stageRotationFiles(
          pending,
          {
            assertNotSymlink: (p) => this.assertNotSymlink(p),
            seal: (pt, ctx) => this.seal(pt, ctx),
            unseal: (env, ctx) => this.unseal(env, ctx),
          },
          stagedFiles,
        );

        if (journal !== null) {
          await this.writeAtomicPrivate(keySlotsPath, encodeKeySlots(journal));
          keySlotsReplaced = true;
          this.keySlotsCache = journal;
        }
        crashPointForTests("key-change:after-journal");
        await pausePointForTests("key-change:after-journal");

        for (const snap of storeSnapshots) {
          mutatedStores.push(snap);
          // Her own copy, opened above for this alone (the copy a backup is made from, for one).
          if (snap.store === tempStore) {
            await applyStoreRotationSnapshotInParts(snap, memoriesById, this);
          } else applyStoreRotationSnapshotToStore(snap, memoriesById, this);
          snap.store.vacuum({ strict: true });
        }
        crashPointForTests("key-change:after-her-db");

        if (useOsKeyring && this.keyring && typeof newKeyOrPassphrase !== "string") {
          let kept: Buffer | null;
          try {
            this.keyring.setSecret(this.keyringId(), Buffer.from(newKeyOrPassphrase));
            keyringUpdated = true;
            kept = this.keyring.getSecret(this.keyringId());
          } catch (error) {
            throw this.wrapKeyringError(error, detectExistingCiphertextSync(this.dataDir));
          }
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

        await finalizeRotationFiles({
          dataDir: this.dataDir,
          damaged,
          stagedFiles,
          origRecoveryEnvelope,
          movedAside,
          committedRenames,
          setAside,
          onRecoveryEnvelopeRemoved: () => {
            recoveryEnvelopeRemoved = true;
          },
          assertNotSymlink: (p) => this.assertNotSymlink(p),
          writeAtomicPrivate: (target, bytes) => this.writeAtomicPrivate(target, bytes),
          moveDamagedAside: (src, aside) => rename(src, aside),
        });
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
        await rollbackRotationState({
          dataDir: this.dataDir,
          stagedFiles,
          committedRenames,
          movedAside,
          recoveryEnvelopeRemoved,
          origRecoveryEnvelope,
          mutatedStores,
          memoriesById,
          keyringUpdated,
          restoreKeyring:
            this.keyring && prevKeyringSecret
              ? () => {
                  this.keyring?.setSecret(this.keyringId(), Buffer.from(prevKeyringSecret));
                }
              : null,
          keySlotsReplaced,
          keySlotsPath,
          origKeySlotsBytes,
          restoreInMemoryKeyState,
          reapplyStoreSnapshot: (snap, memById) =>
            applyStoreRotationSnapshotToStore(snap, memById, this),
          writeAtomicPrivate: (target, bytes) => this.writeAtomicPrivate(target, bytes),
          restoreDamagedAside: (aside, target) => rename(aside, target),
          markKeySlotsUnresolved: () => {
            this.keySlotsCache = undefined;
            this.keyChangeLooked = false;
          },
        });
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

/**
 * The folder a list of rejected settings that no longer opens is moved to
 * (`sealedConfigFile.ts`). Not the data folder itself: a key change re-seals every sealed
 * file there and stops at one it cannot open.
 */
export const UNOPENED_SETTINGS_DIR = "config-rejected-unopened";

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
    if (!entry.isFile()) continue;
    const unopened = TIMED_UNOPENED_RE.exec(entry.name);
    const backup = TIMED_BACKUP_RE.exec(entry.name);
    if (unopened) {
      await attempt(entry.name, async () => {
        const keptAs = `${unopened[1] ?? ""}${untimed()}`;
        const owner = (unopened[1] ?? "").replace(/\.unopened-$/, "");
        await rewriteSetAsideNoteBeforeRename(dataDir, owner, keptAs);
        await rename(join(dataDir, entry.name), join(dataDir, keptAs));
        return true;
      });
    } else if (backup) {
      await attempt(entry.name, () =>
        reencryptTimedBackup(enc, dataDir, entry.name, backup[1] ?? "data", untimed),
      );
    } else if (entry.name === RECOVERY_ENVELOPE_FILE) {
      await attempt(entry.name, () => dropRecoveryEnvelopeTime(dataDir));
    } else if (entry.name.endsWith(".enc")) {
      await tryRewriteAgedSetAsideNote(dataDir, entry.name, attempt);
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
