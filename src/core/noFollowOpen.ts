import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  type BigIntStats,
} from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";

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
 * 2. It is opened in a way that changes nothing through a link that is put there meanwhile:
 *    never truncated by the open itself, and made only with O_CREAT|O_EXCL (CREATE_NEW), which
 *    refuses a name that is taken, a link included. A file that is there is opened, not made.
 * 3. The open file must be the very file now at the name: the name is looked at again, without
 *    following, and must not be a link and must have the open file's volume and file id
 *    (compared as bigints: an NTFS file id does not fit a double). A link there is refused at
 *    once (ELOOP). Another plain file there, or none, is what a writer replacing the file
 *    leaves (a new file renamed over it, which Windows allows while it is open): the file is
 *    closed and opened again. A file system that gives no file ids cannot be checked, and is
 *    refused.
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

/** The refusal when the open file never was the one at the name. */
function notTheFileAtName(path: string): LinkAtNameError {
  return new LinkAtNameError(
    path,
    "what was opened is not the file at its name (it went through a link, or the name kept changing).",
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
  if (atName !== undefined && opened.dev === atName.dev && opened.ino === atName.ino) return true;
  if (plan.mayLookAgain) return false;
  throw notTheFileAtName(path);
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
  for (let attempt = 0; attempt < CHECKED_OPEN_TRIES; attempt += 1) {
    const plan = checkedPlan(path, flags, await lstatIfThere(path));
    let handle: FileHandle;
    try {
      handle = await open(path, plan.flags, mode);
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
    lastError = notTheFileAtName(path);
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
  for (let attempt = 0; attempt < CHECKED_OPEN_TRIES; attempt += 1) {
    const plan = checkedPlan(path, flags, lstatSync(path, { bigint: true, throwIfNoEntry: false }));
    let fd: number;
    try {
      fd = openSync(path, plan.flags, mode);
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
      lastError = notTheFileAtName(path);
    } catch (error) {
      refusal = error;
    }
    try {
      closeSync(fd);
    } catch {
      // Refused or opened again either way: the close's error does not change that.
    }
    if (refusal !== null) throw refusal;
  }
  throw lastError;
}
