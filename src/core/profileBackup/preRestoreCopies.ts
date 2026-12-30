import { existsSync, type Dirent } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertDataDirWritable } from "../dataDirFreeze.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import {
  localCopySealer,
  PRE_RESTORE_BACKUPS_DIR,
  PRE_RESTORE_SEALED_SUFFIX,
} from "../snapshotVault.ts";
import {
  MAX_SEALED_COPY_BYTES,
  opensAs,
  PRE_RESTORE_PURPOSE,
  PRE_RESTORE_UNDER_DATA_KEY_SUFFIX,
  preRestoreContext,
  readRegularFileBounded,
  writeSealedPreRestoreCopy,
} from "./cryptoAndFiles.ts";
import { SQLITE_SIDECARS, withWriteAheadLog } from "./sqliteAndStaging.ts";

/** The copy a profile restore kept of one file of what it replaced. */
export interface PreRestoreCopy {
  readonly folder: string;
  /** What the file is called in the data folder. */
  readonly name: string;
  /** Where the copy is. */
  readonly file: string;
}

const HER_DB = "her.db";
const COPY_SUFFIXES = [PRE_RESTORE_SEALED_SUFFIX, PRE_RESTORE_UNDER_DATA_KEY_SUFFIX] as const;

async function entriesOf(folder: string): Promise<Dirent[]> {
  try {
    if (!(await lstat(folder)).isDirectory()) return [];
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Every copy a profile restore kept under `dataDir`, those of the same restore together. */
export async function preRestoreCopies(dataDir: string): Promise<PreRestoreCopy[]> {
  const root = join(dataDir, PRE_RESTORE_BACKUPS_DIR);
  const copies: PreRestoreCopy[] = [];
  // Notes about a restore that failed stand beside the folders.
  for (const restore of (await entriesOf(root)).filter((entry) => entry.isDirectory())) {
    const folder = join(root, restore.name);
    for (const kept of (await entriesOf(folder)).filter((entry) => entry.isFile())) {
      const suffix = COPY_SUFFIXES.find((end) => kept.name.endsWith(end));
      if (!suffix) continue;
      const name = kept.name.slice(0, -suffix.length);
      copies.push({ folder, name, file: join(folder, kept.name) });
    }
  }
  return copies;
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
  let raw: Buffer;
  try {
    raw = await readRegularFileBounded(
      join(backupDir, `${name}${PRE_RESTORE_SEALED_SUFFIX}`),
      MAX_SEALED_COPY_BYTES,
      "pre-restore copy",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Kept as it was by the restore, sealed with her data key, until the next start.
    const kept = await readRegularFileBounded(
      join(backupDir, `${name}${PRE_RESTORE_UNDER_DATA_KEY_SUFFIX}`),
      MAX_SEALED_COPY_BYTES,
      "pre-restore copy",
    );
    return encryptedStore.unseal(kept.toString("utf8"), name);
  }
  return copySealer(encryptedStore, dirname(backupDir)).unseal(
    raw.toString("utf8"),
    preRestoreContext(basename(backupDir), name),
  );
}

/** Seals what is kept under `root`, and opens it. It never makes the key for that. */
export function copySealer(encryptedStore: EncryptedStore, root: string): EncryptedStore {
  return localCopySealer(encryptedStore, PRE_RESTORE_PURPOSE, root, false);
}

/** What a copy holds, and whether the file it is of was a sealed one (`sealed` inside too). */
export interface OpenedCopy {
  readonly contents: Buffer;
  readonly sealed: boolean;
}

/** Whether these are the bytes of one of her sealed files, whatever key they are sealed with. */
function isEnvelope(bytes: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof parsed === "object" && parsed !== null && "ciphertext" in parsed;
  } catch {
    return false;
  }
}

/**
 * What is in the copy, opened: a file her backup did not have is kept opened already, any other
 * as it was. Of her database, with what stood in its write-ahead log. Null for a sealed file that
 * her data key does not open (it was changed since). Throws as `readPreRestoreBackupFile` does.
 */
export async function openPreRestoreCopy(
  encryptedStore: EncryptedStore,
  { folder, name }: PreRestoreCopy,
): Promise<OpenedCopy | null> {
  const bytes = await readPreRestoreBackupFile(encryptedStore, folder, name);
  if (name.endsWith(".enc")) {
    const contents = opensAs(encryptedStore, bytes, name);
    if (contents !== null) return { contents, sealed: true };
    return isEnvelope(bytes) ? null : { contents: bytes, sealed: false };
  }
  if (name !== HER_DB) return { contents: bytes, sealed: false };
  let log: Buffer | null = null;
  try {
    log = await readPreRestoreBackupFile(encryptedStore, folder, `${HER_DB}-wal`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { contents: log?.length ? await withWriteAheadLog(bytes, log) : bytes, sealed: false };
}

/** Deletes a copy: of her database with its side files, which hold parts of it. */
export async function dropPreRestoreCopy({ folder, name, file }: PreRestoreCopy): Promise<void> {
  await rm(file, { force: true });
  if (name === HER_DB) await dropSideFiles(folder);
}

async function dropSideFiles(folder: string): Promise<void> {
  for (const side of SQLITE_SIDECARS) {
    for (const suffix of COPY_SUFFIXES) await rm(join(folder, `${side}${suffix}`), { force: true });
  }
}

/** Puts `contents` in the place of what the copy held, sealed as that was, unless it is gone. */
export async function rewritePreRestoreCopy(
  encryptedStore: EncryptedStore,
  { folder, name, file }: PreRestoreCopy,
  { contents, sealed }: OpenedCopy,
): Promise<void> {
  assertDataDirWritable(file);
  if (!existsSync(file)) return;
  const bytes = sealed
    ? Buffer.from(JSON.stringify(encryptedStore.seal(contents, name), null, 2), "utf8")
    : contents;
  await writeSealedPreRestoreCopy(copySealer(encryptedStore, dirname(folder)), folder, name, bytes);
  if (file.endsWith(PRE_RESTORE_UNDER_DATA_KEY_SUFFIX)) await rm(file, { force: true });
  // What stood in the log is in the database now.
  if (name === HER_DB) await dropSideFiles(folder);
}

/** Where a database says how it is written, and what stands there for a write-ahead log. */
const JOURNAL_MODE_AT = [18, 19] as const;
const WRITE_AHEAD = 2;
const ROLLBACK = 1;

/**
 * Opens a database in memory from the bytes of its file. SQLite opens none there that says it has
 * a write-ahead log, as hers does ("unable to open database file"), so that is changed in `bytes`:
 * https://sqlite.org/c3ref/deserialize.html
 */
export function databaseFromBytes(bytes: Buffer): DatabaseSync {
  for (const at of JOURNAL_MODE_AT) if (bytes[at] === WRITE_AHEAD) bytes[at] = ROLLBACK;
  const db = new DatabaseSync(":memory:");
  try {
    db.deserialize(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
