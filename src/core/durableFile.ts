import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { openNoFollow, openNoFollowSync } from "./noFollowOpen.ts";

/**
 * Writing a file so that it is still there, whole, after a crash or a power cut: her key slots,
 * the keys sealed with her data key and the rest of her sealed state are each written this way.
 *
 * A rename makes the new file appear whole or not at all, but only in the page cache: until its
 * bytes and the folder entry reach the disk, a power cut can leave the old file, an empty one,
 * or none. So the bytes go to a new file beside the target (mode 0600, made exclusively, never
 * through a link), that file is flushed to the disk, it is renamed over the target, and then the
 * folder is flushed, which makes the rename itself last.
 *
 * Windows: the rename replaces the target (Node renames with MOVEFILE_REPLACE_EXISTING), and a
 * folder cannot be opened to flush it; NTFS journals the rename itself, so that step is left out.
 * A rename over a file another program holds open (antivirus, the search indexer, another of her
 * programs reading it) is refused for a moment there: it is tried again a few times, briefly
 * (`WINDOWS_RENAME_RETRY_DELAYS_MS`), then the last error is thrown. Never a copy over the
 * target instead, which a crash could leave half written.
 *
 * Links: the new file's name is random, and it is made with O_CREAT|O_EXCL through
 * `openNoFollow`, which refuses a link there on every platform (on Windows by checking that the
 * open file is the one at the name). Its mode is set on the open file, never by name. The
 * rename moves a name, never what a link leads to: a link at the target's name is replaced,
 * and what it led to is left as it was.
 */

const DIRECTORY = fsConstants.O_DIRECTORY ?? 0;
const CREATE_NEW = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;

/**
 * The waits before each new try of a rename Windows refused because the target is held open:
 * six tries over 310 ms of waiting in all.
 */
export const WINDOWS_RENAME_RETRY_DELAYS_MS: readonly number[] = [10, 20, 40, 80, 160];

/** What Windows says when a rename's target is held open by another program. */
const WINDOWS_TARGET_HELD = new Set(["EPERM", "EACCES", "EBUSY"]);

/** The wait before try `attempt + 1`, or null when that error is not tried again. */
function retryDelay(error: unknown, attempt: number, platform: NodeJS.Platform): number | null {
  if (platform !== "win32") return null;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === undefined || !WINDOWS_TARGET_HELD.has(code)) return null;
  return WINDOWS_RENAME_RETRY_DELAYS_MS[attempt] ?? null;
}

/** Holds this thread for `ms` (only between tries of a refused rename, a few ms at a time). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Renames `from` over `to` (`renameSync`); on Windows, a refusal because `to` is held open is
 * tried again (`WINDOWS_RENAME_RETRY_DELAYS_MS`), and then thrown.
 */
export function renameReplacingSync(
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const delay = retryDelay(error, attempt, platform);
      if (delay === null) throw error;
      sleepSync(delay);
    }
  }
}

/** As `renameReplacingSync`, without holding the thread. */
export async function renameReplacing(
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const delay = retryDelay(error, attempt, platform);
      if (delay === null) throw error;
      await new Promise((resolveWait) => setTimeout(resolveWait, delay));
    }
  }
}

/** Filesystems that cannot flush a folder say so with one of these; the write still stands. */
function folderFlushUnsupported(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EINVAL" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EISDIR";
}

/** Flushes the folder `dir` to the disk, so a rename, link or removal in it lasts. */
export function syncFolderSync(dir: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  const fd = openSync(dir, fsConstants.O_RDONLY | DIRECTORY);
  try {
    fsyncSync(fd);
  } catch (error) {
    if (!folderFlushUnsupported(error)) throw error;
  } finally {
    closeSync(fd);
  }
}

/** As `syncFolderSync`, without holding the thread. */
export async function syncFolder(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform === "win32") return;
  const handle = await open(dir, fsConstants.O_RDONLY | DIRECTORY);
  try {
    await handle.sync();
  } catch (error) {
    if (!folderFlushUnsupported(error)) throw error;
  } finally {
    await handle.close();
  }
}

/** The name of a new file beside `targetPath` for its next contents: `<name>.<16 hex>.tmp`. */
export function tempPathBeside(targetPath: string): string {
  return `${targetPath}.${randomBytes(8).toString("hex")}.tmp`;
}

/** What is written: bytes as they are, or text as UTF-8. */
export type FileContents = Uint8Array | string;

/**
 * Writes `bytes` to the new file `tmpPath` (made exclusively, `mode` 0600 unless another is
 * asked for, never through a link) and flushes it to the disk. The file is removed again if any
 * of that fails; when it could not be made, what is at the name is not hers and is left there.
 */
export function writeFlushedFileSync(tmpPath: string, bytes: FileContents, mode = 0o600): void {
  const fd = openNoFollowSync(tmpPath, CREATE_NEW, mode);
  let closed = false;
  try {
    try {
      fchmodSync(fd, mode);
    } catch {
      // A filesystem without modes: the file was made with `mode` where modes exist.
    }
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closed = true;
    closeSync(fd);
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Already failing: the first error is the one that matters.
      }
    }
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/** As `writeFlushedFileSync`, without holding the thread. */
export async function writeFlushedFile(
  tmpPath: string,
  bytes: FileContents,
  mode = 0o600,
): Promise<void> {
  await writeNewFile(tmpPath, bytes, mode, true);
}

/** `writeFlushedFile`, flushing to the disk only when `flush` says to. */
async function writeNewFile(
  tmpPath: string,
  bytes: FileContents,
  mode: number,
  flush: boolean,
): Promise<void> {
  const handle = await openNoFollow(tmpPath, CREATE_NEW, mode);
  let closed = false;
  try {
    await handle.chmod(mode).catch(() => undefined);
    await handle.writeFile(bytes);
    if (flush) await handle.sync();
    closed = true;
    await handle.close();
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Replaces `targetPath` with `bytes` so that, after a crash or a power cut at any moment, it
 * holds either what it held before or all of `bytes`, and once this returns, `bytes`. The file
 * is owner-only (0600) unless another `mode` is asked for (a certificate others may read).
 */
export function writeFileDurablySync(targetPath: string, bytes: FileContents, mode = 0o600): void {
  const tmpPath = tempPathBeside(targetPath);
  writeFlushedFileSync(tmpPath, bytes, mode);
  try {
    renameReplacingSync(tmpPath, targetPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  syncFolderSync(dirname(targetPath));
}

/** As `writeFileDurablySync`, without holding the thread. */
export async function writeFileDurably(
  targetPath: string,
  bytes: FileContents,
  mode = 0o600,
): Promise<void> {
  const tmpPath = tempPathBeside(targetPath);
  await writeFlushedFile(tmpPath, bytes, mode);
  try {
    await renameReplacing(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await syncFolder(dirname(targetPath));
}

/**
 * As `writeFileDurably`, without flushing to the disk: the same new file beside the target (made
 * exclusively, never through a link, owner-only unless another `mode` is asked for) and the same
 * rename tried again while Windows refuses it. For many small files saved together whose loss in
 * a crash costs only what they were kept for, as the pieces of an undo snapshot: flushing each
 * took 2.1 s for 500 pieces on an NVMe disk, against 23 ms without, held up before the action
 * they let be undone. The file appears whole or not at all; after a power cut it may be gone.
 */
export async function writeFileReplacing(
  targetPath: string,
  bytes: FileContents,
  mode = 0o600,
): Promise<void> {
  const tmpPath = tempPathBeside(targetPath);
  await writeNewFile(tmpPath, bytes, mode, false);
  try {
    await renameReplacing(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** What a cut-short save may leave after `<file>.`: this writer's name, or an older version's. */
const SAVE_LEFTOVER = /^(?:[0-9a-f]{16}\.|[0-9a-f]{8}\.)?tmp$/;

/**
 * Removes what a save of `file` cut short by a crash may have left beside it, each a whole copy
 * of what was being saved: `<file>.<16 hex>.tmp` from this writer, and `<file>.tmp` or
 * `<file>.<8 hex>.tmp` from older versions. For when `file`'s readable copy is deleted because her
 * data is sealed now, or forgotten: a copy at a random name is never written over by a later save,
 * as the older fixed name was. Only regular files of exactly those names; a link or a folder there
 * is left as it is, and so is everything else in the folder. Best effort: what cannot be removed
 * now is found again the next time.
 */
export async function removeSaveLeftovers(file: string): Promise<void> {
  const dir = dirname(file);
  const stem = `${basename(file)}.`;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(stem) || !SAVE_LEFTOVER.test(name.slice(stem.length))) continue;
    const leftover = join(dir, name);
    const info = await lstat(leftover).catch(() => null);
    if (info?.isFile()) await rm(leftover, { force: true }).catch(() => undefined);
  }
}
