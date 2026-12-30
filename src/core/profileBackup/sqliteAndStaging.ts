import { existsSync } from "node:fs";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EncryptedStore, withExclusiveLockFile } from "../encryptedStore.ts";
import {
  IMPORTED_SKILL_RECORD_FILE,
  IMPORTED_SKILL_RECORD_LOCK,
  restoredImportedSkillRecord,
} from "../importedSkillRecord.ts";
import { CONTENT_KEY_FILE, CONTENT_KEY_UPGRADE_FILE, keyedDigest } from "../sealedColumns.ts";
import { CONFIG_SEALED_FILE } from "../sealedConfig.ts";
import { vouchForStagedFiles } from "../sealedSince.ts";
import {
  MAX_SINGLE_FILE_BYTES,
  readRegularFileBounded,
  writeAtomicPrivate,
} from "./cryptoAndFiles.ts";
import type { DecodedBackupFile } from "./types.ts";

export const SQLITE_SIDECARS = ["her.db-wal", "her.db-shm"] as const;

/** SQLite's "database is locked": another connection holds what this one asked for. */
const SQLITE_BUSY = 5;

/** Her database and the side files SQLite keeps beside it while it is open. */
const HER_DB_FILES = ["her.db", ...SQLITE_SIDECARS] as const;

export async function assertSqliteFilesSafe(dataDir: string): Promise<void> {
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

export async function readConsolidatedHerDb(sourceDataDir: string): Promise<Buffer | null> {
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

  return walBytes ? await withWriteAheadLog(dbBytes, walBytes) : dbBytes;
}

/** The bytes of her database with what stands in its write-ahead log put into it. */
export async function withWriteAheadLog(dbBytes: Buffer, walBytes: Buffer): Promise<Buffer> {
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
 * Re-sealing staged files opens the staged her.db, and one from before her.db's lookups were
 * keyed (staged without `content-key.enc`) has them keyed then, with a content key made in the
 * staging folder, and beside it the note that her.db's older chains are still to be keyed
 * (`CONTENT_KEY_UPGRADE_FILE`). Both are made here, before the re-seal, so that they are
 * re-sealed like every other staged file; the names returned are to be taken from the staging
 * folder with the rest, so that every lookup keyed there matches wherever the files go. Throws
 * when the key cannot be made.
 */
export function makeStagedContentKey(
  stageEnc: EncryptedStore,
  staged: ReadonlySet<string>,
): string[] {
  if (!staged.has("her.db") || staged.has(CONTENT_KEY_FILE)) return [];
  // A keyed digest makes the content key (and its note) when there is none.
  keyedDigest(stageEnc, "backup-staging", "");
  // A note staged already (left without its key by a start cut short) is taken with the rest.
  return [CONTENT_KEY_FILE, CONTENT_KEY_UPGRADE_FILE].filter(
    (name) => !staged.has(name) && existsSync(join(stageEnc.dataDir, name)),
  );
}

/**
 * Re-seals the backup's sealed files from its passphrase to `target` (her key, or her
 * passphrase) in a staging folder that is removed afterwards; `decodedFiles` get the
 * re-sealed bytes, and a content key made there goes into place with them
 * (`makeStagedContentKey`). If anything cannot be done, this throws and nothing is replaced.
 */
export async function resealBackupFiles(
  decodedFiles: DecodedBackupFile[],
  backupPassphrase: string,
  target: string | Buffer,
  isPortableEncrypted: (name: string) => boolean,
): Promise<void> {
  const stageDir = await mkdtemp(join(tmpdir(), "astra-bkp-import-"));
  try {
    await chmod(stageDir, 0o700);
    for (const file of decodedFiles) {
      if (isPortableEncrypted(file.name)) {
        await writeAtomicPrivate(join(stageDir, file.name), file.bytes);
      }
    }
    const stageEnc = new EncryptedStore({ dataDir: stageDir, passphrase: backupPassphrase });
    stageEnc.verifyKeyAccess();
    // What the user chose to restore, from a backup sealed with its passphrase: a her.db in it
    // from before its rows were sealed is theirs, and is sealed with the rest.
    vouchForStagedFiles(stageEnc, [join(stageDir, "her.db")]);
    const madeHere = makeStagedContentKey(stageEnc, new Set(decodedFiles.map((file) => file.name)));
    await stageEnc.rotateKey(target);
    for (const file of decodedFiles) {
      if (isPortableEncrypted(file.name)) {
        file.bytes = await readRegularFileBounded(
          join(stageDir, file.name),
          MAX_SINGLE_FILE_BYTES,
          "re-sealed restore file",
        );
      }
    }
    for (const name of madeHere) {
      decodedFiles.push({
        name,
        bytes: await readRegularFileBounded(
          join(stageDir, name),
          MAX_SINGLE_FILE_BYTES,
          "re-sealed restore file",
        ),
      });
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Whether this folder had kept a record of imported skills, as its own sealed settings say
 * (`importedSkillRecordKept`, set once one was written). Settings that are there but cannot be
 * read or opened with `opener` count as having kept one: what they would say cannot be shown.
 */
async function recordWasKeptHere(targetDataDir: string, opener: EncryptedStore): Promise<boolean> {
  let sealed: Buffer;
  try {
    sealed = await readRegularFileBounded(
      join(resolve(targetDataDir), CONFIG_SEALED_FILE),
      MAX_SINGLE_FILE_BYTES,
      "existing state file",
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    const settings: unknown = JSON.parse(
      opener.unseal(sealed.toString("utf8"), CONFIG_SEALED_FILE).toString("utf8"),
    );
    return (
      typeof settings !== "object" ||
      settings === null ||
      (settings as Record<string, unknown>)["importedSkillRecordKept"] === true
    );
  } catch {
    return true;
  }
}

/**
 * Makes the backup's record of imported skills (`ImportedSkillRecord`) the one here and the
 * backup's together, sealed with `sealer`, the key the folder has afterwards (each is opened
 * with it too): a restore never leaves it holding less than either did, and a backup without
 * one (made before it existed) takes nothing away. When either is there but does not open, or
 * the one here is gone though this folder had kept one (its own settings say so; the restored
 * settings would not), the record written asks for every skill present at the next start to
 * be recorded as imported. Without a key to seal with (test rigs), the one here stays when the
 * backup has none, and a restore that would have to merge two is refused before anything is
 * replaced. True when the record is written though the backup held none: kept, not restored.
 */
export async function keepImportedSkillRecord(
  targetDataDir: string,
  decodedFiles: DecodedBackupFile[],
  sealer: EncryptedStore | null,
): Promise<boolean> {
  let here: Buffer | null = null;
  try {
    here = await readRegularFileBounded(
      join(resolve(targetDataDir), IMPORTED_SKILL_RECORD_FILE),
      MAX_SINGLE_FILE_BYTES,
      "existing state file",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const brought = decodedFiles.find((file) => file.name === IMPORTED_SKILL_RECORD_FILE);
  const lostHere = !here && sealer !== null && (await recordWasKeptHere(targetDataDir, sealer));
  if (!here && !brought && !lostHere) return false;
  let bytes: Buffer | null;
  if (sealer) {
    bytes = restoredImportedSkillRecord({
      current: here ? { sealed: here.toString("utf8"), opener: sealer } : null,
      restored: brought ? { sealed: brought.bytes.toString("utf8"), opener: sealer } : null,
      sealer,
      lostHere,
    });
  } else if (here && brought) {
    throw new Error(
      `The record of imported skills here and the backup's cannot be put together without her key, so nothing was restored.`,
    );
  } else {
    bytes = here;
  }
  if (!bytes) return false;
  if (brought) {
    brought.bytes = bytes;
    return false;
  }
  decodedFiles.push({ name: IMPORTED_SKILL_RECORD_FILE, bytes });
  return true;
}

/**
 * Writes the record of imported skills that `keepImportedSkillRecord` made for a restore
 * (`planned`), holding `IMPORTED_SKILL_RECORD_LOCK` as each of her programs does to add to it,
 * together with the record here as it is now: skills another of her programs recorded since
 * the restore read it (an `astra import --target`, a second app) are kept, and one that
 * records skills from now on waits, then adds them to what was restored. Without a key to
 * open the two with (test rigs), `planned` is written as it is.
 */
export async function writeImportedSkillRecordUnderLock(
  targetDir: string,
  planned: Buffer,
  sealer: EncryptedStore | null,
): Promise<void> {
  const dest = join(targetDir, IMPORTED_SKILL_RECORD_FILE);
  await withExclusiveLockFile(
    join(targetDir, IMPORTED_SKILL_RECORD_LOCK),
    async () => {
      let bytes = planned;
      if (sealer) {
        let now: Buffer | null = null;
        try {
          now = await readRegularFileBounded(dest, MAX_SINGLE_FILE_BYTES, "existing state file");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (now) {
          bytes =
            restoredImportedSkillRecord({
              current: { sealed: now.toString("utf8"), opener: sealer },
              restored: { sealed: planned.toString("utf8"), opener: sealer },
              sealer,
            }) ?? planned;
        }
      }
      await writeAtomicPrivate(dest, bytes);
    },
    {
      heldTooLong: () =>
        new Error(
          `Another of her programs has been holding "${IMPORTED_SKILL_RECORD_LOCK}" for a long time, so nothing was restored. Try again once it has finished.`,
        ),
    },
  );
}

/** The bytes of her database and its side files in `dir`; null for one that is not there. */
async function herDbFilesNow(dir: string): Promise<Map<string, Buffer | null>> {
  const files = new Map<string, Buffer | null>();
  for (const name of HER_DB_FILES) {
    try {
      files.set(
        name,
        await readRegularFileBounded(join(dir, name), MAX_SINGLE_FILE_BYTES, "existing state file"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      files.set(name, null);
    }
  }
  return files;
}

/** Puts her database and its side files in `dir` back as `was` has them, where they differ. */
async function putHerDbFilesBack(
  dir: string,
  was: ReadonlyMap<string, Buffer | null>,
): Promise<void> {
  const now = await herDbFilesNow(dir);
  for (const [name, bytes] of was) {
    const current = now.get(name) ?? null;
    if (bytes === null) {
      if (current !== null) await rm(join(dir, name), { force: true });
    } else if (current === null || !current.equals(bytes)) {
      await writeAtomicPrivate(join(dir, name), bytes);
    }
  }
}

/**
 * Refuses a restore while her records (her.db in `targetDataDir`) are open in any program,
 * before anything is changed. The app stops its own daemon first, but her background service
 * or an `astra` command may still hold them. On Windows a database another program has open
 * cannot be replaced or removed, so the restore would fail partway through; elsewhere it would
 * be replaced under that program, which would go on reading and writing the profile that was
 * here.
 */
export async function refuseWhileHerRecordsAreOpen(targetDataDir: string): Promise<void> {
  const dir = resolve(targetDataDir);
  const sideFiles = await Promise.all(
    SQLITE_SIDECARS.map((name) => lstat(join(dir, name)).catch(() => null)),
  );
  if (sideFiles.every((info) => info === null)) return;
  const herDb = join(dir, "her.db");
  if (!(await lstat(herDb).catch(() => null))?.isFile()) return;
  const beforeTheLook = await herDbFilesNow(dir);
  let whileHeld: Map<string, Buffer | null> | null = null;
  let failure: unknown = null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(herDb, { timeout: 0 });
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
    whileHeld = await herDbFilesNow(dir);
  } catch (error) {
    failure = error;
  } finally {
    db?.close();
  }
  if (failure !== null) {
    const code = (failure as { errcode?: unknown }).errcode;
    if (typeof code === "number" && (code & 0xff) === SQLITE_BUSY) {
      throw new Error(
        "Her records (her.db) are open in another of her programs (her background service, or an astra command). Close it, then restore again. Nothing was changed.",
      );
    }
    await putHerDbFilesBack(dir, beforeTheLook);
    throw failure;
  }
  if (whileHeld) await putHerDbFilesBack(dir, whileHeld);
}
