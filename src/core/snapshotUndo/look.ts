import { createHash } from "node:crypto";
import {
  chmodSync,
  lstat as lstatCallback,
  lstatSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  type BigIntStats,
  type PathLike,
} from "node:fs";
import { basename, dirname } from "node:path";
import { WINDOWS_RENAME_RETRY_DELAYS_MS } from "../durableFile.ts";

/**
 * What the disk says of a thing without opening it, to the last digit: ids of 64 bits and dates
 * in billionths of a second, which a number would round until two files look the same.
 */
export interface Look {
  kind: Kind;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  mode: number;
  uid: number;
  gid: number;
  nlink: number;
}

export type Kind = "file" | "folder" | "link" | "other";

export function lookOf(info: BigIntStats): Look {
  return {
    kind: info.isSymbolicLink()
      ? "link"
      : info.isFile()
        ? "file"
        : info.isDirectory()
          ? "folder"
          : "other",
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
    birthtimeNs: info.birthtimeNs,
    mode: Number(info.mode) & 0o7777,
    uid: Number(info.uid),
    gid: Number(info.gid),
    nlink: Number(info.nlink),
  };
}

const GONE = new Set(["ENOENT", "ENOTDIR"]);

export const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

/** What stands at `path` this moment, a link itself and not what it leads to; null for nothing. */
export function lookAt(path: PathLike): Look | null {
  try {
    return lookOf(lstatSync(path, { bigint: true }));
  } catch (error) {
    if (GONE.has(errorCode(error) ?? "")) return null;
    throw error;
  }
}

const AT_ONCE = 256;

/** `lookAt` for many, without holding the thread; an error where one could not be looked at. */
export async function looksAt(paths: readonly PathLike[]): Promise<(Look | null | Error)[]> {
  const found = new Array<Look | null | Error>(paths.length).fill(null);
  for (let from = 0; from < paths.length; from += AT_ONCE) {
    const some = paths.slice(from, from + AT_ONCE);
    await new Promise<void>((done) => {
      let waiting = some.length;
      some.forEach((path, index) => {
        lstatCallback(path, { bigint: true }, (error, info) => {
          if (!error) found[from + index] = lookOf(info);
          else if (!GONE.has(errorCode(error) ?? "")) found[from + index] = error;
          waiting -= 1;
          if (waiting === 0) done();
        });
      });
    });
  }
  return found;
}

/**
 * What a record keeps to know a thing again: which file on its disk it is, its size, the date of
 * its text and the date of any change to it at all. A file keeps the first three when it is
 * moved on one disk. Only ever a hint of where a thing went; what is lost or kept is judged by
 * what is in it, or by nothing having touched it since.
 */
export const idOf = ({ ino, size, mtimeNs, ctimeNs }: Look): string =>
  `${ino}:${size}:${mtimeNs}:${ctimeNs}`;

/** Which file on its disk an id names. A disk that numbers none says 0, and is not believed. */
export function inoOf(id: string | undefined): string | null {
  const ino = id?.slice(0, id.indexOf(":"));
  return ino === undefined || ino === "" || ino === "0" ? null : ino;
}

/** A date as a record keeps it, in milliseconds and what is left of them. */
export const msOf = (ns: bigint): number =>
  Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1e6;

/** What stands for the text of a file that is too large to read. */
export const printOnDisk = ({ size, mtimeNs, ctimeNs }: Look): string =>
  `disk ${size} ${msOf(mtimeNs)} ${msOf(ctimeNs)}`;

/** The part of an id that a file keeps when it is moved. */
export const fileOf = (id: string): string => id.slice(0, id.lastIndexOf(":"));

/** The same file, with the text it had, under whatever name. */
export const sameFile = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && inoOf(a) !== null && fileOf(a) === fileOf(b);

/** Nothing at all was done to it between the two. */
export const untouched = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && a === b && inoOf(a) !== null;

/** How long one date may stand for several changes: some disks keep only whole seconds. */
const tickMs = (ns: bigint): number => (ns % 1_000_000_000n === 0n ? 2100 : 50);

/**
 * Whether a change after `at` (in milliseconds) would show in the dates of what was looked at
 * then: not when it had been changed just before, in the same tick of the disk's clock.
 */
export function settledAt(id: string | undefined, at: number | undefined): boolean {
  if (id === undefined || at === undefined) return false;
  const changed = BigInt(id.slice(id.lastIndexOf(":") + 1));
  return Number(changed / 1_000_000n) + tickMs(changed) < at;
}

/** What the undo's plan saw at a place, to compare with right before it is touched. */
export interface Seen {
  look: Look | null;
  /** When it was looked at, in milliseconds. */
  at: number;
  /** What was in it then, where that was read. */
  sha256?: string;
}

/** Up to this size a file changed a moment before the look is read again, in a blink. */
const READ_AGAIN = 1024n * 1024n;

/** Whether what stands at `path` this moment is still what the plan saw. */
function stillAs(path: string, { look, at, sha256 }: Seen): boolean {
  const now = lookAt(path);
  if (look === null || now === null) return look === now;
  if (now.kind !== look.kind || now.dev !== look.dev || now.ino !== look.ino) return false;
  // What goes in and out of a folder is asked about for each thing in it.
  if (look.kind === "folder") return true;
  if (now.size !== look.size || now.mtimeNs !== look.mtimeNs) return false;
  // Another name of it that came or went changes the last date too.
  if (now.ctimeNs !== look.ctimeNs && look.nlink === 1) return false;
  const shows = look.nlink === 1 && settledAt(idOf(look), at);
  if (shows || look.kind !== "file" || sha256 === undefined || now.size > READ_AGAIN) return true;
  return createHash("sha256").update(readFileSync(path)).digest("hex") === sha256;
}

/** Something was done at a place after the plan was made: it is left as it is, and named. */
export class ChangedMeanwhileError extends Error {
  constructor() {
    super("It was changed while the undo was going on.");
    this.name = "ChangedMeanwhileError";
  }
}

const HELD = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

/** Tries again for a moment where Windows refuses because another program has it open. */
async function whileHeld(platform: NodeJS.Platform, step: () => void): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      step();
      return;
    } catch (error) {
      const wait = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
      if (platform !== "win32" || wait === undefined || !HELD.has(errorCode(error) ?? "")) {
        throw error;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, wait));
    }
  }
}

/** One and the same entry of a folder, on a disk that takes `A` and `a` for one name. */
export function sameEntry(from: string, to: string, at: Look, there: Look): boolean {
  const alike = (path: string): string => basename(path).normalize("NFC").toLowerCase();
  return (
    at.ino === there.ino &&
    at.dev === there.dev &&
    at.nlink === there.nlink &&
    (at.kind === "folder" || at.nlink === 1) &&
    dirname(from) === dirname(to) &&
    alike(from) === alike(to)
  );
}

/**
 * Renames `from` to `to` when both are still as the plan saw them: compared and renamed in one
 * breath, with nothing of this program in between. `over` is what may stand at `to`.
 */
export function moveAsSeen(
  from: string,
  to: string,
  seen: Seen,
  over: Seen,
  platform: NodeJS.Platform,
): Promise<void> {
  let openedAt: Look | null = null;
  return whileHeld(platform, () => {
    if (!stillAs(from, seen)) throw new ChangedMeanwhileError();
    const there = lookAt(to);
    const itself =
      there !== null && seen.look !== null && sameEntry(from, to, seen.look, there) && from !== to;
    if (!itself && !stillAs(to, openedAt === null ? over : { ...over, look: openedAt })) {
      throw new ChangedMeanwhileError();
    }
    // Windows renames nothing over a file that may not be written.
    if (platform === "win32" && there?.kind === "file" && !itself && (there.mode & 0o200) === 0) {
      chmodSync(to, there.mode | 0o200);
      openedAt = lookAt(to);
    }
    renameSync(from, to);
  });
}

/** Takes the name `path` away when it is still what the plan saw. */
export function removeAsSeen(path: string, seen: Seen, platform: NodeJS.Platform): Promise<void> {
  return whileHeld(platform, () => {
    if (!stillAs(path, seen)) throw new ChangedMeanwhileError();
    if (seen.look === null) return;
    unlinkSync(path);
  });
}

/** Takes an empty folder away. One with something in it stays (ENOTEMPTY). */
export const removeFolder = (path: string, platform: NodeJS.Platform): Promise<void> =>
  whileHeld(platform, () => rmdirSync(path));
