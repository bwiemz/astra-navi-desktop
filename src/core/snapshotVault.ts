import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type Dirent, constants as fsConstants, lstatSync, readdirSync } from "node:fs";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EncryptedStore, readFileNoFollow } from "./encryptedStore.ts";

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

async function writePrivateAtomic(target: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      tmp,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
      0o600,
    );
    await handle.writeFile(bytes);
    await handle.close();
    handle = null;
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, target);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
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
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const handle = await open(src, fsConstants.O_RDONLY | noFollow);
    const hash = createHash("sha256");
    let sizeBytes = 0;
    let pieces = 0;
    try {
      if (!(await handle.stat()).isFile()) {
        throw new Error("Snapshot refused: the target is not a regular file.");
      }
      const buffer = Buffer.allocUnsafe(PIECE_BYTES);
      for (;;) {
        let filled = 0;
        while (filled < PIECE_BYTES) {
          const { bytesRead } = await handle.read(buffer, filled, PIECE_BYTES - filled, null);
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
        );
        pieces += 1;
        if (filled < PIECE_BYTES) break;
      }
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
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const handle = await open(
      dst,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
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
    const envelope = this.sealer.seal(JSON.stringify(record), `snapshot:${dirName}:manifest`);
    await writePrivateAtomic(
      join(snapshotDir, SNAPSHOT_MANIFEST_FILE),
      Buffer.from(JSON.stringify(envelope), "utf8"),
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
