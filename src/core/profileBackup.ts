import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import {
  chmod,
  constants as fsConstants,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import type { ProfileBackupSummary, ProfileRestoreResult } from "../shared/settings.ts";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  KEY_SLOTS_FILE,
  KeyUnavailableError,
  SELF_CHECKED_SEALED_FILES,
  type KeyringSecretBackend,
} from "./encryptedStore.ts";
import {
  isRecoveryEnvelopeTarget,
  quarantineLockedDataDir,
  type QuarantineLockedDataDirResult,
} from "./keyRecovery.ts";
import { isInside } from "./riskRules.ts";
import { resolveLocalSecretBackend, type LocalSecretBackendProbe } from "./secrets.ts";
import { localCopySealer, SNAPSHOT_KEY_FILE } from "./snapshotVault.ts";

export type { ProfileBackupSummary, ProfileRestoreResult };

export const PROFILE_BACKUP_MAGIC = "ASTRANAVI_PROFILE_V1";
export const PROFILE_BACKUP_ENC_MAGIC = "ASTRANAVI_PROFILE_ENC_V1";
export const MAX_ARCHIVE_COMPRESSED_BYTES = 64 * 1024 * 1024;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_BASE64_LEN = Math.ceil((MAX_SINGLE_FILE_BYTES * 4) / 3) + 8;
const SCRYPT_PARAMS = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;
/**
 * Sealed listener and A2A state: listener tokens (config-secrets.enc), issued client
 * tokens, and this node's A2A identity and enrolled peers. Without them a restored profile
 * has listeners that refuse to start, revoked clients, and a new A2A identity no peer knows.
 */
const SEALED_LISTENER_FILES = [
  "config-secrets.enc",
  "listener-clients.enc",
  "a2a-identity.enc",
  "a2a-peers.enc",
] as const;
/**
 * Her lists kept sealed (`SealedDocument`) instead of as the plain .json files an older
 * version wrote: her agenda, reminders, missions and the habits she noticed.
 */
const SEALED_STATE_FILES = ["agenda.enc", "reminders.enc", "missions.enc", "routines.enc"] as const;
/**
 * The rest of her sealed state (`SealedDocument`): the conversation in progress, the journal
 * of exchanges not yet written up, the skills she compiled, what waits in the offline outbox,
 * and the MCP tool pins (without them a changed server would be pinned afresh, not refused).
 */
const SEALED_SESSION_FILES = [
  "conversation.enc",
  "journal.enc",
  "compiled-skills.enc",
  "offline-outbox.enc",
  "mcp-tools.lock.enc",
] as const;
const PORTABLE_ENCRYPTED_FILES = new Set<string>([
  "memory.enc",
  "conversations.enc",
  "her.db",
  "content-key.enc",
  ...SEALED_LISTENER_FILES,
  ...SEALED_STATE_FILES,
  ...SEALED_SESSION_FILES,
]);

export interface ProfileBackupCryptoOptions {
  passphrase?: string;
  allowUnencryptedLegacy?: boolean;
  encryptedStore?: EncryptedStore;
  targetEncryptedStore?: EncryptedStore;
  lockedRecoveryKeyring?: {
    keyring: KeyringSecretBackend;
    secretBackend?: LocalSecretBackendProbe;
  };
}

export const PROFILE_STATE_FILES = [
  "config.json",
  "memory.json",
  "memory.enc",
  "conversations.enc",
  "exclusions.json",
  "standing-orders.json",
  "agenda.json",
  "reminders.json",
  "missions.json",
  "routines.json",
  "play-log.json",
  "her.db",
  "key-slots.json",
  // The key her.db's keyed digests are made with (sealedColumns.ts); without it they mean nothing.
  "content-key.enc",
  // The settings' secrets (config-secrets.enc, kept out of config.json once sealed), issued
  // client tokens, and the A2A identity and peers.
  ...SEALED_LISTENER_FILES,
  ...SEALED_STATE_FILES,
  ...SEALED_SESSION_FILES,
] as const;

const ALLOWED_FILENAMES = new Set<string>(PROFILE_STATE_FILES);

const EncryptedProfileSchema = z.object({
  magic: z.literal(PROFILE_BACKUP_ENC_MAGIC),
  version: z.literal(1),
  alg: z.literal("aes-256-gcm"),
  salt: z.string().min(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
});

const BackupFileSchema = z.object({
  name: z.string().min(1).max(64),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  bytes: z.number().int().min(0).max(MAX_SINGLE_FILE_BYTES),
  dataBase64: z.string().max(MAX_BASE64_LEN),
});

const ProfileBackupSchema = z.object({
  magic: z.literal(PROFILE_BACKUP_MAGIC),
  version: z.literal(1),
  exportedAt: z.string().min(1).max(64),
  storeKeyMode: z.enum(["raw", "backup-passphrase"]).optional(),
  files: z.array(BackupFileSchema).max(32),
});

function requireNonEmptyPassphrase(passphrase: unknown, message: string): string {
  if (typeof passphrase !== "string" || passphrase.trim().length === 0) {
    throw new Error(message);
  }
  return passphrase;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function digestMatches(expectedHex: string, actualBytes: Buffer): boolean {
  const clean = expectedHex.trim().toLowerCase();
  const actualHex = sha256Hex(actualBytes);
  const a = Buffer.from(clean, "hex");
  const b = Buffer.from(actualHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function assertNotSymlinkIfExists(path: string, label: string): Promise<void> {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink ${label}: "${basename(path)}".`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const st = await lstat(filePath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refused symlink ${label}: "${basename(filePath)}".`);
  }
  if (!st.isFile()) {
    throw new Error(`Refused non-regular ${label}: "${basename(filePath)}".`);
  }
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const nonBlock = fsConstants.O_NONBLOCK ?? 0;
  const handle = await open(filePath, fsConstants.O_RDONLY | noFollow | nonBlock);
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new Error(`Refused non-regular ${label}: "${basename(filePath)}".`);
    }
    if (fdStat.size > maxBytes) {
      throw new Error(
        `${label} "${basename(filePath)}" (${fdStat.size} bytes) exceeds ${maxBytes} byte limit.`,
      );
    }
    const buf = await handle.readFile();
    if (buf.length > maxBytes) {
      throw new Error(
        `${label} "${basename(filePath)}" (${buf.length} bytes) exceeds ${maxBytes} byte limit.`,
      );
    }
    return buf;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readArchiveBounded(archivePath: string): Promise<Buffer> {
  return readRegularFileBounded(archivePath, MAX_ARCHIVE_COMPRESSED_BYTES, "profile archive");
}

async function writeAtomicPrivate(targetPath: string, bytes: Buffer): Promise<void> {
  await assertNotSymlinkIfExists(targetPath, "restore target");
  const tmpPath = `${targetPath}.${randomBytes(8).toString("hex")}.tmp`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
      0o600,
    );
    await handle.writeFile(bytes);
    await handle.close();
    handle = null;
    await chmod(tmpPath, 0o600).catch(() => undefined);
    await rename(tmpPath, targetPath);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Where a restore keeps a copy of everything it is about to replace. */
export const PRE_RESTORE_BACKUPS_DIR = "pre-restore-backups";
/** One restore's folder there: random, so its name does not say when the restore was. */
const PRE_RESTORE_DIR_RE = /^r-[0-9a-f]{32}$/;
/** A sealed copy is named after the file it is a copy of, with this added. */
export const PRE_RESTORE_SEALED_SUFFIX = ".copy.enc";
/** What `writeAtomicPrivate` leaves behind when it is cut short. */
const ATOMIC_WRITE_LEFTOVER_RE = /\.[0-9a-f]{16}\.tmp$/;
const PRE_RESTORE_PURPOSE = "pre-restore-backups";
/** A sealed copy is JSON with base64 in it: about a third larger than the file it holds. */
const MAX_SEALED_COPY_BYTES = MAX_SINGLE_FILE_BYTES * 2;

function newPreRestoreDirName(): string {
  return `r-${randomBytes(16).toString("hex")}`;
}

/** Ties a sealed copy to its folder and its name, so one cannot stand in for another. */
function preRestoreContext(dirName: string, name: string): string {
  return `pre-restore:${dirName}:${name}`;
}

/**
 * Writes `bytes` into the restore's folder `backupDir` as the sealed copy of `name`, and
 * reads it back: it may be the only copy left of what the restore replaces.
 */
async function writeSealedPreRestoreCopy(
  sealer: EncryptedStore,
  backupDir: string,
  name: string,
  bytes: Buffer,
): Promise<void> {
  const context = preRestoreContext(basename(backupDir), name);
  const target = join(backupDir, `${name}${PRE_RESTORE_SEALED_SUFFIX}`);
  await writeAtomicPrivate(
    target,
    Buffer.from(JSON.stringify(sealer.seal(bytes, context)), "utf8"),
  );
  const written = await readRegularFileBounded(target, MAX_SEALED_COPY_BYTES, "pre-restore copy");
  if (!sealer.unseal(written.toString("utf8"), context).equals(bytes)) {
    await rm(target, { force: true }).catch(() => undefined);
    throw new Error(`The sealed copy of "${name}" did not read back as it was written.`);
  }
}

/**
 * The bytes of `name` as they were before the restore that made `backupDir` (the
 * `backupSnapshotDir` a restore returns). Throws when the copy is missing, was changed, or
 * `encryptedStore` cannot open it.
 */
export async function readPreRestoreBackupFile(
  encryptedStore: EncryptedStore,
  backupDir: string,
  name: string,
): Promise<Buffer> {
  const sealer = localCopySealer(encryptedStore, PRE_RESTORE_PURPOSE, dirname(backupDir), false);
  const raw = await readRegularFileBounded(
    join(backupDir, `${name}${PRE_RESTORE_SEALED_SUFFIX}`),
    MAX_SEALED_COPY_BYTES,
    "pre-restore copy",
  );
  return sealer.unseal(raw.toString("utf8"), preRestoreContext(basename(backupDir), name));
}

/**
 * Seals what an older version left readable under `pre-restore-backups/`: each restore's
 * folder gets a name that no longer says when the restore was, every file in it that is not a
 * sealed copy yet becomes one (written, read back, and only then is the readable file
 * removed), and half-written leftovers are removed. Safe to run again after being cut short.
 * Throws `KeyUnavailableError`, having changed nothing, when `encryptedStore` cannot unlock;
 * any other failure is counted and that file is left for the next run.
 */
export async function sealPreRestoreBackups(
  dataDir: string,
  encryptedStore: EncryptedStore,
): Promise<{ sealed: number; failed: number }> {
  const root = join(dataDir, PRE_RESTORE_BACKUPS_DIR);
  const result = { sealed: 0, failed: 0 };
  let folders: string[];
  try {
    if (!(await lstat(root)).isDirectory()) return result;
    folders = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }

  const readable = async (dir: string): Promise<string[]> =>
    (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && !entry.name.endsWith(PRE_RESTORE_SEALED_SUFFIX))
      .map((entry) => entry.name);

  // Nothing is renamed, written or removed before it is known that the key is there.
  let anythingToDo = false;
  for (const folder of folders) {
    if (!PRE_RESTORE_DIR_RE.test(folder) || (await readable(join(root, folder))).length > 0) {
      anythingToDo = true;
      break;
    }
  }
  if (!anythingToDo) return result;
  const sealer = localCopySealer(encryptedStore, PRE_RESTORE_PURPOSE, root);

  for (const folder of folders) {
    try {
      let dir = join(root, folder);
      if (!PRE_RESTORE_DIR_RE.test(folder)) {
        // Renamed first: a sealed copy is tied to the name of the folder it is in.
        const renamed = join(root, newPreRestoreDirName());
        await rename(dir, renamed);
        dir = renamed;
      }
      for (const name of await readable(dir)) {
        const path = join(dir, name);
        try {
          if (!ATOMIC_WRITE_LEFTOVER_RE.test(name)) {
            const bytes = await readRegularFileBounded(
              path,
              MAX_SINGLE_FILE_BYTES,
              "pre-restore copy",
            );
            await writeSealedPreRestoreCopy(sealer, dir, name, bytes);
            result.sealed += 1;
          }
          await rm(path, { force: true });
        } catch {
          result.failed += 1;
        }
      }
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

function encryptBackupJson(plainJson: string, passphrase: string): string {
  const validPassphrase = requireNonEmptyPassphrase(
    passphrase,
    "Profile backup passphrase cannot be empty or whitespace-only.",
  );
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = scryptSync(validPassphrase, salt, 32, SCRYPT_PARAMS);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plainJson, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    magic: PROFILE_BACKUP_ENC_MAGIC,
    version: 1 as const,
    alg: "aes-256-gcm" as const,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
}

function decryptBackupJson(
  enc: z.infer<typeof EncryptedProfileSchema>,
  passphrase: string | undefined,
): unknown {
  const validPassphrase = requireNonEmptyPassphrase(
    passphrase,
    "Encrypted profile backup requires a non-empty passphrase.",
  );
  const salt = Buffer.from(enc.salt, "base64");
  const iv = Buffer.from(enc.iv, "base64");
  const tag = Buffer.from(enc.tag, "base64");
  const ciphertext = Buffer.from(enc.ciphertext, "base64");
  if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted profile backup parameters.");
  }
  const key = scryptSync(validPassphrase, salt, 32, SCRYPT_PARAMS);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(plain);
}

async function assertSqliteFilesSafe(dataDir: string): Promise<void> {
  for (const [name, label] of [
    ["her.db", "SQLite database"],
    ["her.db-wal", "SQLite WAL file"],
    ["her.db-shm", "SQLite SHM file"],
  ] as const) {
    const candidate = join(dataDir, name);
    try {
      const st = await lstat(candidate);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink ${label}: "${name}".`);
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular ${label}: "${name}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function readConsolidatedHerDb(sourceDataDir: string): Promise<Buffer | null> {
  const dbPath = join(sourceDataDir, "her.db");
  let dbBytes: Buffer;
  try {
    dbBytes = await readRegularFileBounded(dbPath, MAX_SINGLE_FILE_BYTES, "state file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  const walPath = join(sourceDataDir, "her.db-wal");
  let walBytes: Buffer | null = null;
  try {
    const candidateWal = await readRegularFileBounded(
      walPath,
      MAX_SINGLE_FILE_BYTES,
      "SQLite WAL file",
    );
    if (candidateWal.length > 0) {
      walBytes = candidateWal;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (!walBytes) {
    return dbBytes;
  }

  const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-wal-"));
  let tmpDb: DatabaseSync | null = null;
  try {
    await chmod(stageDir, 0o700);
    const tmpDbPath = join(stageDir, "her.db");
    await writeAtomicPrivate(tmpDbPath, dbBytes);
    await writeAtomicPrivate(`${tmpDbPath}-wal`, walBytes);
    tmpDb = new DatabaseSync(tmpDbPath);
    tmpDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    tmpDb.close();
    tmpDb = null;
    return await readRegularFileBounded(tmpDbPath, MAX_SINGLE_FILE_BYTES, "consolidated SQLite DB");
  } finally {
    if (tmpDb) {
      try {
        tmpDb.close();
      } catch {
        // ignore close errors
      }
    }
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Bundles user companion state (config, memory, standing orders, agenda, reminders,
 * missions, routines, play log, and SQLite DB) into one mandatory passphrase-encrypted,
 * gzipped, SHA-256 verified archive.
 */
export async function exportProfileBackup(
  sourceDataDir: string,
  archivePath: string,
  options: ProfileBackupCryptoOptions = {},
): Promise<ProfileBackupSummary> {
  const passphrase = requireNonEmptyPassphrase(
    options.passphrase,
    "Profile backup passphrase is required and cannot be empty or whitespace-only.",
  );
  await assertNotSymlinkIfExists(sourceDataDir, "source data directory");
  await assertSqliteFilesSafe(sourceDataDir);

  if (options.encryptedStore) {
    options.encryptedStore.verifyKeyAccess();
  }

  const packed: z.infer<typeof BackupFileSchema>[] = [];
  const skipped: { name: string; why: string }[] = [];
  let totalBytes = 0;

  for (const name of PROFILE_STATE_FILES) {
    // Re-sealed backups are self-contained; the key slots only open the files as stored here.
    if (name === KEY_SLOTS_FILE && options.encryptedStore) continue;
    const full = join(sourceDataDir, name);
    let raw: Buffer;
    if (name === "her.db") {
      const consolidated = await readConsolidatedHerDb(sourceDataDir);
      if (consolidated === null) continue;
      raw = consolidated;
    } else {
      try {
        raw = await readRegularFileBounded(full, MAX_SINGLE_FILE_BYTES, "state file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
    // Her daemon starts with a damaged one of these and only refuses its feature until it is
    // reset; re-sealing it for the backup would fail the whole export, so it is left out.
    if (
      options.encryptedStore &&
      SELF_CHECKED_SEALED_FILES.has(name) &&
      !opensWith(options.encryptedStore, raw, name)
    ) {
      skipped.push({ name, why: SELF_CHECKED_SKIP_REASONS[name] ?? "it no longer opens" });
      continue;
    }
    totalBytes += raw.length;
    if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error("Total exported profile size exceeds safe archive limit.");
    }
    packed.push({
      name,
      sha256: sha256Hex(raw),
      bytes: raw.length,
      dataBase64: raw.toString("base64"),
    });
  }

  if (options.encryptedStore) {
    const resealTargets = packed.filter((entry) => PORTABLE_ENCRYPTED_FILES.has(entry.name));
    if (resealTargets.length > 0) {
      const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-export-"));
      try {
        await chmod(stageDir, 0o700);
        for (const entry of resealTargets) {
          await writeAtomicPrivate(join(stageDir, entry.name), Buffer.from(entry.dataBase64, "base64"));
        }
        const stageEnc = options.encryptedStore.cloneForStaging(stageDir);
        await stageEnc.rotateKey(passphrase);

        totalBytes = 0;
        for (const entry of packed) {
          if (PORTABLE_ENCRYPTED_FILES.has(entry.name)) {
            const resealed = await readRegularFileBounded(
              join(stageDir, entry.name),
              MAX_SINGLE_FILE_BYTES,
              "staged encrypted file",
            );
            entry.bytes = resealed.length;
            entry.sha256 = sha256Hex(resealed);
            entry.dataBase64 = resealed.toString("base64");
          }
          totalBytes += entry.bytes;
          if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
            throw new Error("Total exported profile size exceeds safe archive limit.");
          }
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  const storeKeyMode: "raw" | "backup-passphrase" = options.encryptedStore
    ? "backup-passphrase"
    : "raw";
  const exportedAt = new Date().toISOString();
  const payload = {
    magic: PROFILE_BACKUP_MAGIC,
    version: 1 as const,
    exportedAt,
    storeKeyMode,
    files: packed,
  };
  const jsonText = encryptBackupJson(JSON.stringify(payload), passphrase);
  const compressed = gzipSync(Buffer.from(jsonText, "utf8"), { level: 6 });

  await mkdir(dirname(archivePath), { recursive: true, mode: 0o700 });
  await writeAtomicPrivate(archivePath, compressed);

  return {
    version: 1,
    exportedAt,
    storeKeyMode,
    files: packed.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
    totalBytes,
    ...(skipped.length > 0 ? { skipped } : {}),
  };
}

/** Why a self-checked sealed file that does not open was left out of a backup. */
const SELF_CHECKED_SKIP_REASONS: Readonly<Record<string, string>> = {
  "mcp-tools.lock.enc":
    "The MCP tool pins no longer open, so they were left out. Start them over with " +
    "astra mcp reset-pins --yes, then approve each MCP server's tools again.",
};

function opensWith(store: EncryptedStore, raw: Buffer, name: string): boolean {
  try {
    store.unseal(raw.toString("utf8"), name);
    return true;
  } catch {
    return false;
  }
}

function parseAndVerifyArchive(
  rawGzip: Buffer,
  options: ProfileBackupCryptoOptions = {},
): {
  summary: ProfileBackupSummary;
  decodedFiles: { name: string; bytes: Buffer }[];
  storeKeyMode: "raw" | "backup-passphrase";
} {
  if (rawGzip.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new Error(
      `Invalid profile archive: compressed size exceeds ${MAX_ARCHIVE_COMPRESSED_BYTES} bytes.`,
    );
  }
  let plain: Buffer;
  try {
    plain = gunzipSync(rawGzip, { maxOutputLength: MAX_ARCHIVE_UNCOMPRESSED_BYTES });
  } catch (error) {
    throw new Error(
      `Invalid profile archive: could not decompress cleanly (${error instanceof Error ? error.message : String(error)}).`,
      { cause: error },
    );
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new Error("Invalid profile archive: corrupted JSON manifest.");
  }

  const encCheck = EncryptedProfileSchema.safeParse(rawJson);
  if (encCheck.success) {
    rawJson = decryptBackupJson(encCheck.data, options.passphrase);
  } else {
    const legacyCheck = ProfileBackupSchema.safeParse(rawJson);
    if (legacyCheck.success && options.allowUnencryptedLegacy !== true) {
      throw new Error(
        "Unencrypted profile backups (ASTRANAVI_PROFILE_V1) are rejected by default; pass allowUnencryptedLegacy: true only for legacy v1.0 migration.",
      );
    }
  }

  const parsed = ProfileBackupSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new Error(`Invalid profile archive schema: ${parsed.error.message}`);
  }

  const decodedFiles: { name: string; bytes: Buffer }[] = [];
  const summaryFiles: ProfileBackupSummary["files"] = [];
  const seenNames = new Set<string>();
  let totalBytes = 0;

  for (const entry of parsed.data.files) {
    if (
      basename(entry.name) !== entry.name ||
      entry.name.includes("..") ||
      entry.name.includes("/") ||
      entry.name.includes("\\") ||
      entry.name.includes(":") ||
      entry.name.includes("\0") ||
      !ALLOWED_FILENAMES.has(entry.name)
    ) {
      throw new Error(`Unsafe or unsupported profile entry: "${entry.name}".`);
    }
    if (seenNames.has(entry.name)) {
      throw new Error(`Duplicate entry "${entry.name}" in profile archive.`);
    }
    seenNames.add(entry.name);

    const bytes = Buffer.from(entry.dataBase64, "base64");
    if (
      bytes.length > MAX_SINGLE_FILE_BYTES ||
      bytes.length !== entry.bytes ||
      !digestMatches(entry.sha256, bytes)
    ) {
      throw new Error(`Integrity check failed for "${entry.name}" in profile archive.`);
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Profile archive unpacked size exceeds ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} byte safety cap.`,
      );
    }
    decodedFiles.push({ name: entry.name, bytes });
    summaryFiles.push({ name: entry.name, bytes: bytes.length, sha256: entry.sha256 });
  }

  const storeKeyMode = parsed.data.storeKeyMode ?? "raw";
  return {
    summary: {
      version: 1,
      exportedAt: parsed.data.exportedAt,
      storeKeyMode,
      files: summaryFiles,
      totalBytes,
    },
    decodedFiles,
    storeKeyMode,
  };
}

export async function inspectProfileBackup(
  archivePath: string,
  options: ProfileBackupCryptoOptions = {},
): Promise<ProfileBackupSummary> {
  const rawGzip = await readArchiveBounded(archivePath);
  return parseAndVerifyArchive(rawGzip, options).summary;
}

async function preflightRestoreTargetDir(
  targetDataDir: string,
  decodedFiles: readonly { name: string; bytes: Buffer }[],
  isLockedRecovery: boolean,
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

  for (const name of [...PROFILE_STATE_FILES, "her.db-wal", "her.db-shm"]) {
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

  for (const sidecar of ["her.db-wal", "her.db-shm", "memory.json"]) {
    const sidecarPath = resolve(realTargetDir, sidecar);
    await assertNotSymlinkIfExists(sidecarPath, "stale restore sidecar");
  }
}

async function prepareLockedRecoveryImport(
  targetDataDir: string,
  decodedFiles: { name: string; bytes: Buffer }[],
  storeKeyMode: "raw" | "backup-passphrase",
  options: ProfileBackupCryptoOptions,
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

  const hasEncryptedPayload = decodedFiles.some((f) => PORTABLE_ENCRYPTED_FILES.has(f.name));

  if (storeKeyMode === "raw") {
    if (hasEncryptedPayload) {
      const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-raw-check-"));
      try {
        await chmod(stageDir, 0o700);
        for (const file of decodedFiles) {
          if (PORTABLE_ENCRYPTED_FILES.has(file.name)) {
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
    const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-import-"));
    try {
      await chmod(stageDir, 0o700);
      for (const file of decodedFiles) {
        if (PORTABLE_ENCRYPTED_FILES.has(file.name)) {
          await writeAtomicPrivate(join(stageDir, file.name), file.bytes);
        }
      }
      const stageEnc = new EncryptedStore({ dataDir: stageDir, passphrase: backupPassphrase });
      stageEnc.verifyKeyAccess();
      await stageEnc.rotateKey(targetKey);
      for (const file of decodedFiles) {
        if (PORTABLE_ENCRYPTED_FILES.has(file.name)) {
          file.bytes = await readRegularFileBounded(
            join(stageDir, file.name),
            MAX_SINGLE_FILE_BYTES,
            "re-sealed restore file",
          );
        }
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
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

/**
 * Validates archive magic, bounded gzip output, schema, filenames, duplicates, and per-file
 * SHA-256 BEFORE modifying any state, guards against symlinks/traversal, snapshots existing
 * files into a new folder under `pre-restore-backups/`, and atomically restores with rollback
 * on failure.
 *
 * With a store to seal with (`targetEncryptedStore`, or the key a locked recovery puts in the
 * keyring) every one of those copies is a sealed envelope, `her.db` and its side files
 * included, and the folder's name is random; `readPreRestoreBackupFile` opens one. Without
 * a store (test rigs) the copies are the files as they were.
 */
export async function importProfileBackup(
  archivePath: string,
  targetDataDir: string,
  options: ProfileBackupCryptoOptions = {},
): Promise<ProfileRestoreResult> {
  const rawGzip = await readArchiveBounded(archivePath);
  const { summary, decodedFiles, storeKeyMode } = parseAndVerifyArchive(rawGzip, options);

  await preflightRestoreTargetDir(
    targetDataDir,
    decodedFiles,
    Boolean(options.lockedRecoveryKeyring),
  );

  let lockedRecoveryKey: Buffer | null = null;
  if (options.lockedRecoveryKeyring) {
    lockedRecoveryKey = await prepareLockedRecoveryImport(
      targetDataDir,
      decodedFiles,
      storeKeyMode,
      options,
    );
  } else if (options.targetEncryptedStore) {
    options.targetEncryptedStore.verifyKeyAccess();
    const targetMaterial = options.targetEncryptedStore.getStagingKeyMaterial();
    if (
      storeKeyMode === "backup-passphrase" &&
      decodedFiles.some((f) => PORTABLE_ENCRYPTED_FILES.has(f.name))
    ) {
      const backupPassphrase = requireNonEmptyPassphrase(
        options.passphrase,
        "Encrypted profile backup requires a non-empty passphrase.",
      );
      const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-import-"));
      try {
        await chmod(stageDir, 0o700);
        for (const file of decodedFiles) {
          if (PORTABLE_ENCRYPTED_FILES.has(file.name)) {
            await writeAtomicPrivate(join(stageDir, file.name), file.bytes);
          }
        }
        const stageEnc = new EncryptedStore({ dataDir: stageDir, passphrase: backupPassphrase });
        stageEnc.verifyKeyAccess();
        await stageEnc.rotateKey(
          targetMaterial.mode === "passphrase" ? targetMaterial.passphrase : targetMaterial.key,
        );
        for (const file of decodedFiles) {
          if (PORTABLE_ENCRYPTED_FILES.has(file.name)) {
            file.bytes = await readRegularFileBounded(
              join(stageDir, file.name),
              MAX_SINGLE_FILE_BYTES,
              "re-sealed restore file",
            );
          }
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  let quarantineRes: QuarantineLockedDataDirResult | null = null;
  let localCopyKeyWasThere = true;
  if (options.lockedRecoveryKeyring) {
    localCopyKeyWasThere = await lstat(join(resolve(targetDataDir), SNAPSHOT_KEY_FILE)).then(
      () => true,
      () => false,
    );
    quarantineRes = await quarantineLockedDataDir(targetDataDir, { confirmQuarantine: true });
  }

  let realTargetDir: string | null = null;
  const originals = new Map<string, Buffer>();
  const committedNames: string[] = [];

  try {
    await assertNotSymlinkIfExists(targetDataDir, "target data directory");
    await mkdir(targetDataDir, { recursive: true, mode: 0o700 });
    realTargetDir = await realpath(targetDataDir);

    const backupsRoot = join(realTargetDir, PRE_RESTORE_BACKUPS_DIR);
    await assertNotSymlinkIfExists(backupsRoot, "pre-restore-backups directory");

    const snapshotDir = join(backupsRoot, newPreRestoreDirName());
    let snapshotCreated = false;
    // What seals the copies: her store, or (in a locked recovery) the key that was just put
    // in the keyring. Taken as a bare key there: opening a keyring store on this folder now
    // would rewrite key-slots.json before its copy is made.
    const sealWith =
      options.targetEncryptedStore ??
      (lockedRecoveryKey
        ? new EncryptedStore({ dataDir: realTargetDir, key: lockedRecoveryKey })
        : null);
    let copySealer: EncryptedStore | null = null;

    for (const name of [...PROFILE_STATE_FILES, "her.db-wal", "her.db-shm"]) {
      const existing = resolve(realTargetDir, name);
      await assertNotSymlinkIfExists(existing, "existing state file");
      if (!isInside(existing, realTargetDir)) {
        throw new Error(`Unsafe restore path "${name}".`);
      }
      try {
        const bytes = await readRegularFileBounded(
          existing,
          MAX_SINGLE_FILE_BYTES,
          "existing state file",
        );
        if (!snapshotCreated) {
          await mkdir(snapshotDir, { recursive: true, mode: 0o700 });
          snapshotCreated = true;
        }
        if (sealWith) {
          copySealer ??= localCopySealer(sealWith, PRE_RESTORE_PURPOSE, backupsRoot);
          await writeSealedPreRestoreCopy(copySealer, snapshotDir, name, bytes);
        } else {
          await writeAtomicPrivate(join(snapshotDir, name), bytes);
        }
        originals.set(name, bytes);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    // Validate all destination paths and symlink safety before writing any target file.
    for (const file of decodedFiles) {
      const dest = resolve(realTargetDir, file.name);
      if (!isInside(dest, realTargetDir)) {
        throw new Error(`Refused Zip-Slip restore outside target dir: "${file.name}".`);
      }
      await assertNotSymlinkIfExists(dest, "restore destination");
    }

    const restoredFiles: string[] = [];
    for (const file of decodedFiles) {
      const dest = resolve(realTargetDir, file.name);
      await writeAtomicPrivate(dest, file.bytes);
      committedNames.push(file.name);
      restoredFiles.push(file.name);
    }

    const restoredSet = new Set(restoredFiles);
    if (restoredSet.has("her.db")) {
      for (const sidecar of ["her.db-wal", "her.db-shm"]) {
        const sidecarPath = resolve(realTargetDir, sidecar);
        await assertNotSymlinkIfExists(sidecarPath, "stale SQLite sidecar");
        await rm(sidecarPath, { force: true });
      }
    }
    if (restoredSet.has("memory.enc")) {
      const legacyMemoryPath = resolve(realTargetDir, "memory.json");
      await assertNotSymlinkIfExists(legacyMemoryPath, "stale legacy memory file");
      await rm(legacyMemoryPath, { force: true });
    }

    return {
      restoredFiles,
      backupSnapshotDir: snapshotCreated ? snapshotDir : null,
      exportedAt: summary.exportedAt,
    };
  } catch (error) {
    if (realTargetDir) {
      for (const name of committedNames) {
        const dest = resolve(realTargetDir, name);
        const prev = originals.get(name);
        if (prev) {
          await writeAtomicPrivate(dest, prev).catch(() => undefined);
        } else {
          await rm(dest, { force: true }).catch(() => undefined);
        }
      }
    }
    if (quarantineRes?.quarantineDir && quarantineRes.movedFiles.length > 0) {
      const restoreRoot = realTargetDir ?? (await realpath(targetDataDir).catch(() => resolve(targetDataDir)));
      for (const name of quarantineRes.movedFiles) {
        await rename(join(quarantineRes.quarantineDir, name), join(restoreRoot, name)).catch(
          () => undefined,
        );
      }
      await rm(quarantineRes.quarantineDir, { recursive: true, force: true }).catch(() => undefined);
      const qParent = dirname(quarantineRes.quarantineDir);
      const remaining = await readdir(qParent).catch(() => null);
      if (remaining && remaining.length === 0) {
        await rm(qParent, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    if (realTargetDir && !localCopyKeyWasThere) {
      // The key for the sealed copies was made for the new data key of a recovery that is now
      // undone: beside the old sealed files it would be one more file that does not open.
      await rm(join(realTargetDir, SNAPSHOT_KEY_FILE), { force: true }).catch(() => undefined);
    }
    throw error;
  }
}
