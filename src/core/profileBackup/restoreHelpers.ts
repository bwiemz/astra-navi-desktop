import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  KeyUnavailableError,
  selfCheckedFileNotice,
} from "../encryptedStore.ts";
import { isRecoveryEnvelopeTarget } from "../keyRecovery.ts";
import { isInside } from "../riskRules.ts";
import { CONFIG_SEALED_FILE } from "../sealedConfig.ts";
import { resolveLocalSecretBackend } from "../secrets.ts";
import { withoutSecrets } from "../secrets.ts";
import { PRE_RESTORE_BACKUPS_DIR } from "../snapshotVault.ts";
import {
  assertNotSymlinkIfExists,
  MAX_RESEALED_BY_RESTORE_BYTES,
  MAX_SEALED_COPY_BYTES,
  MAX_SINGLE_FILE_BYTES,
  opensWith,
  readRegularFileBounded,
  requireNonEmptyPassphrase,
  RESTORE_JOURNAL_FILE,
  RESTORE_MIXED_WARNING_FILE,
  RESTORE_WARNING_DISMISSED_FILE,
  sha256Hex,
  writeAtomicPrivate,
} from "./cryptoAndFiles.ts";
import { resealBackupFiles, SQLITE_SIDECARS } from "./sqliteAndStaging.ts";
import type {
  DecodedBackupFile,
  ProfileBackupCryptoOptions,
  ProfileRestoreMixedStateWarning,
} from "./types.ts";

/**
 * What is left of the profile that was here once the backup's files are in place: every
 * profile state file the backup does not hold, and every other sealed file in the folder.
 */
export async function staleStateFilesImpl(
  realTargetDir: string,
  inBackup: ReadonlySet<string>,
  policy: {
    profileStateFiles: readonly string[];
    keptAcrossRestore: (name: string) => boolean;
    keptOnRestoreSelfChecked: ReadonlySet<string>;
  },
): Promise<string[]> {
  const candidates = new Set<string>([...policy.profileStateFiles, ...SQLITE_SIDECARS]);
  let entries: string[] = [];
  try {
    entries = await readdir(realTargetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const name of entries) {
    if (name.endsWith(".enc")) candidates.add(name);
  }
  const stale: string[] = [];
  for (const name of [...candidates].sort()) {
    if (inBackup.has(name) || policy.keptAcrossRestore(name)) continue;
    if (policy.keptOnRestoreSelfChecked.has(name)) continue;
    const full = resolve(realTargetDir, name);
    if (!isInside(full, realTargetDir)) throw new Error(`Unsafe restore path "${name}".`);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (st.isSymbolicLink()) throw new Error(`Refused symlink existing state file: "${name}".`);
    if (!st.isFile()) throw new Error(`Refused non-regular existing state file: "${name}".`);
    stale.push(name);
  }
  return stale;
}

/**
 * True when the backup's settings name no MCP server; false when they do or cannot be read.
 */
function backupNamesNoMcpServer(
  decodedFiles: readonly DecodedBackupFile[],
  targetStore: EncryptedStore | undefined,
): boolean {
  let text: string | null = null;
  try {
    const sealed = decodedFiles.find((file) => file.name === CONFIG_SEALED_FILE);
    if (sealed && targetStore) {
      text = targetStore.unseal(sealed.bytes.toString("utf8"), CONFIG_SEALED_FILE).toString("utf8");
    } else if (!sealed) {
      text =
        decodedFiles.find((file) => file.name === "config.json")?.bytes.toString("utf8") ?? null;
    }
    if (text === null) return false;
    const parsed = JSON.parse(text) as { mcp?: { servers?: unknown } };
    return Array.isArray(parsed.mcp?.servers) && parsed.mcp.servers.length === 0;
  } catch {
    return false;
  }
}

/**
 * What to tell the user about each self-checked file the backup does not hold. One that is
 * already here is kept; with none here its owner starts over at its next use.
 */
export async function selfCheckedRestoreNotesImpl(
  realTargetDir: string,
  decodedFiles: readonly DecodedBackupFile[],
  targetStore: EncryptedStore | undefined,
  keptOnRestoreSelfChecked: ReadonlySet<string>,
  mcpLockfileName: string,
): Promise<string[]> {
  const notes: string[] = [];
  for (const name of keptOnRestoreSelfChecked) {
    if (decodedFiles.some((file) => file.name === name)) continue;
    let kept: Buffer | null = null;
    try {
      kept = await readRegularFileBounded(
        resolve(realTargetDir, name),
        MAX_SINGLE_FILE_BYTES,
        "existing state file",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (name !== mcpLockfileName) {
      if (kept) notes.push(`The backup does not hold "${name}"; the one already here was kept.`);
      continue;
    }
    if (kept && targetStore && !opensWith(targetStore, kept, name)) {
      notes.push(
        `This backup holds no MCP tool pins. ${selfCheckedFileNotice(name, "kept as they are")}`,
      );
    } else if (kept) {
      notes.push(
        "This backup holds no MCP tool pins, so the pins this computer already had were kept: " +
          "an MCP server whose tools differ from them is refused until you approve the change " +
          "(astra mcp pending).",
      );
    } else if (!backupNamesNoMcpServer(decodedFiles, targetStore)) {
      notes.push(
        "This backup holds no MCP tool pins: each MCP server's tools are pinned as they are " +
          "when it next connects.",
      );
    }
  }
  return notes;
}

export async function preflightRestoreTargetDirImpl(
  targetDataDir: string,
  decodedFiles: readonly DecodedBackupFile[],
  isLockedRecovery: boolean,
  policy: {
    profileStateFiles: readonly string[];
    legacyExclusionsFile: string;
    sealedExclusionsFile: string;
  },
): Promise<void> {
  await assertNotSymlinkIfExists(targetDataDir, "target data directory");
  let dirStat: Awaited<ReturnType<typeof lstat>>;
  try {
    dirStat = await lstat(targetDataDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Target data path is not a directory: "${basename(targetDataDir)}".`);
  }

  const realTargetDir = await realpath(targetDataDir);
  const backupsRoot = join(realTargetDir, PRE_RESTORE_BACKUPS_DIR);
  await assertNotSymlinkIfExists(backupsRoot, "pre-restore-backups directory");
  try {
    const bkpSt = await lstat(backupsRoot);
    if (!bkpSt.isDirectory()) {
      throw new Error('Refused unsafe "pre-restore-backups" directory.');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (isLockedRecovery) {
    const quarantineRoot = join(realTargetDir, "quarantined-locked");
    await assertNotSymlinkIfExists(quarantineRoot, "quarantined-locked directory");
    try {
      const qSt = await lstat(quarantineRoot);
      if (!qSt.isDirectory()) {
        throw new Error('Refused unsafe "quarantined-locked" directory.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const entries = await readdir(realTargetDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!isRecoveryEnvelopeTarget(entry.name)) continue;
      const candidate = join(realTargetDir, entry.name);
      const st = await lstat(candidate);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink target "${entry.name}".`);
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular file "${entry.name}".`);
      }
    }
  }

  for (const name of [...policy.profileStateFiles, ...SQLITE_SIDECARS]) {
    const existing = resolve(realTargetDir, name);
    await assertNotSymlinkIfExists(existing, "existing state file");
    if (!isInside(existing, realTargetDir)) {
      throw new Error(`Unsafe restore path "${name}".`);
    }
    if (isLockedRecovery && isRecoveryEnvelopeTarget(name)) {
      try {
        const st = await lstat(existing);
        if (!st.isFile()) {
          throw new Error(`Refused non-regular existing state file: "${name}".`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    } else {
      try {
        await readRegularFileBounded(existing, MAX_SINGLE_FILE_BYTES, "existing state file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  for (const file of decodedFiles) {
    const dest = resolve(realTargetDir, file.name);
    if (!isInside(dest, realTargetDir)) {
      throw new Error(`Refused Zip-Slip restore outside target dir: "${file.name}".`);
    }
    await assertNotSymlinkIfExists(dest, "restore destination");
  }

  for (const sidecar of [
    ...SQLITE_SIDECARS,
    "memory.json",
    policy.legacyExclusionsFile,
    policy.sealedExclusionsFile,
  ]) {
    const sidecarPath = resolve(realTargetDir, sidecar);
    await assertNotSymlinkIfExists(sidecarPath, "stale restore sidecar");
  }
}

/**
 * A stale file too large to be re-sealed as a copy is moved aside as it is, named
 * `<name>.under-data-key`: checked to open under `sealWith` before anything is replaced.
 */
export async function assertKeptAsSealedImpl(
  realTargetDir: string,
  stale: readonly string[],
  sealWith: EncryptedStore,
  profileStateFiles: readonly string[],
): Promise<void> {
  const withCopies = new Set<string>([...profileStateFiles, ...SQLITE_SIDECARS]);
  for (const name of stale) {
    // A profile state file has been read whole by now and is kept as a sealed copy.
    if (withCopies.has(name)) continue;
    const full = resolve(realTargetDir, name);
    if ((await lstat(full)).size <= MAX_RESEALED_BY_RESTORE_BYTES) continue;
    try {
      const raw = await readRegularFileBounded(full, MAX_SEALED_COPY_BYTES, "stale state file");
      sealWith.unseal(raw.toString("utf8"), name);
    } catch {
      throw new Error(
        `"${name}" in the data folder is too large to be kept as a sealed copy and does not open as one of her sealed files, so the restore cannot set it aside. Nothing was replaced. Move it out of the data folder, then restore again.`,
      );
    }
  }
}

export async function prepareLockedRecoveryImportImpl(
  targetDataDir: string,
  decodedFiles: DecodedBackupFile[],
  storeKeyMode: "raw" | "backup-passphrase",
  options: ProfileBackupCryptoOptions,
  isPortableEncrypted: (name: string) => boolean,
): Promise<Buffer | null> {
  const lr = options.lockedRecoveryKeyring;
  if (!lr) return null;

  const resolvedTargetDir = resolve(targetDataDir);
  const existingCiphertextFiles = detectExistingCiphertextSync(resolvedTargetDir);
  const backendRes = resolveLocalSecretBackend(
    lr.secretBackend ?? {
      platform: process.platform,
      safeStorageAvailable: Boolean(lr.keyring),
      hasSecretService: Boolean(lr.keyring),
    },
  );
  if (backendRes.backend !== "os-keyring") {
    throw new KeyUnavailableError({
      reason: "keyring_unavailable",
      dataDir: resolvedTargetDir,
      existingCiphertextFiles,
    });
  }

  const probeStore = new EncryptedStore({
    dataDir: resolvedTargetDir,
    keyring: lr.keyring,
    secretBackend: lr.secretBackend,
  });
  const targetKeyringId = probeStore.getKeyringId();

  let existingKey: Buffer | null;
  try {
    existingKey = lr.keyring.getSecret(targetKeyringId);
  } catch (error) {
    throw new KeyUnavailableError({
      reason: "keyring_locked",
      dataDir: resolvedTargetDir,
      existingCiphertextFiles,
      cause: error,
    });
  }
  if (existingKey !== null && existingKey.length !== 32) {
    existingKey = null;
  }

  const hasEncryptedPayload = decodedFiles.some((f) => isPortableEncrypted(f.name));

  if (storeKeyMode === "raw") {
    if (hasEncryptedPayload) {
      const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-raw-check-"));
      try {
        await chmod(stageDir, 0o700);
        for (const file of decodedFiles) {
          if (isPortableEncrypted(file.name)) {
            await writeAtomicPrivate(join(stageDir, file.name), file.bytes);
          }
        }
        const archiveCiphertext = detectExistingCiphertextSync(stageDir);
        if (archiveCiphertext.length > 0) {
          if (!existingKey) {
            throw new KeyUnavailableError({
              reason: "key_missing_for_existing_ciphertext",
              dataDir: resolvedTargetDir,
              existingCiphertextFiles: archiveCiphertext,
              message:
                "Cannot restore a raw encrypted backup while storage is locked unless the OS keyring already holds its master key. Export a portable passphrase-encrypted .anprof backup or recover your existing key first.",
            });
          }
          const stageVerifier = new EncryptedStore({ dataDir: stageDir, key: existingKey });
          stageVerifier.verifyKeyAccess();
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    let rawModeKey = existingKey;
    if (!rawModeKey) {
      const freshKey = randomBytes(32);
      rawModeKey = freshKey;
      try {
        lr.keyring.setSecret(targetKeyringId, freshKey);
        const roundTrip = lr.keyring.getSecret(targetKeyringId);
        if (!roundTrip || roundTrip.length !== 32 || !timingSafeEqual(roundTrip, freshKey)) {
          throw new Error("OS keyring failed round-trip verification.");
        }
      } catch (error) {
        throw new KeyUnavailableError({
          reason: "keyring_locked",
          dataDir: resolvedTargetDir,
          existingCiphertextFiles,
          cause: error,
        });
      }
    }
    return Buffer.from(rawModeKey);
  }

  const backupPassphrase = requireNonEmptyPassphrase(
    options.passphrase,
    "Encrypted profile backup requires a non-empty passphrase.",
  );
  const targetKey = existingKey ? Buffer.from(existingKey) : randomBytes(32);

  if (hasEncryptedPayload) {
    await resealBackupFiles(decodedFiles, backupPassphrase, targetKey, isPortableEncrypted);
  }

  try {
    lr.keyring.setSecret(targetKeyringId, targetKey);
    const roundTrip = lr.keyring.getSecret(targetKeyringId);
    if (!roundTrip || roundTrip.length !== 32 || !timingSafeEqual(roundTrip, targetKey)) {
      throw new Error("OS keyring failed round-trip verification.");
    }
  } catch (error) {
    throw new KeyUnavailableError({
      reason: "keyring_locked",
      dataDir: resolvedTargetDir,
      existingCiphertextFiles,
      cause: error,
    });
  }
  return targetKey;
}

const TRANSIENT_ROLLBACK_ERRNO_CODES = new Set([
  "EBUSY",
  "EAGAIN",
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
  "ETXTBSY",
]);

export function isTransientRollbackError(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth += 1) {
    if (typeof cur === "object") {
      const code = (cur as { code?: unknown }).code;
      if (typeof code === "string" && TRANSIENT_ROLLBACK_ERRNO_CODES.has(code)) return true;
      cur = (cur as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

const mixedRestoreWarningsByDir = new Map<string, ProfileRestoreMixedStateWarning>();

const RESTORE_FAILED_JOURNAL_RE = /^restore-failed-(\d+)\.json$/;

function sanitizeRestoreWarning(
  warning: ProfileRestoreMixedStateWarning,
): ProfileRestoreMixedStateWarning {
  const safeFiles = [...new Set(warning.failedFiles.map((f) => basename(f)).filter(Boolean))].sort();
  return {
    detectedAt: warning.detectedAt,
    reason: withoutSecrets(warning.reason).slice(0, 400),
    failedFiles: safeFiles,
    journalFile: warning.journalFile ? basename(warning.journalFile) : null,
    recoveryCopiesDir: warning.recoveryCopiesDir ? basename(warning.recoveryCopiesDir) : null,
  };
}

export function recordMixedRestoreWarningImpl(
  targetDataDir: string,
  warning: ProfileRestoreMixedStateWarning,
): ProfileRestoreMixedStateWarning {
  const safe = sanitizeRestoreWarning(warning);
  mixedRestoreWarningsByDir.set(resolve(targetDataDir), safe);
  return safe;
}

function fallbackTimestampIso(filePath: string): string {
  try {
    const mtimeMs = statSync(filePath).mtimeMs;
    if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
      return new Date(mtimeMs).toISOString();
    }
  } catch {
    // Fall through to current time if stat fails.
  }
  return new Date().toISOString();
}

function validNonEpochIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) return null;
  return trimmed;
}

export async function clearMixedRestoreWarningImpl(targetDataDir: string): Promise<void> {
  const key = resolve(targetDataDir);
  mixedRestoreWarningsByDir.delete(key);
  const backupsRoot = join(key, PRE_RESTORE_BACKUPS_DIR);
  try {
    const names = await readdir(backupsRoot);
    for (const name of names) {
      if (RESTORE_FAILED_JOURNAL_RE.test(name) || name === RESTORE_MIXED_WARNING_FILE) {
        await rm(join(backupsRoot, name), { force: true }).catch(() => undefined);
      }
    }
    const journalPath = join(backupsRoot, RESTORE_JOURNAL_FILE);
    const dismissedPath = join(backupsRoot, RESTORE_WARNING_DISMISSED_FILE);
    if (names.includes(RESTORE_JOURNAL_FILE)) {
      // Keep restore-in-progress.json intact so the next startup still completes recovery,
      // while recording that the user dismissed the banner for this specific journal.
      const rawJournal = await readRegularFileBounded(
        journalPath,
        MAX_SINGLE_FILE_BYTES,
        "restore journal",
      ).catch(() => null);
      if (rawJournal) {
        await writeAtomicPrivate(
          dismissedPath,
          Buffer.from(
            JSON.stringify(
              {
                version: 1,
                dismissedAt: new Date().toISOString(),
                dismissedJournalSha256: sha256Hex(rawJournal),
              },
              null,
              2,
            ),
            "utf8",
          ),
        ).catch(() => undefined);
      }
    } else if (names.includes(RESTORE_WARNING_DISMISSED_FILE)) {
      await rm(dismissedPath, { force: true }).catch(() => undefined);
    }
  } catch {
    // No pre-restore-backups directory or unreadable; ignore cleanly.
  }
}

export async function persistMixedRestoreWarningFile(
  backupsRoot: string,
  warning: ProfileRestoreMixedStateWarning,
): Promise<void> {
  const safe = sanitizeRestoreWarning(warning);
  await writeAtomicPrivate(
    join(backupsRoot, RESTORE_MIXED_WARNING_FILE),
    Buffer.from(JSON.stringify(safe, null, 2), "utf8"),
  ).catch(() => undefined);
  await rm(join(backupsRoot, RESTORE_WARNING_DISMISSED_FILE), { force: true }).catch(
    () => undefined,
  );
}

function parseStandaloneMixedWarning(
  backupsRoot: string,
  fileName: string,
): ProfileRestoreMixedStateWarning | null {
  const fullPath = join(backupsRoot, fileName);
  try {
    const raw = readFileSync(fullPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const detectedAt = validNonEpochIso(parsed["detectedAt"]) ?? fallbackTimestampIso(fullPath);
    const reason =
      typeof parsed["reason"] === "string" && parsed["reason"].trim()
        ? parsed["reason"]
        : "An interrupted profile restore could not finish rolling back. Your profile may contain a mix of old and new files.";
    const failedFiles = Array.isArray(parsed["failedFiles"])
      ? parsed["failedFiles"].filter((item): item is string => typeof item === "string")
      : [];
    return sanitizeRestoreWarning({
      detectedAt,
      reason,
      failedFiles,
      journalFile: typeof parsed["journalFile"] === "string" ? parsed["journalFile"] : null,
      recoveryCopiesDir:
        typeof parsed["recoveryCopiesDir"] === "string" ? parsed["recoveryCopiesDir"] : null,
    });
  } catch {
    return null;
  }
}

function parseFailedJournalWarning(
  backupsRoot: string,
  journalFile: string,
): ProfileRestoreMixedStateWarning | null {
  const fullPath = join(backupsRoot, journalFile);
  try {
    const raw = readFileSync(fullPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const embedded = parsed["mixedWarning"];
    if (embedded && typeof embedded === "object") {
      const rec = embedded as Record<string, unknown>;
      const detectedAt =
        validNonEpochIso(rec["detectedAt"]) ??
        validNonEpochIso(parsed["startedAt"]) ??
        fallbackTimestampIso(fullPath);
      const reason =
        typeof rec["reason"] === "string"
          ? rec["reason"]
          : "An interrupted profile restore could not finish rolling back.";
      const failedFiles = Array.isArray(rec["failedFiles"])
        ? rec["failedFiles"].filter((item): item is string => typeof item === "string")
        : [];
      return sanitizeRestoreWarning({
        detectedAt,
        reason,
        failedFiles,
        journalFile,
        recoveryCopiesDir:
          typeof parsed["snapshotDirName"] === "string" ? parsed["snapshotDirName"] : null,
      });
    }
    const hadFiles = Array.isArray(parsed["hadFiles"])
      ? parsed["hadFiles"].filter((item): item is string => typeof item === "string")
      : [];
    const restoreNames = Array.isArray(parsed["restoreNames"])
      ? parsed["restoreNames"].filter((item): item is string => typeof item === "string")
      : [];
    const tsMatch = RESTORE_FAILED_JOURNAL_RE.exec(journalFile);
    const detectedMs = tsMatch ? Number(tsMatch[1]) : 0;
    return sanitizeRestoreWarning({
      detectedAt:
        Number.isFinite(detectedMs) && detectedMs > 0
          ? new Date(detectedMs).toISOString()
          : fallbackTimestampIso(fullPath),
      reason:
        "An interrupted profile restore could not complete rollback. Your profile may contain a mix of old and new files.",
      failedFiles: [...hadFiles, ...restoreNames],
      journalFile,
      recoveryCopiesDir:
        typeof parsed["snapshotDirName"] === "string" ? parsed["snapshotDirName"] : null,
    });
  } catch {
    return null;
  }
}

function isInProgressWarningDismissed(backupsRoot: string, rawJournal: Buffer): boolean {
  const dismissedPath = join(backupsRoot, RESTORE_WARNING_DISMISSED_FILE);
  if (!existsSync(dismissedPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(dismissedPath, "utf8")) as Record<string, unknown>;
    const savedHash = parsed["dismissedJournalSha256"];
    return typeof savedHash === "string" && savedHash === sha256Hex(rawJournal);
  } catch {
    return false;
  }
}

export function readMixedRestoreWarningSyncImpl(
  targetDataDir: string,
): ProfileRestoreMixedStateWarning | null {
  const key = resolve(targetDataDir);
  const inMemory = mixedRestoreWarningsByDir.get(key);
  if (inMemory) return inMemory;
  const backupsRoot = join(key, PRE_RESTORE_BACKUPS_DIR);
  if (!existsSync(backupsRoot)) return null;
  try {
    const names = readdirSync(backupsRoot);
    if (names.includes(RESTORE_MIXED_WARNING_FILE)) {
      const standalone = parseStandaloneMixedWarning(backupsRoot, RESTORE_MIXED_WARNING_FILE);
      if (standalone) return standalone;
    }
    const failedJournals = names
      .filter((name) => RESTORE_FAILED_JOURNAL_RE.test(name))
      .sort((a, b) => {
        const ta = Number(RESTORE_FAILED_JOURNAL_RE.exec(a)?.[1] ?? "0");
        const tb = Number(RESTORE_FAILED_JOURNAL_RE.exec(b)?.[1] ?? "0");
        return tb - ta;
      });
    const latest = failedJournals[0];
    if (latest) return parseFailedJournalWarning(backupsRoot, latest);
    if (names.includes(RESTORE_JOURNAL_FILE)) {
      const journalPath = join(backupsRoot, RESTORE_JOURNAL_FILE);
      const rawJournalBuf = readFileSync(journalPath);
      if (isInProgressWarningDismissed(backupsRoot, rawJournalBuf)) {
        return null;
      }
      let startedAtIso: string | null = null;
      let snapshotDirName: string | null = null;
      try {
        const parsed = JSON.parse(rawJournalBuf.toString("utf8")) as Record<string, unknown>;
        startedAtIso = validNonEpochIso(parsed["startedAt"]);
        if (typeof parsed["snapshotDirName"] === "string" && parsed["snapshotDirName"].trim()) {
          snapshotDirName = parsed["snapshotDirName"].trim();
        }
      } catch {
        // Fall through to file mtime below.
      }
      return sanitizeRestoreWarning({
        detectedAt: startedAtIso ?? fallbackTimestampIso(journalPath),
        reason:
          "A previous profile restore was interrupted and has not finished rolling back yet. Your profile may contain a mix of old and new files.",
        failedFiles: [],
        journalFile: RESTORE_JOURNAL_FILE,
        recoveryCopiesDir: snapshotDirName,
      });
    }
  } catch {
    return null;
  }
  return null;
}

export async function persistMixedWarningInFailedJournal(
  failedJournalPath: string,
  rawJournal: Buffer,
  warning: ProfileRestoreMixedStateWarning,
): Promise<void> {
  try {
    const parsed = JSON.parse(rawJournal.toString("utf8")) as Record<string, unknown>;
    const updated = {
      ...parsed,
      mixedWarning: sanitizeRestoreWarning(warning),
    };
    await writeAtomicPrivate(failedJournalPath, Buffer.from(JSON.stringify(updated, null, 2), "utf8"));
  } catch {
    // Keep the renamed restore-failed-<ts>.json intact even if annotation fails.
  }
}
