import { lstat, opendir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isWindowsNetworkPath } from "./riskRules/shared.ts";

/**
 * What became of the files and folders of a turn since a call in it made or cleared them, for
 * the ledger of the turn (`clusterTurnLedger.ts`). Only looks, and only on this computer.
 */

/** Where the commands of a turn start, and what "~" stands for. */
export interface TurnPlace {
  readonly workspace: string;
  readonly home: string;
}

/**
 * How much may still be looked at for one call before the answer is "not known": the names in the
 * folders gone through to find where builds put things, and the files in there.
 */
export interface LookLeft {
  names: number;
  files: number;
}
/** Enough for what a build makes. */
const MOST_LOOKED_AT = 500;
export function fullLook(): LookLeft {
  return { names: MOST_LOOKED_AT, files: MOST_LOOKED_AT };
}

const MOST_NAMED = 3;
const MOST_CHARS_NAMED = 80;
/** Where builds put what they make, of which "clean" clears away some or all. */
const BUILD_OUTPUT: ReadonlySet<string> = new Set(["build", "dist", "out", "target"]);
/** Ends a path that stands for every such folder in the one before it. */
const EVERY = /(?:^|\/)\*$/;

/**
 * The file a path names, or null where that is not written in it ("$OUT/a", "*.log", "cd -") or
 * where it is on another computer: asking about one of those would sign in there.
 */
function located(path: string, { workspace, home }: TurnPlace): string | null {
  if (/[$`%*?[\]{}\0]/.test(path) || path.startsWith("-") || /^~[^\\/]/.test(path)) return null;
  const full = path.startsWith("~") ? join(home, path.slice(1)) : resolve(workspace, path);
  return isWindowsNetworkPath(full) ? null : full;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** True when none of these files is there any more. False as well when that is not known. */
export async function areGone(paths: readonly string[], place: TurnPlace | null): Promise<boolean> {
  if (place === null || paths.length === 0) return false;
  for (const path of paths) {
    const file = located(path, place);
    if (file === null) return false;
    const isGone = await lstat(file).then(() => false, isMissing);
    if (!isGone) return false;
  }
  return true;
}

/** How a file is called seen from a folder it is in, or null when it is not in that one. */
function pathIn(folder: string, file: string): string | null {
  const inside = relative(folder, file);
  return /^\.\.(?:[\\/]|$)/.test(inside) || isAbsolute(inside) ? null : inside;
}

/** False when none of these files is, or was, in one of the folders ("*": see `madeSince`). */
export function mayBeIn(
  folders: readonly string[],
  files: readonly string[],
  place: TurnPlace | null,
): boolean {
  if (files.length === 0) return false;
  if (place === null) return true;
  // Written another way it may still be the same one: not every disk tells "Dist" from "dist".
  const placed = files.map((file) => located(file, place)?.toLowerCase());
  return folders.some((path) => {
    const folder = located(path.replace(EVERY, "") || ".", place)?.toLowerCase();
    return placed.some((file) => {
      if (folder === undefined || file === undefined) return true;
      const inside = pathIn(folder, file);
      if (inside === null) return false;
      return !EVERY.test(path) || inside.split(/[\\/]/).some((name) => BUILD_OUTPUT.has(name));
    });
  });
}

/** A name as it may stand in a question: on one line, and not the length of a page. */
function named(file: string, { workspace }: TurnPlace): string {
  const name = (pathIn(workspace, file) || file).replace(/\p{C}/gu, " ");
  return name.length > MOST_CHARS_NAMED ? `…${name.slice(-MOST_CHARS_NAMED)}` : name;
}

/** Goes through folders, nearest first, and says which files in them are newer than `since`. */
class Search {
  readonly found: string[] = [];
  private readonly since: number;
  private readonly place: TurnPlace;
  private readonly left: LookLeft;

  constructor(since: number, place: TurnPlace, left: LookLeft) {
    this.since = since;
    this.place = place;
    this.left = left;
  }

  /** False when there is more than is looked at. */
  async through(start: readonly string[]): Promise<boolean> {
    if (start.length > this.left.files) return false;
    const folders = await this.look(start);
    for (let at = 0; at < folders.length && this.found.length <= MOST_NAMED; at += 1) {
      const folder = folders[at] ?? "";
      const inside: string[] = [];
      let isAll = true;
      for await (const { name } of await opendir(folder)) {
        isAll = inside.length < this.left.files;
        if (!isAll) break;
        inside.push(join(folder, name));
      }
      for (const below of await this.look(inside)) folders.push(below);
      if (!isAll) return false;
    }
    return true;
  }

  /** Looks at these files, and returns the folders among them. */
  private async look(paths: readonly string[]): Promise<string[]> {
    this.left.files -= paths.length;
    const looked = await Promise.all(
      paths.map(async (path) => {
        const info = await lstat(path).catch((error: unknown) => {
          if (isMissing(error)) return null;
          throw error;
        });
        return { path, info };
      }),
    );
    const folders: string[] = [];
    for (const { path, info } of looked) {
      if (info?.isDirectory()) folders.push(path);
      // When a file was last written can be set, and is when one is copied or unpacked. `since` is
      // in whole milliseconds, and what was made in that one was made by what ended in it.
      else if (info && Math.floor(info.ctimeMs) > this.since) {
        this.found.push(named(path, this.place));
      }
    }
    return folders;
  }
}

/** The folders in `folder`, and in the ones right below it, that a build puts things in. */
async function outputFolders(folder: string, look: LookLeft): Promise<string[] | null> {
  const found: string[] = [];
  const below = [folder];
  for (let at = 0; at < below.length; at += 1) {
    const parent = below[at] ?? folder;
    for await (const entry of await opendir(parent)) {
      if (look.names === 0) return null;
      look.names -= 1;
      if (!entry.isDirectory()) continue;
      const path = join(parent, entry.name);
      if (BUILD_OUTPUT.has(entry.name)) found.push(path);
      else if (at === 0 && !/^(?:\.|node_modules$)/.test(entry.name)) below.push(path);
    }
  }
  return found;
}

export interface MadeSince {
  readonly names: readonly string[];
  readonly hasMore: boolean;
}

/**
 * The files in these folders that were made or changed after `since`: the first few by name, and
 * whether there are, or may be, more. A path that ends in "*" is every folder in there that a
 * build puts things in. Null where nothing is known: too many of them to look at,
 * not to be read, or not told where they are.
 */
export async function madeSince(
  folders: readonly string[],
  since: number,
  place: TurnPlace | null,
  look: LookLeft = fullLook(),
): Promise<MadeSince | null> {
  if (place === null) return null;
  try {
    const start: string[] = [];
    for (const path of folders) {
      const folder = located(path.replace(EVERY, "") || ".", place);
      const within = folder !== null && EVERY.test(path) ? await outputFolders(folder, look) : null;
      if (folder === null || (EVERY.test(path) && within === null)) return null;
      start.push(...(within ?? [folder]));
    }
    const search = new Search(since, place, look);
    const isAll = await search.through(start);
    if (!isAll && search.found.length === 0) return null;
    return {
      names: search.found.slice(0, MOST_NAMED),
      hasMore: !isAll || search.found.length > MOST_NAMED,
    };
  } catch {
    return null;
  }
}
