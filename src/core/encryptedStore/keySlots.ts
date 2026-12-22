import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  assertNoSymlinkFilesInDataDir,
  buildKeyUnavailableMessage,
  detectExistingCiphertextSync,
  encodeKeySlots,
  KEY_LENGTH,
  KEY_SLOTS_FILE,
  KEY_SLOTS_MAGIC,
  keyCheckFor,
  keyMatchesCheck,
  keyMatchesCheckValue,
  keySlotsWereQuarantined,
  KeyUnavailableError,
  newStoreId,
  noPassphraseMessage,
  readFileNoFollowSync,
  RECOVERY_ENVELOPE_FILE,
  unsealRecoveryEnvelopePayload,
  unwrapKeySlot,
  wrapKeySlot,
  type KeyAvailabilityStatus,
  type KeyringSecretBackend,
  type KeySlotsFile,
  type KeyUnavailableReason,
  type RecoveryKeySlot,
  type Slip39KeySlot,
} from "../cryptoPrimitives.ts";
import { assertDataDirWritable } from "../dataDirFreeze.ts";
import { syncFolderSync, tempPathBeside, writeFlushedFileSync } from "../durableFile.ts";
import { meansNoHardLinks } from "../noFollowOpen.ts";
import type { LocalSecretBackendResolution } from "../secrets.ts";

/**
 * Creates the key slots file only if there is none yet (first run). Returns false when
 * another process created it first, so the caller adopts that one instead of sealing data
 * under a key whose slots were replaced.
 */
export function createKeySlotsExclusiveSync(dataDir: string, slots: KeySlotsFile): boolean {
  assertDataDirWritable(dataDir);
  assertNoSymlinkFilesInDataDir(dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = join(dataDir, KEY_SLOTS_FILE);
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
  syncFolderSync(dataDir);
  return true;
}

/**
 * Fresh key slots for `master`, keeping the store id, with a new unacknowledged recovery slot.
 */
export function freshKeySlotsFor(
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
 * Builds the key slots holding a new recovery key while keeping any valid existing slots.
 */
export function buildNextRecoveryKeySlots(
  current: KeySlotsFile | null,
  master: Buffer,
): { next: KeySlotsFile; secret: Buffer } {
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
  return { next, secret };
}

/**
 * Builds the key slots holding a fresh SLIP-0039 slot while preserving existing passphrase and
 * recovery slots untouched.
 */
export function buildNextSlip39KeySlots(
  current: KeySlotsFile | null,
  master: Buffer,
): { next: KeySlotsFile; secret: Buffer } {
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
  return { next, secret };
}

/**
 * Given the data key found (in the keyring, behind a slot, or handed in), resolves the key to
 * seal with and the previous key (when a key change is unfinished).
 */
export function adoptUnfinishedKeyChangeFromSlots(
  dataDir: string,
  found: Buffer,
  peekKeySlots: () => KeySlotsFile | null,
  keyHandedIn: boolean,
): { activeKey: Buffer; previousMasterKey: Buffer | null } {
  let slots: KeySlotsFile | null;
  try {
    slots = peekKeySlots();
  } catch (error) {
    // A key handed in is used as it is when the slots cannot be read (a recovery from a
    // damaged key-slots.json); a key found through the slots has read them already.
    if (keyHandedIn) return { activeKey: found, previousMasterKey: null };
    throw error;
  }
  const change = slots?.keyChange;
  if (!slots || !change || slots.keyCheck === undefined) {
    return { activeKey: found, previousMasterKey: null };
  }
  const isOld = keyMatchesCheckValue(found, slots.keyCheck, slots.storeId);
  const isNew = keyMatchesCheckValue(found, change.nextKeyCheck, slots.storeId);
  if (!isOld && !isNew) {
    return { activeKey: found, previousMasterKey: null };
  }
  let other: Buffer;
  try {
    other = isOld
      ? unwrapKeySlot(change.next, "next-key", slots.storeId, found)
      : unwrapKeySlot(change.previous, "previous-key", slots.storeId, found);
  } catch (error) {
    throw new Error(
      `The unfinished key change recorded in ${KEY_SLOTS_FILE} of "${dataDir}" is damaged: the key found does not open the other one. Nothing was changed.`,
      { cause: error },
    );
  }
  const otherCheck = isOld ? change.nextKeyCheck : slots.keyCheck;
  if (!keyMatchesCheckValue(other, otherCheck, slots.storeId)) {
    throw new Error(
      `The unfinished key change recorded in ${KEY_SLOTS_FILE} of "${dataDir}" is damaged: its two keys do not match their checks. Nothing was changed.`,
    );
  }
  return {
    activeKey: isOld ? other : Buffer.from(found),
    previousMasterKey: isOld ? Buffer.from(found) : other,
  };
}

/**
 * Opens keyring-protected data with a passphrase only if it matches `recovery-envelope.json`.
 * Returns null only when "Start fresh" moved the previous data and its slots aside.
 */
export function unlockKeyringDataWithPassphraseHelper(
  dataDir: string,
  passphrase: string,
  slots: KeySlotsFile,
): Buffer | null {
  const existingCiphertextFiles = detectExistingCiphertextSync(dataDir);
  let envelope: string | null = null;
  try {
    envelope = readFileNoFollowSync(join(dataDir, RECOVERY_ENVELOPE_FILE)).toString("utf8");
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
        dataDir,
        existingCiphertextFiles,
        message: `ASTRA_NAVI_PASSPHRASE does not open the data in "${dataDir}": the data has no passphrase of its own (its key is kept by the OS keyring), and this is not its recovery passphrase. Check it, unset it to open the data with the OS keyring, or use your recovery key: astra recovery-key use. Nothing was changed.`,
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
        dataDir,
        existingCiphertextFiles,
        message: `The recovery passphrase file in "${dataDir}" opens a key that is not this data's. Unset ASTRA_NAVI_PASSPHRASE to open the data with the OS keyring, or use your recovery key: astra recovery-key use. Nothing was changed.`,
      });
    }
    return key;
  }
  if (existingCiphertextFiles.length === 0 && keySlotsWereQuarantined(dataDir)) return null;
  throw new KeyUnavailableError({
    reason: "passphrase_required",
    dataDir,
    existingCiphertextFiles,
    message: noPassphraseMessage(dataDir),
  });
}

export function wrapKeyringErrorFor(
  dataDir: string,
  error: unknown,
  existingCiphertextFiles: readonly string[],
): KeyUnavailableError {
  if (error instanceof KeyUnavailableError) {
    return new KeyUnavailableError({
      reason: error.reason,
      dataDir,
      existingCiphertextFiles,
      recoverySupported: error.recoverySupported,
      message: error.message,
      cause: error,
    });
  }
  return new KeyUnavailableError({
    reason: "keyring_locked",
    dataDir,
    existingCiphertextFiles,
    cause: error,
  });
}

/**
 * Computes the key-change journal slots written to disk before any sealed data changes so that
 * a crash at any later point leaves every file openable by one key or the other.
 */
export function keyChangeJournalForSlots(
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

/** Non-throwing inspection of key material availability and existing ciphertext. */
export function buildKeyStatus(params: {
  dataDir: string;
  passphrase: string | null;
  rawMasterKey: Buffer | null;
  keyring?: KeyringSecretBackend;
  hasExplicitSecretBackendProbe: boolean;
  secretBackendResolution: LocalSecretBackendResolution;
  lookupKeyringSecret: (keyring: KeyringSecretBackend) => {
    secret: Buffer | null;
    viaLegacyId: boolean;
  };
}): KeyAvailabilityStatus {
  const {
    dataDir,
    passphrase,
    rawMasterKey,
    keyring,
    hasExplicitSecretBackendProbe,
    secretBackendResolution,
    lookupKeyringSecret,
  } = params;
  const existingCiphertextFiles = detectExistingCiphertextSync(dataDir);
  const ciphertextDetected = existingCiphertextFiles.length > 0;

  if (passphrase !== null) {
    return {
      available: true,
      reason: null,
      mode: "passphrase",
      dataDir,
      existingCiphertextFiles,
      ciphertextDetected,
      recoverySupported: true,
      message: null,
    };
  }

  if (rawMasterKey !== null) {
    return {
      available: true,
      reason: null,
      mode: keyring && secretBackendResolution.backend === "os-keyring" ? "os-keyring" : "raw-key",
      dataDir,
      existingCiphertextFiles,
      ciphertextDetected,
      recoverySupported: true,
      message: null,
    };
  }

  if (secretBackendResolution.backend === "os-keyring" && keyring) {
    try {
      const existing = lookupKeyringSecret(keyring).secret;
      if (existing && existing.length === KEY_LENGTH) {
        return {
          available: true,
          reason: null,
          mode: "os-keyring",
          dataDir,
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
          dataDir,
          existingCiphertextFiles,
          ciphertextDetected,
          recoverySupported: true,
          message: buildKeyUnavailableMessage(reason, dataDir, existingCiphertextFiles),
        };
      }
      return {
        available: true,
        reason: null,
        mode: "os-keyring",
        dataDir,
        existingCiphertextFiles,
        ciphertextDetected: false,
        recoverySupported: true,
        message: null,
      };
    } catch (error) {
      const wrapped = wrapKeyringErrorFor(dataDir, error, existingCiphertextFiles);
      return {
        available: false,
        reason: wrapped.reason,
        mode: "unavailable",
        dataDir,
        existingCiphertextFiles,
        ciphertextDetected,
        recoverySupported: wrapped.recoverySupported,
        message: wrapped.message,
      };
    }
  }

  const reason: KeyUnavailableReason =
    hasExplicitSecretBackendProbe || keyring !== undefined
      ? "keyring_unavailable"
      : ciphertextDetected
        ? "key_missing_for_existing_ciphertext"
        : "passphrase_required";
  return {
    available: false,
    reason,
    mode: "unavailable",
    dataDir,
    existingCiphertextFiles,
    ciphertextDetected,
    recoverySupported: true,
    message: buildKeyUnavailableMessage(reason, dataDir, existingCiphertextFiles),
  };
}
