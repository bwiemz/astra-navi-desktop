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
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, constants as zlib } from "node:zlib";
import { z } from "zod";
import { writeFileDurably } from "../durableFile.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import { PRE_RESTORE_SEALED_SUFFIX } from "../snapshotVault.ts";
import type { EncryptedProfilePayload } from "./types.ts";

export const PROFILE_BACKUP_MAGIC = "ASTRANAVI_PROFILE_V1";
export const PROFILE_BACKUP_ENC_MAGIC = "ASTRANAVI_PROFILE_ENC_V1";
/**
 * What a backup holds. Its files are base64 inside base64, 16/9 of their size, in one text, and
 * Electron ends the whole app when a string of 256 MiB or more is made into JSON (Node does not).
 * So the three limits below belong together and none can be raised alone.
 */
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_ARCHIVE_ENVELOPE_JSON_BYTES = 256 * 1024 * 1024;
export const MAX_ARCHIVE_COMPRESSED_BYTES = 200 * 1024 * 1024;
/**
 * One file may fill the backup: nearly all of it can be her.db, with her notes, 4,000 turns of
 * talk and the mails of a connector, each with its numbers for the recall.
 */
export const MAX_SINGLE_FILE_BYTES = MAX_ARCHIVE_UNCOMPRESSED_BYTES;
/** A sealed file the backup does not hold is sealed anew by the restore up to here (see below). */
export const MAX_RESEALED_BY_RESTORE_BYTES = 64 * 1024 * 1024;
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

/** Sealed bytes repeat nothing. Looking for repeats took 4 times as long for the same size. */
const SEALED_GZIP = { strategy: zlib.Z_HUFFMAN_ONLY } as const;

/** One file of a backup on its way into the archive. */
export interface FileToPack {
  readonly name: string;
  sha256: string;
  bytes: Buffer;
}

/** How much of a file goes at once from its bytes into the archive: a multiple of 3, for base64. */
const PACKED_AT_ONCE = 3 * 1024 * 1024;

/**
 * The archive of `files`: their JSON sealed with the passphrase, and the JSON around that gzipped.
 * It is made piece by piece. As whole texts, each of them copied for the next step, a backup of
 * 120 MB took 4 GB of memory. The gzip runs beside everything else, so the window goes on.
 */
export async function sealArchive(
  about: { readonly exportedAt: string; readonly storeKeyMode: "raw" | "backup-passphrase" },
  files: readonly FileToPack[],
  passphrase: string,
): Promise<Buffer> {
  const validPassphrase = requireNonEmptyPassphrase(
    passphrase,
    "Profile backup passphrase cannot be empty or whitespace-only.",
  );
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    scryptSync(validPassphrase, salt, 32, SCRYPT_PARAMS),
    iv,
  );
  cipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));

  let textBytes = 0;
  const counted = (text: string): string => {
    textBytes += text.length; // ASCII, all of it
    if (textBytes > MAX_ARCHIVE_ENVELOPE_JSON_BYTES) {
      throw new Error(
        `Exported profile envelope exceeds ${MAX_ARCHIVE_ENVELOPE_JSON_BYTES} byte safety limit.`,
      );
    }
    return text;
  };
  function* text(): Generator<string, void, void> {
    const head = JSON.stringify({
      magic: PROFILE_BACKUP_ENC_MAGIC,
      version: 1,
      alg: "aes-256-gcm",
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
    });
    yield counted(`${head.slice(0, -1)},${CIPHERTEXT_OPENS}`);
    const start = JSON.stringify({
      magic: PROFILE_BACKUP_MAGIC,
      version: 1,
      exportedAt: about.exportedAt,
      storeKeyMode: about.storeKeyMode,
    });
    yield counted(cipher.update(`${start.slice(0, -1)},"files":[`, "utf8", "base64"));
    for (const [index, { name, sha256, bytes }] of files.entries()) {
      const entry = JSON.stringify({ name, sha256, bytes: bytes.length });
      const opens = `${index === 0 ? "" : ","}${entry.slice(0, -1)},"dataBase64":"`;
      yield counted(cipher.update(opens, "utf8", "base64"));
      for (let at = 0; at < bytes.length; at += PACKED_AT_ONCE) {
        const piece = bytes.toString("base64", at, at + PACKED_AT_ONCE);
        yield counted(cipher.update(piece, "latin1", "base64"));
      }
      yield counted(cipher.update('"}', "utf8", "base64"));
    }
    yield counted(cipher.update("]}", "utf8", "base64") + cipher.final("base64"));
    yield counted(`","tag":"${cipher.getAuthTag().toString("base64")}"}`);
  }

  const pieces: Buffer[] = [];
  let size = 0;
  await pipeline(Readable.from(text()), createGzip(SEALED_GZIP), async (packed) => {
    for await (const piece of packed as AsyncIterable<Buffer>) {
      size += piece.length;
      if (size > MAX_ARCHIVE_COMPRESSED_BYTES) {
        throw new Error(
          `Exported compressed profile archive exceeds ${MAX_ARCHIVE_COMPRESSED_BYTES} byte safety limit.`,
        );
      }
      pieces.push(piece);
    }
  });
  return Buffer.concat(pieces, size);
}

const CIPHERTEXT_OPENS = '"ciphertext":"';
/** In place of the ciphertext while the few words around it are read as JSON. */
const NOT_READ_HERE = "-";

/**
 * The JSON of an archive. Its ciphertext is nearly all of it, and is left in `text`, base64 as it
 * stands there, rather than made into a string twice. Null for `sealed` when it is written in any
 * other way than this app writes it: then `json` is all of it.
 */
export function readEnvelope(text: Buffer): { json: unknown; sealed: Buffer | null } {
  const at = text.indexOf(CIPHERTEXT_OPENS, 0, "latin1");
  const from = at + CIPHERTEXT_OPENS.length;
  const to = at < 0 ? -1 : text.indexOf('"', from, "latin1");
  if (to > from && at < 4096 && text.length - to < 4096) {
    const around = `${text.toString("utf8", 0, from)}${NOT_READ_HERE}${text.toString("utf8", to)}`;
    try {
      const json: unknown = JSON.parse(around);
      if ((json as { ciphertext?: unknown } | null)?.ciphertext === NOT_READ_HERE) {
        return { json, sealed: text.subarray(from, to) };
      }
    } catch {
      // Read as a whole below.
    }
  }
  return { json: JSON.parse(text.toString("utf8")), sealed: null };
}

/** Base64 decoded at once: a multiple of 4, so that no group of letters is cut. */
const OPENED_AT_ONCE = 4 * 1024 * 1024;

/** `sealed` is the ciphertext as `readEnvelope` left it, in base64; without it, it is in `enc`. */
export function decryptBackupJson(
  enc: EncryptedProfilePayload,
  passphrase: string | undefined,
  sealed: Buffer | null = null,
): unknown {
  const validPassphrase = requireNonEmptyPassphrase(
    passphrase,
    "Encrypted profile backup requires a non-empty passphrase.",
  );
  const salt = Buffer.from(enc.salt, "base64");
  const iv = Buffer.from(enc.iv, "base64");
  const tag = Buffer.from(enc.tag, "base64");
  if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted profile backup parameters.");
  }
  const key = scryptSync(validPassphrase, salt, 32, SCRYPT_PARAMS);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  decipher.setAuthTag(tag);
  const base64 = sealed ?? Buffer.from(enc.ciphertext, "latin1");
  const opened: Buffer[] = [];
  for (let at = 0; at < base64.length; at += OPENED_AT_ONCE) {
    const piece = base64.toString("latin1", at, at + OPENED_AT_ONCE);
    opened.push(decipher.update(piece, "base64"));
  }
  opened.push(decipher.final());
  return JSON.parse(Buffer.concat(opened).toString("utf8"));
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
