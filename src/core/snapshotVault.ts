import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type Dirent, constants as fsConstants, lstatSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileDurably, writeFileReplacing } from "./durableFile.ts";
import {
  EncryptedStore,
  KeyUnavailableError,
  readFileNoFollow,
  readFileNoFollowSync,
} from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { textInTurns } from "./snapshotUndo/turns.ts";

/**
 * The undo copies she keeps of the user's files (`snapshots/`), sealed.
 *
 * Every file under `snapshots/` is one of `EncryptedStore`'s envelopes: a copy is cut into
 * pieces of a few megabytes, each sealed on its own (so a large file never has to be held in
 * memory whole), and the record of a snapshot (which paths, when, why) is sealed too. Folder
 * and file names are made from a keyed digest and a running number, so neither says which
 * file was copied or when.
 *
 * They are sealed with a key of their own: 32 random bytes kept sealed in `snapshot-key.enc`
 * beside her other sealed files. A change of her data key (`rotateKey()`, a key recovery, the
 * upgrade of an older passphrase store) re-seals that one small file like any other `.enc`
 * file, and every copy stays openable without being read and written again, which for
 * hundreds of megabytes of copies could neither be done at once nor be rolled back. The price:
 * someone who already had both the old data key and an old copy of `snapshot-key.enc` can
 * still open copies made after the change. The key is not part of a profile backup, and
 * neither are the copies: they stay on this computer.
 */

export const SNAPSHOT_KEY_FILE = "snapshot-key.enc";
/** Where the undo copies are kept, under her data folder. */
export const SNAPSHOTS_DIR = "snapshots";
/** Where a restore keeps a copy of everything it is about to replace (`profileBackup.ts`). */
export const PRE_RESTORE_BACKUPS_DIR = "pre-restore-backups";
/** One restore's folder there: random, so its name does not say when the restore was. */
export const PRE_RESTORE_DIR_RE = /^r-[0-9a-f]{32}$/;
/** A sealed copy a restore keeps is named after the file it is a copy of, with this added. */
export const PRE_RESTORE_SEALED_SUFFIX = ".copy.enc";
/** The sealed record of one snapshot, in its folder. */
export const SNAPSHOT_MANIFEST_FILE = "manifest.enc";
/** A sealed snapshot's folder: `s-` and a keyed digest of its id. */
export const SEALED_SNAPSHOT_DIR_RE = /^s-[0-9a-f]{32}$/;
/**
 * Held (in `snapshots/`) by the one program of hers that is sealing what an older version left
 * there in plain, while it does: `{pid, token}` only, removed when it is done.
 */
export const LEGACY_SEALING_LOCK_FILE = ".sealing.lock";
/**
 * Where an older version's snapshot is sealed before it is put in place under its `s-` name:
 * random, so it says nothing about the snapshot. Only there while a sealing runs (or after one
 * was cut short, until the next takes the lock and removes it).
 */
export const LEGACY_SEALING_WORK_DIR_RE = /^\.seal-[0-9a-f]{32}$/;
/**
 * In a snapshot's folder while the program of hers making it fills it, and removed once its
 * record is in: `{pid}` only. Another program letting old copies go then knows the folder,
 * which has no record yet, is not one a crash left.
 */
export const CAPTURE_OWNER_FILE = ".capturing";
/**
 * Which undo copies an older version left in plain under `snapshots/` (a folder named by its
 * id, with a readable `manifest.json`), sealed under her data key: `{"v":1,"copies":{...}}`,
 * each id with what its record held then (`NotedRecord`).
 *
 * It is written once, from the folders found there then, by the first of her programs to
 * look (`noteOlderSnapshots`): at its start, and always before `snapshot-key.enc` is made.
 * This version never writes a plain folder there, so one that turns up after that was not left
 * by an older version, whatever it holds: only the ids named here are ever sealed (and so
 * ever offered for undo), and only while their record holds what it held then; each is dropped
 * from it once sealed, gone, or changed. Without it, or when it does not open, nothing is
 * sealed. Nobody without her key can write one, and nothing makes her write another while it
 * is there, or while the snapshot key or copies sealed with that key are.
 *
 * What that cannot stop: someone who can write to the data folder can take away all three
 * (this note, the snapshot key, and every sealed copy, losing every undo copy she has), and the
 * next start then notes what plain folders are there as an older version's. No file in the data
 * folder can tell that apart from a folder an older version left. Undo's own checks of every
 * place a record names (`undoRefusal` in snapshotUndo.ts) bound what such a record can change.
 */
export const SNAPSHOT_UPGRADE_FILE = "snapshot-upgrade.enc";
/**
 * What a noted copy's `manifest.json` held when it was noted: `sha256:` and the digest of its
 * bytes; `absent` when there was none; `unread` when it was there but could not be read then
 * (no permission, a disk error), in which case whatever it holds when it can be is taken.
 */
export type NotedRecord = `sha256:${string}` | "absent" | "unread";
const NOTED_RECORD_RE = /^(?:sha256:[0-9a-f]{64}|absent|unread)$/;
/** How an older version named the folder of a plain undo copy: by its id. */
const OLDER_SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

/**
 * `snapshot-key.enc` is not there, but copies sealed with a key of that name are. A new key
 * would not open them, and copies made with it would sit beside them looking the same: so
 * none is made, and nothing is written or pruned. The key may come back (it is in a
 * `quarantined-locked/` folder when "Start fresh" set it aside with them), or the user may
 * move those folders out of her data folder.
 */
export class SnapshotKeyMissingError extends Error {
  readonly code = "ESNAPSHOTKEYMISSING";

  constructor(folders: readonly string[]) {
    super(
      `"${SNAPSHOT_KEY_FILE}", the key that opens the sealed copies in ${folders
        .map((folder) => `${folder}/`)
        .join(" and ")}, is missing. No new key is made over them, so nothing was copied: ` +
        `put that file back, or move ${folders.length > 1 ? "those folders" : "that folder"} ` +
        "out of her data folder.",
    );
    this.name = "SnapshotKeyMissingError";
  }
}

/** Whether `dir` holds a file anywhere below it (a link or a missing folder holds none). */
function holdsAnyFile(dir: string): boolean {
  let entries: Dirent[];
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile()) return true;
    if (entry.isDirectory() && holdsAnyFile(join(dir, entry.name))) return true;
  }
  return false;
}

/** The folders under `dataDir` that hold copies sealed with a snapshot key. */
function foldersWithSealedCopies(dataDir: string): string[] {
  const found: string[] = [];
  const list = (dir: string): string[] => {
    try {
      return lstatSync(dir).isDirectory() ? readdirSync(dir) : [];
    } catch {
      return [];
    }
  };
  const snapshots = join(dataDir, SNAPSHOTS_DIR);
  if (
    list(snapshots).some(
      (name) => SEALED_SNAPSHOT_DIR_RE.test(name) && holdsAnyFile(join(snapshots, name)),
    )
  ) {
    found.push(SNAPSHOTS_DIR);
  }
  const preRestore = join(dataDir, PRE_RESTORE_BACKUPS_DIR);
  if (
    list(preRestore).some(
      (name) =>
        PRE_RESTORE_DIR_RE.test(name) &&
        list(join(preRestore, name)).some((file) => file.endsWith(PRE_RESTORE_SEALED_SUFFIX)),
    )
  ) {
    found.push(PRE_RESTORE_BACKUPS_DIR);
  }
  return found;
}

/** Whether `name`, a folder under `snapshots/`, is named as an older version named a plain copy. */
export function isOlderPlainSnapshotName(name: string): boolean {
  return !SEALED_SNAPSHOT_DIR_RE.test(name) && OLDER_SNAPSHOT_ID_RE.test(name);
}

/** Whether something is at `path` (a link included). Throws when that cannot be told. */
function presentSync(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The plain undo copies' folders under `snapshotRoot`, by name. Throws when it cannot be read. */
function olderPlainSnapshotNames(snapshotRoot: string): string[] {
  let entries: Dirent[];
  try {
    // A link in its place leads somewhere else: nothing there was left here.
    if (!lstatSync(snapshotRoot).isDirectory()) return [];
    entries = readdirSync(snapshotRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && isOlderPlainSnapshotName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** How a plain copy's record bytes are noted (`NotedRecord`). */
export function notedRecordOf(bytes: Buffer): NotedRecord {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** What the `manifest.json` in `folder` holds now, as it is noted. */
function noteRecordIn(folder: string): NotedRecord {
  try {
    return notedRecordOf(readFileNoFollowSync(join(folder, "manifest.json")));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unread";
  }
}

/**
 * Notes, once, which undo copies an older version left in plain (`SNAPSHOT_UPGRADE_FILE`),
 * each with what its record holds now. Nothing is noted when the note is already there
 * (another of her programs wrote it, maybe this very moment), when the snapshot key is
 * (whoever made it noted what there was then, or the note has been taken away since: either
 * way what is there now is not noted), or when copies sealed with a snapshot key are (its key
 * is missing, `SnapshotKeyMissingError`). Throws, and writes nothing, when `enc` cannot unlock
 * or `snapshotRoot` cannot be read.
 */
export function noteOlderSnapshots(
  enc: EncryptedStore,
  snapshotRoot: string = join(enc.dataDir, SNAPSHOTS_DIR),
): void {
  if (presentSync(join(enc.dataDir, SNAPSHOT_UPGRADE_FILE))) return;
  if (presentSync(join(enc.dataDir, SNAPSHOT_KEY_FILE))) return;
  if (foldersWithSealedCopies(enc.dataDir).length > 0) return;
  // (`Object.fromEntries` defines each name as its own, `__proto__` included.)
  const copies = Object.fromEntries(
    olderPlainSnapshotNames(snapshotRoot).map((id) => [id, noteRecordIn(join(snapshotRoot, id))]),
  );
  // Made only if it is still not there: two of her programs starting at once note the same.
  enc.createEncryptedSync(SNAPSHOT_UPGRADE_FILE, JSON.stringify({ v: 1, copies }));
}

/** What `SNAPSHOT_UPGRADE_FILE` says: the copies it names, or why it names none. */
export type OlderSnapshotsNote =
  | { found: "copies"; copies: ReadonlyMap<string, NotedRecord> }
  | { found: "none" }
  /** There, and it does not open as one: `code` is an error code or `not-recognised`. */
  | { found: "unopened"; code: string };

/**
 * Reads `SNAPSHOT_UPGRADE_FILE`. A note that cannot be read names nothing; only a store that
 * cannot unlock throws (`KeyUnavailableError`), since then nothing at all is opened.
 */
export async function readOlderSnapshotsNote(enc: EncryptedStore): Promise<OlderSnapshotsNote> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await enc.readEncrypted(SNAPSHOT_UPGRADE_FILE)).toString("utf8"));
  } catch (error) {
    if (error instanceof KeyUnavailableError) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT") return { found: "none" };
    return {
      found: "unopened",
      code: typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : "not-recognised",
    };
  }
  const copies = (parsed as { copies?: unknown } | null)?.copies;
  if (
    (parsed as { v?: unknown } | null)?.v !== 1 ||
    typeof copies !== "object" ||
    copies === null ||
    Array.isArray(copies)
  ) {
    return { found: "unopened", code: "not-recognised" };
  }
  const entries = Object.entries(copies as Record<string, unknown>);
  if (
    !entries.every(
      ([id, noted]) =>
        isOlderPlainSnapshotName(id) && typeof noted === "string" && NOTED_RECORD_RE.test(noted),
    )
  ) {
    return { found: "unopened", code: "not-recognised" };
  }
  return { found: "copies", copies: new Map(entries as [string, NotedRecord][]) };
}

/**
 * Writes what is left of the note once copies are dropped from it. Only ever run holding the
 * lock of the sealing of older copies: the note is only ever made smaller, and only there.
 */
export async function writeOlderSnapshotsNote(
  enc: EncryptedStore,
  copies: ReadonlyMap<string, NotedRecord>,
): Promise<void> {
  const sorted = Object.fromEntries([...copies].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  await enc.writeEncrypted(SNAPSHOT_UPGRADE_FILE, JSON.stringify({ v: 1, copies: sorted }));
}

const SNAPSHOT_KEY_BYTES = 32;
/** How much of a file goes into one sealed piece. */
const PIECE_BYTES = 4 * 1024 * 1024;

const vaultKeys = new WeakMap<EncryptedStore, Buffer>();

function readKey(enc: EncryptedStore): Buffer | null {
  try {
    return enc.readEncryptedSync(SNAPSHOT_KEY_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The key the undo copies are sealed with, made on first use. Throws (and writes nothing)
 * when `enc` cannot unlock, when the sealed key is there and does not open, and when it is
 * not there but copies sealed with it are (`SnapshotKeyMissingError`).
 */
function snapshotKey(enc: EncryptedStore, mayCreate = true): Buffer {
  const cached = vaultKeys.get(enc);
  if (cached) return cached;
  let key = readKey(enc);
  if (key === null) {
    if (!mayCreate) throw new Error(`There is no "${SNAPSHOT_KEY_FILE}" to open this copy with.`);
    const sealedCopies = foldersWithSealedCopies(enc.dataDir);
    if (sealedCopies.length > 0) throw new SnapshotKeyMissingError(sealedCopies);
    // What an older version left in plain is noted before there is a key: once there is, a
    // plain folder found there is not an older version's (`SNAPSHOT_UPGRADE_FILE`).
    noteOlderSnapshots(enc);
    // Made only if it is still not there: when another of her programs makes it in the same
    // moment, one of the two is put in place and both go on with that one (read back).
    enc.createEncryptedSync(SNAPSHOT_KEY_FILE, randomBytes(SNAPSHOT_KEY_BYTES));
    key = readKey(enc);
    if (key === null) throw new Error(`Could not verify the newly written "${SNAPSHOT_KEY_FILE}".`);
  }
  if (key.length !== SNAPSHOT_KEY_BYTES) {
    throw new Error(`"${SNAPSHOT_KEY_FILE}" does not hold a ${SNAPSHOT_KEY_BYTES}-byte key.`);
  }
  vaultKeys.set(enc, key);
  return key;
}

/**
 * Makes the key the local copies are sealed with, if it is not there yet. A profile restore
 * seals copies of what it replaces, and by then nothing more may be written under her data
 * folder through her store (`dataDirFreeze.ts`): the key is made before that.
 */
export function ensureLocalCopyKey(enc: EncryptedStore): void {
  snapshotKey(enc);
}

/**
 * A sealer for another kind of copy that stays on this computer (the copies a profile restore
 * keeps of what it replaces), keyed apart from the undo copies but from the same sealed key,
 * so it opens after a change of her data key in the same way. It only seals and opens: it
 * reads and writes no file under `dir`. With `mayCreateKey` false it throws when the key is
 * not there yet (to open a copy, never make one).
 */
export function localCopySealer(
  enc: EncryptedStore,
  purpose: string,
  dir: string,
  mayCreateKey = true,
): EncryptedStore {
  const mac = createHmac("sha256", snapshotKey(enc, mayCreateKey));
  mac.update("local-copy\u0000", "utf8");
  mac.update(purpose, "utf8");
  return new EncryptedStore({ dataDir: dir, key: mac.digest() });
}

async function writePrivateAtomic(
  target: string,
  bytes: Buffer,
  { flush }: { flush: boolean },
): Promise<void> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  // Owner-only, at a new name never written through a link (as before), and put in place by a
  // rename tried again while Windows refuses it for a moment. Flushed to the disk only when
  // asked: a snapshot's manifest is, each of its many pieces is not (see `writeFileReplacing`).
  if (flush) await writeFileDurably(target, bytes);
  else await writeFileReplacing(target, bytes);
}

export interface SealedCopy {
  /** SHA-256 of the bytes that were sealed. */
  sha256: string;
  sizeBytes: number;
  /** How many sealed pieces the copy is kept in (at least one, also for an empty file). */
  pieces: number;
}

export class SnapshotVault {
  private readonly key: Buffer;
  /** Seals and opens with the snapshot key; it never reads or writes a file itself. */
  private readonly sealer: EncryptedStore;

  /** Throws when `enc` cannot unlock: nothing is then written under `snapshotRoot`. */
  constructor(enc: EncryptedStore, snapshotRoot: string) {
    this.key = snapshotKey(enc);
    this.sealer = new EncryptedStore({ dataDir: snapshotRoot, key: this.key });
  }

  /** The folder name of a snapshot: the same id always gives the same name, and only with the key. */
  dirName(snapshotId: string): string {
    const mac = createHmac("sha256", this.key);
    mac.update("snapshot-dir\u0000", "utf8");
    mac.update(snapshotId, "utf8");
    return `s-${mac.digest("hex").slice(0, 32)}`;
  }

  private pieceContext(dirName: string, backupRelPath: string, index: number): string {
    return `snapshot:${dirName}:${backupRelPath}:${index}`;
  }

  private piecePath(snapshotDir: string, backupRelPath: string, index: number): string {
    return join(snapshotDir, `${backupRelPath}.p${index}`);
  }

  /** Seals the file at `src` into `snapshotDir` under `backupRelPath`, piece by piece. */
  async sealFile(
    src: string,
    snapshotDir: string,
    dirName: string,
    backupRelPath: string,
  ): Promise<SealedCopy> {
    const handle = await openNoFollow(src, fsConstants.O_RDONLY);
    const hash = createHash("sha256");
    let sizeBytes = 0;
    let pieces = 0;
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new Error("Snapshot refused: the target is not a regular file.");
      }
      // One byte more than it holds shows its end; it takes a whole piece's room if it grew.
      let buffer = Buffer.allocUnsafe(Math.min(info.size + 1, PIECE_BYTES));
      for (;;) {
        let filled = 0;
        while (filled < PIECE_BYTES) {
          if (filled === buffer.length) {
            buffer = Buffer.concat([buffer], PIECE_BYTES);
          }
          const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, null);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        if (filled === 0 && pieces > 0) break;
        const piece = buffer.subarray(0, filled);
        hash.update(piece);
        sizeBytes += filled;
        const envelope = this.sealer.seal(piece, this.pieceContext(dirName, backupRelPath, pieces));
        await writePrivateAtomic(
          this.piecePath(snapshotDir, backupRelPath, pieces),
          Buffer.from(JSON.stringify(envelope), "utf8"),
          { flush: false },
        );
        pieces += 1;
        if (filled < PIECE_BYTES) break;
      }
    } catch (error) {
      // Half a copy is of no use, and what it takes is missing for the next one on a full disk.
      for (let index = 0; index <= pieces; index += 1) {
        await rm(this.piecePath(snapshotDir, backupRelPath, index), { force: true }).catch(
          () => undefined,
        );
      }
      throw error;
    } finally {
      await handle.close().catch(() => undefined);
    }
    return { sha256: hash.digest("hex"), sizeBytes, pieces };
  }

  private async openPiece(
    snapshotDir: string,
    dirName: string,
    backupRelPath: string,
    index: number,
  ): Promise<Buffer> {
    const raw = await readFileNoFollow(this.piecePath(snapshotDir, backupRelPath, index));
    return this.sealer.unseal(
      raw.toString("utf8"),
      this.pieceContext(dirName, backupRelPath, index),
    );
  }

  /** SHA-256 of a sealed copy's bytes, or null when a piece is missing or does not open. */
  async hashCopy(
    snapshotDir: string,
    dirName: string,
    backupRelPath: string,
    pieces: number,
  ): Promise<string | null> {
    const hash = createHash("sha256");
    try {
      for (let index = 0; index < pieces; index += 1) {
        hash.update(await this.openPiece(snapshotDir, dirName, backupRelPath, index));
      }
    } catch {
      return null;
    }
    return hash.digest("hex");
  }

  /**
   * Writes a sealed copy's bytes to the new file `dst` (it must not exist; mode 0600).
   * Throws, and removes `dst`, when a piece does not open or the bytes are not the ones
   * `expectedSha256` names.
   */
  async openCopyTo(
    snapshotDir: string,
    dirName: string,
    backupRelPath: string,
    pieces: number,
    dst: string,
    expectedSha256: string,
  ): Promise<void> {
    const handle = await openNoFollow(
      dst,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    const hash = createHash("sha256");
    try {
      for (let index = 0; index < pieces; index += 1) {
        const piece = await this.openPiece(snapshotDir, dirName, backupRelPath, index);
        hash.update(piece);
        await handle.writeFile(piece);
      }
      await handle.close();
      const actual = Buffer.from(hash.digest("hex"), "utf8");
      const expected = Buffer.from(expectedSha256.toLowerCase(), "utf8");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw new Error("Snapshot backup integrity check failed while restoring.");
      }
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(dst, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async writeManifest(snapshotDir: string, dirName: string, record: unknown): Promise<void> {
    const text = (await textInTurns(record)) ?? "";
    const envelope = this.sealer.seal(text, `snapshot:${dirName}:manifest`);
    await writePrivateAtomic(
      join(snapshotDir, SNAPSHOT_MANIFEST_FILE),
      Buffer.from(JSON.stringify(envelope), "utf8"),
      { flush: true },
    );
  }

  /**
   * The sealed record's JSON text, or null when the snapshot has none. Throws when the
   * record is there but does not open with this key.
   */
  async readManifest(snapshotDir: string, dirName: string): Promise<string | null> {
    let raw: Buffer;
    try {
      raw = await readFileNoFollow(join(snapshotDir, SNAPSHOT_MANIFEST_FILE));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw error;
    }
    return this.sealer
      .unseal(raw.toString("utf8"), `snapshot:${dirName}:manifest`)
      .toString("utf8");
  }
}
