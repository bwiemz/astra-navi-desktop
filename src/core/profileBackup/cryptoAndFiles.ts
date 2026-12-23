import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { constants as fsConstants, lstat, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "../durableFile.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import { PRE_RESTORE_SEALED_SUFFIX } from "../snapshotVault.ts";
import type { EncryptedProfilePayload } from "./types.ts";

export const PROFILE_BACKUP_MAGIC = "ASTRANAVI_PROFILE_V1";
export const PROFILE_BACKUP_ENC_MAGIC = "ASTRANAVI_PROFILE_ENC_V1";
export const MAX_ARCHIVE_COMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_ARCHIVE_ENVELOPE_JSON_BYTES = 256 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_BASE64_LEN = Math.ceil((MAX_SINGLE_FILE_BYTES * 4) / 3) + 8;
export const SCRYPT_PARAMS = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;

export const RESTORE_JOURNAL_FILE = "restore-in-progress.json";
export const RESTORE_MIXED_WARNING_FILE = "restore-mixed-warning.json";
export const RESTORE_WARNING_DISMISSED_FILE = "restore-warning-dismissed.json";

/** Room left for the few bytes a file's sealed envelope may grow by when it is re-sealed. */
export const RESEAL_SLACK_BYTES = 4096;

/**
 * A sealed file of the old profile too large to be re-sealed during the restore is moved
 * into the restore's folder as it is (still one of her store's envelopes, sealed with her data
 * key under its own name), with this added to its name; the next start makes it a copy like
 * the others (`sealPreRestoreBackups`), and `readPreRestoreBackupFile` opens it until then.
 */
export const PRE_RESTORE_UNDER_DATA_KEY_SUFFIX = ".under-data-key";

/** What `writeAtomicPrivate` leaves behind when it is cut short. */
export const ATOMIC_WRITE_LEFTOVER_RE = /\.[0-9a-f]{16}\.tmp$/;
export const PRE_RESTORE_PURPOSE = "pre-restore-backups";
/** A sealed copy is JSON with base64 in it: about a third larger than the file it holds. */
export const MAX_SEALED_COPY_BYTES = MAX_SINGLE_FILE_BYTES * 2;

export const RestoreJournalSchema = z.object({
  version: z.literal(1),
  startedAt: z.string().optional(),
  snapshotDirName: z.string().regex(/^r-[0-9a-f]{32}$/),
  sealedCopies: z.boolean(),
  hadFiles: z.array(z.string()),
  staleSealedFiles: z.array(z.string()).default([]),
  staleUnopenedFiles: z.array(z.string()).default([]),
  restoreNames: z.array(z.string()),
  staleUnderDataKey: z.array(z.string()),
});

export const EncryptedProfileSchema = z.object({
  magic: z.literal(PROFILE_BACKUP_ENC_MAGIC),
  version: z.literal(1),
  alg: z.literal("aes-256-gcm"),
  salt: z.string().min(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
});

export const BackupFileSchema = z.object({
  name: z.string().min(1).max(255),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  bytes: z.number().int().min(0).max(MAX_SINGLE_FILE_BYTES),
  dataBase64: z.string().max(MAX_BASE64_LEN),
});

export function requireNonEmptyPassphrase(passphrase: unknown, message: string): string {
  if (typeof passphrase !== "string" || passphrase.trim().length === 0) {
    throw new Error(message);
  }
  return passphrase;
}

export function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function digestMatches(expectedHex: string, actualBytes: Buffer): boolean {
  const clean = expectedHex.trim().toLowerCase();
  const actualHex = sha256Hex(actualBytes);
  const a = Buffer.from(clean, "hex");
  const b = Buffer.from(actualHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function assertNotSymlinkIfExists(path: string, label: string): Promise<void> {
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

export async function readRegularFileBounded(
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
  const nonBlock = fsConstants.O_NONBLOCK ?? 0;
  const handle = await openNoFollow(filePath, fsConstants.O_RDONLY | nonBlock);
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

export async function readArchiveBounded(archivePath: string): Promise<Buffer> {
  return readRegularFileBounded(archivePath, MAX_ARCHIVE_COMPRESSED_BYTES, "profile archive");
}

/**
 * Writes `bytes` in place of `targetPath` (never through a link there), so that it lasts a
 * crash or a power cut as her key files do (`writeFileDurably`): a new file beside it, mode
 * 0600, flushed to the disk, renamed into place, and its folder flushed after.
 */
export async function writeAtomicPrivate(targetPath: string, bytes: Buffer): Promise<void> {
  await assertNotSymlinkIfExists(targetPath, "restore target");
  await writeFileDurably(targetPath, bytes);
}

export function newPreRestoreDirName(): string {
  return `r-${randomBytes(16).toString("hex")}`;
}

/** Ties a sealed copy to its folder and its name, so one cannot stand in for another. */
export function preRestoreContext(dirName: string, name: string): string {
  return `pre-restore:${dirName}:${name}`;
}

/**
 * Writes `bytes` into the restore's folder `backupDir` as the sealed copy of `name`, and
 * reads it back: it may be the only copy left of what the restore replaces.
 */
export async function writeSealedPreRestoreCopy(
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

export function encryptBackupJson(plainJson: string, passphrase: string): string {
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

export function decryptBackupJson(
  enc: EncryptedProfilePayload,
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

export function opensWith(store: EncryptedStore, raw: Buffer, name: string): boolean {
  return opensAs(store, raw, name) !== null;
}

/** What `raw`, the sealed file `name`, holds opened with `store`; null when it does not open. */
export function opensAs(store: EncryptedStore, raw: Buffer, name: string): Buffer | null {
  try {
    return store.unseal(raw.toString("utf8"), name);
  } catch {
    return null;
  }
}
