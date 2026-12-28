import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  openSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { link, lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Opening a file without following a link at its own name, on every platform. Every open of
 * hers that must not go through a link goes through here (a test holds src/ to that).
 *
 * Where the system has O_NOFOLLOW (Linux, macOS), it is added to the open: a link at the name
 * fails it with ELOOP, and O_CREAT|O_EXCL refuses a link as an existing name (EEXIST).
 *
 * Windows has no O_NOFOLLOW: Node's `fs.constants` has none there, and every open is a
 * CreateFileW that follows a symbolic link or junction at the name. A Windows PC wrote the
 * Deck Log into a link's target that way. There the open is checked instead:
 *
 * 1. The name is looked at (lstat). A link there is refused (ELOOP): a symbolic link, or a
 *    junction or app-execution link, which Node reports as one too.
 * 2. A file that is there is opened as it is (OPEN_EXISTING), never truncated by the open
 *    itself: what it opens is not known yet to be the file at the name.
 *    A file that is not there is never made by an open at its name. CREATE_NEW and OPEN_ALWAYS
 *    both follow a link put there meanwhile that leads nowhere, and make an empty file (or, for
 *    a junction, a folder) where it leads before anything can refuse it. It is made instead at
 *    an unguessable name beside it and given its own name by a hard link (CreateHardLinkW),
 *    which refuses any name that is taken, a link of any kind included, and makes nothing where
 *    a link leads; then the unguessable name is removed. A drive that makes no hard links
 *    (FAT, exFAT, which hold no links either; `DRIVE_MAKES_NO_HARD_LINKS`) is opened with
 *    CREATE_NEW at the name, as before. Any other error of the link refuses the open.
 * 3. The open file must be the very file now at the name: the name is looked at again, without
 *    following, and must not be a link and must have the open file's volume and file id
 *    (compared as bigints: an NTFS file id does not fit a double). A link there is refused at
 *    once (ELOOP). Another plain file there, or none, is what a writer replacing the file
 *    leaves: the file is closed and opened again. (Windows refuses to rename a file over one
 *    that is open, but another file may be at the name by the time of the open.) A file system
 *    that gives no file ids cannot be checked, and is refused.
 * 4. Only then is it truncated, when that was asked.
 *
 * A name that changes between the look and the open, or between the open and the second look,
 * is looked at again, a few times (`CHECKED_OPEN_TRIES`); then the open is refused with the
 * last error (ELOOP when the open file never was the one at the name). A file the caller makes
 * with O_CREAT|O_EXCL is not made again: another file at its name after that is refused.
 * Only the file's own name is checked, as O_NOFOLLOW checks only it: a folder on the way may be
 * a link.
 *
 * Errors keep the system's codes (ENOENT, EEXIST, EISDIR, ...); a refused link is ELOOP, with
 * a message that begins "Refused " and names the file only, never its folders.
 */

/** A link at the name, or an open that did not end at the file there: refused. */
export class LinkAtNameError extends Error {
  readonly code = "ELOOP" as const;
  constructor(path: string, why: string) {
    super(`Refused "${basename(path)}": ${why}`);
    this.name = "LinkAtNameError";
  }
}

/** How many times a name that changed between the look and the open is looked at again. */
const CHECKED_OPEN_TRIES = 4;

const { O_CREAT, O_EXCL, O_TRUNC } = fsConstants;

/** The system's O_NOFOLLOW, or null where the open must be checked instead (Windows). */
function nativeNoFollow(platform: NodeJS.Platform): number | null {
  if (platform === "win32") return null;
  return fsConstants.O_NOFOLLOW ?? null;
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** What to open with, once the name has been looked at; see the steps above. */
interface CheckedPlan {
  flags: number;
  /** The open makes the file (O_CREAT|O_EXCL). */
  makesIt: boolean;
  /** An error of the open that means the name changed since the look: looked at again. */
  changed: string | null;
  /** Another file at the name after the open is looked at again (not when the caller made it). */
  mayLookAgain: boolean;
}

function checkedPlan(path: string, flags: number, atName: BigIntStats | undefined): CheckedPlan {
  const creates = (flags & O_CREAT) !== 0;
  const exclusive = creates && (flags & O_EXCL) !== 0;
  // Never truncated by the open: what it opens is not known yet to be the file at the name.
  const base = flags & ~(O_CREAT | O_EXCL | O_TRUNC);
  if (exclusive) {
    // Any name that is taken, a link included (one that leads nowhere too), is taken: as POSIX
    // says. Looked at first, so the open is never asked to make a file at a link, which NTFS
    // may follow to make it where the link leads.
    if (atName !== undefined) throw nameTaken(path);
    return { flags: base | O_CREAT | O_EXCL, makesIt: true, changed: null, mayLookAgain: false };
  }
  if (atName?.isSymbolicLink()) {
    throw new LinkAtNameError(path, "it is a link, and a link at its name is not opened.");
  }
  if (atName === undefined && creates) {
    // Made new; something made at the name since the look is looked at again.
    return { flags: base | O_CREAT | O_EXCL, makesIt: true, changed: "EEXIST", mayLookAgain: true };
  }
  // Opened as it is (OPEN_EXISTING). Removed since the look: looked at again, to be made.
  return { flags: base, makesIt: false, changed: creates ? "ENOENT" : null, mayLookAgain: true };
}

/** What an exclusive create at a name that is taken gives, as the system's own open does. */
function nameTaken(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EEXIST: file already exists, open '${path}'`), {
    code: "EEXIST",
    syscall: "open",
    path,
  });
}

/**
 * The refusal when the open file never was the one at the name. Still a refusal (ELOOP) when the
 * name is simply gone, never ENOENT: a caller that takes ENOENT for "none there yet" must not be
 * handed one for a name that changed under it. Only the words say which it was (on a Windows PC,
 * a test removed its folder while a save was being made in it, and was told of a link).
 */
function notTheFileAtName(path: string, gone: boolean): LinkAtNameError {
  return new LinkAtNameError(
    path,
    gone
      ? "its name was removed while it was being opened, so what was opened cannot be told from what was there."
      : "what was opened is not the file at its name (it went through a link, or the name kept changing).",
  );
}

/**
 * True when `opened` is the file at `path` now (`atName`, looked at without following a link;
 * undefined when nothing is there). False when another plain file, or none, is there and the
 * open may be made again. Throws for a link there, and for anything that cannot be checked.
 */
function openedAtName(
  path: string,
  opened: BigIntStats,
  atName: BigIntStats | undefined,
  plan: CheckedPlan,
): boolean {
  if (atName?.isSymbolicLink()) {
    throw new LinkAtNameError(path, "a link was put at its name while it was being opened.");
  }
  if (opened.ino === 0n && (atName === undefined || atName.ino === 0n)) {
    throw new LinkAtNameError(
      path,
      "this drive gives no file ids, so it cannot be told whether the open went through a link.",
    );
  }
  if (sameFile(opened, atName)) return true;
  if (plan.mayLookAgain) return false;
  throw notTheFileAtName(path, atName === undefined);
}

/**
 * Errors only a drive that makes no hard links answers a link with: ENOTSUP and EOPNOTSUPP,
 * EISDIR (Windows' ERROR_INVALID_FUNCTION, as libuv reads it), ENOSYS. A new file falls back
 * to an open at its name only on these. Not EPERM: on Windows it says access was refused
 * (ERROR_ACCESS_DENIED), which is no answer about hard links, and a fallback on a refusal is an
 * open at the name for a reason the drive never gave. (A name another program is deleting gives
 * a link EEXIST there, as a Windows PC showed: taken, and looked at again.)
 */
const DRIVE_MAKES_NO_HARD_LINKS: ReadonlySet<string> = new Set([
  "ENOTSUP",
  "EOPNOTSUPP",
  "EISDIR",
  "ENOSYS",
]);

/**
 * True when a hard link failed in a way that says the drive makes none, for a file placed
 * whole by a link whose fallback does not depend on the name being free (the key files in
 * encryptedStore.ts): the codes above, and EPERM, which Linux's vfat gives.
 */
export function meansNoHardLinks(error: unknown): boolean {
  const code = codeOf(error);
  return code === "EPERM" || (code !== undefined && DRIVE_MAKES_NO_HARD_LINKS.has(code));
}

/** What making a file at a free name by a hard link came to, when it gave no open file. */
type NotMade = "taken" | "no hard links";

/** The name of a file that `nameBeside` gave: empty, and gone within a blink unless the PC went off. */
export const MADE_BESIDE_NAME = /^\.astra-new-[0-9a-f]{24}$/;

/** An unguessable name in the same folder as `path`, so a hard link from it can be made. */
function nameBeside(path: string): string {
  return join(dirname(path), `.astra-new-${randomBytes(12).toString("hex")}`);
}

/** An error of the open at `beside`, said of `path`, the file the caller asked for. */
function namingTheFile(error: unknown, beside: string, path: string): unknown {
  const failure = error as NodeJS.ErrnoException | null;
  if (failure === null || typeof failure !== "object" || typeof failure.message !== "string") {
    return error;
  }
  failure.message = failure.message.split(beside).join(path);
  if (failure.path === beside) failure.path = path;
  return failure;
}

function notMadeBecause(error: unknown): NotMade {
  const code = codeOf(error);
  if (code === "EEXIST") return "taken";
  if (code !== undefined && DRIVE_MAKES_NO_HARD_LINKS.has(code)) return "no hard links";
  throw error;
}

/** True when the file at `path`, looked at without following, is `opened`. */
function sameFile(opened: BigIntStats, atName: BigIntStats | undefined): boolean {
  return atName !== undefined && atName.dev === opened.dev && atName.ino === opened.ino;
}

/**
 * Makes the file at `path`, free when it was looked at, without an open at `path` (step 2
 * above): the open file, or why there is none. `flags` include O_CREAT|O_EXCL.
 */
async function makeByHardLink(
  path: string,
  flags: number,
  mode: number | undefined,
): Promise<FileHandle | NotMade> {
  const beside = nameBeside(path);
  let handle: FileHandle;
  try {
    handle = await open(beside, flags, mode);
  } catch (error) {
    throw namingTheFile(error, beside, path);
  }
  try {
    await link(beside, path);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(beside).catch(() => undefined);
    return notMadeBecause(error);
  }
  try {
    await unlink(beside);
    return handle;
  } catch (error) {
    // Her file is never left with a second name: it goes from its own as well, if it is still
    // the one made here (nothing was written to it yet).
    const opened = await handle.stat({ bigint: true }).catch(() => undefined);
    await handle.close().catch(() => undefined);
    const atName = await lstatIfThere(path).catch(() => undefined);
    if (opened !== undefined && sameFile(opened, atName)) await unlink(path).catch(() => undefined);
    throw error;
  }
}

/** As `makeByHardLink`, holding the thread; returns a file descriptor. */
function makeByHardLinkSync(
  path: string,
  flags: number,
  mode: number | undefined,
): number | NotMade {
  const beside = nameBeside(path);
  let fd: number;
  try {
    fd = openSync(beside, flags, mode);
  } catch (error) {
    throw namingTheFile(error, beside, path);
  }
  try {
    linkSync(beside, path);
  } catch (error) {
    closeQuietly(fd);
    unlinkQuietly(beside);
    return notMadeBecause(error);
  }
  try {
    unlinkSync(beside);
    return fd;
  } catch (error) {
    let opened: BigIntStats | undefined;
    try {
      opened = fstatSync(fd, { bigint: true });
    } catch {
      opened = undefined;
    }
    closeQuietly(fd);
    let atName: BigIntStats | undefined;
    try {
      atName = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    } catch {
      atName = undefined;
    }
    if (opened !== undefined && sameFile(opened, atName)) unlinkQuietly(path);
    throw error;
  }
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Being given up on either way: the close's error does not change that.
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Only a name this open made: left if it cannot be removed.
  }
}

async function lstatIfThere(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * `fs.promises.open(path, flags, mode)` that never opens through a link at `path` itself (see
 * above). `platform` is for tests that stand in another system.
 */
export async function openNoFollow(
  path: string,
  flags: number,
  mode?: number,
  platform: NodeJS.Platform = process.platform,
): Promise<FileHandle> {
  const noFollow = nativeNoFollow(platform);
  if (noFollow !== null) return open(path, flags | noFollow, mode);
  let lastError: unknown = null;
  let hardLinks = true;
  for (let attempt = 0; attempt < CHECKED_OPEN_TRIES; attempt += 1) {
    const plan = checkedPlan(path, flags, await lstatIfThere(path));
    let handle: FileHandle;
    try {
      const made = plan.makesIt && hardLinks ? await makeByHardLink(path, plan.flags, mode) : null;
      if (made === "taken") throw nameTaken(path);
      if (made === "no hard links") hardLinks = false;
      handle =
        made !== null && made !== "no hard links" ? made : await open(path, plan.flags, mode);
    } catch (error) {
      if (codeOf(error) !== plan.changed) throw error;
      lastError = error;
      continue;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (openedAtName(path, opened, await lstatIfThere(path), plan)) {
        if ((flags & O_TRUNC) !== 0 && !plan.makesIt) await handle.truncate(0);
        return handle;
      }
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
    // Another file at the name since the open (a writer replacing it): opened again.
    await handle.close().catch(() => undefined);
    lastError = notTheFileAtName(path, false);
  }
  throw lastError;
}

/** As `openNoFollow`, holding the thread; returns a file descriptor. */
export function openNoFollowSync(
  path: string,
  flags: number,
  mode?: number,
  platform: NodeJS.Platform = process.platform,
): number {
  const noFollow = nativeNoFollow(platform);
  if (noFollow !== null) return openSync(path, flags | noFollow, mode);
  let lastError: unknown = null;
  let hardLinks = true;
  for (let attempt = 0; attempt < CHECKED_OPEN_TRIES; attempt += 1) {
    const plan = checkedPlan(path, flags, lstatSync(path, { bigint: true, throwIfNoEntry: false }));
    let fd: number;
    try {
      const made = plan.makesIt && hardLinks ? makeByHardLinkSync(path, plan.flags, mode) : null;
      if (made === "taken") throw nameTaken(path);
      if (made === "no hard links") hardLinks = false;
      fd = typeof made === "number" ? made : openSync(path, plan.flags, mode);
    } catch (error) {
      if (codeOf(error) !== plan.changed) throw error;
      lastError = error;
      continue;
    }
    let refusal: unknown = null;
    try {
      const atNameNow = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (openedAtName(path, fstatSync(fd, { bigint: true }), atNameNow, plan)) {
        if ((flags & O_TRUNC) !== 0 && !plan.makesIt) ftruncateSync(fd, 0);
        return fd;
      }
      // Another file at the name since the open (a writer replacing it): opened again.
      lastError = notTheFileAtName(path, false);
    } catch (error) {
      refusal = error;
    }
    closeQuietly(fd);
    if (refusal !== null) throw refusal;
  }
  throw lastError;
}

/**
 * Copies `source` to `target`, a new file, as `copyFile(source, target, COPYFILE_EXCL)` does,
 * but never through a link at either name: on Windows COPYFILE_EXCL is CopyFileW's
 * fail-if-exists, which writes the copy where a link at `target` leads when that is nowhere,
 * and keeps the link. A taken `target`, a link included, is refused (EEXIST); a link at
 * `source` is refused (ELOOP). A copy that fails part way is removed again.
 */
export async function copyFileNoFollow(
  source: string,
  target: string,
  mode = 0o600,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const from = await openNoFollow(source, fsConstants.O_RDONLY, undefined, platform);
  try {
    const to = await openNoFollow(target, fsConstants.O_WRONLY | O_CREAT | O_EXCL, mode, platform);
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const { bytesRead } = await from.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        let written = 0;
        while (written < bytesRead) {
          written += (await to.write(buffer, written, bytesRead - written)).bytesWritten;
        }
      }
    } catch (error) {
      await to.close().catch(() => undefined);
      // Only the file this copy made, which it has just made: nothing of anyone else's.
      await unlink(target).catch(() => undefined);
      throw error;
    }
    try {
      await to.close();
    } catch (error) {
      await unlink(target).catch(() => undefined);
      throw error;
    }
  } finally {
    await from.close().catch(() => undefined);
  }
}
