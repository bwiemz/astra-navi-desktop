import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { chmod, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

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
 */

const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const DIRECTORY = fsConstants.O_DIRECTORY ?? 0;
const CREATE_NEW = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | NO_FOLLOW;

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

/**
 * Writes `bytes` to the new file `tmpPath` (made exclusively, mode 0600, never through a
 * link) and flushes it to the disk. The file is removed again if any of that fails.
 */
export function writeFlushedFileSync(tmpPath: string, bytes: Uint8Array): void {
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, CREATE_NEW, 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // A filesystem without modes: the file was made 0600 where modes exist.
    }
  } catch (error) {
    if (fd !== null) {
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
export async function writeFlushedFile(tmpPath: string, bytes: Uint8Array): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmpPath, CREATE_NEW, 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await chmod(tmpPath, 0o600).catch(() => undefined);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Replaces `targetPath` with `bytes` so that, after a crash or a power cut at any moment, it
 * holds either what it held before or all of `bytes`, and once this returns, `bytes`.
 */
export function writeFileDurablySync(targetPath: string, bytes: Uint8Array): void {
  const tmpPath = tempPathBeside(targetPath);
  writeFlushedFileSync(tmpPath, bytes);
  try {
    renameSync(tmpPath, targetPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  syncFolderSync(dirname(targetPath));
}

/** As `writeFileDurablySync`, without holding the thread. */
export async function writeFileDurably(targetPath: string, bytes: Uint8Array): Promise<void> {
  const tmpPath = tempPathBeside(targetPath);
  await writeFlushedFile(tmpPath, bytes);
  try {
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await syncFolder(dirname(targetPath));
}
