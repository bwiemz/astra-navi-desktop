import { lstat, opendir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
 * How much may still be looked at for one call before the answer is "not known": to find where
 * builds put things, and in there. Counted in names read from a folder.
 */
export interface LookLeft {
  places: number;
  files: number;
}
/** Enough for a project of some dozens of parts and for what a build makes. */
export function fullLook(): LookLeft {
  return { places: 4_000, files: 3_000 };
}
/** What else takes as long as reading so many names: opening a folder, asking about one file. */
const OPENING = 40;
const ASKING = 6;
/** Folders gone through side by side: waiting for one after another costs several times as much. */
const FOLDERS_AT_ONCE = 32;
/** Names read from a folder at a time. */
const NAMES_AT_ONCE = 128;

const MOST_NAMED = 3;
const MOST_CHARS_NAMED = 80;
/** Where builds put what they make, of which "clean" clears away some or all. */
const BUILD_OUTPUT: readonly string[] = ["build", "dist", "out", "target"];
/** Ends a path that stands for every such folder in the one before it. */
const EVERY = /(?:^|\/)\*$/;
/** For how much of the paths told to it `whereabouts` keeps apart where they are: characters times folders. */
const MOST_PLACED = 1_000_000;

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
export async function areGone(
  paths: readonly string[],
  place: TurnPlace | null,
  look: LookLeft = fullLook(),
): Promise<boolean> {
  if (place === null || paths.length === 0) return false;
  for (const path of paths) {
    const file = located(path, place);
    look.files -= ASKING;
    if (file === null || look.files < 0) return false;
    const isGone = await lstat(file).then(() => false, isMissing);
    if (!isGone) return false;
  }
  return true;
}

/** Adds a path and every folder around it. */
function addWithOuter(all: Set<string>, path: string): void {
  for (let outer = path; !all.has(outer); outer = dirname(outer)) all.add(outer);
}

/** Says of a folder ("*": see `madeSince`) whether one of some files is, was or may be in it. */
export function whereabouts(
  files: readonly string[],
  place: TurnPlace | null,
): (folder: string) => boolean {
  if (files.length === 0) return () => false;
  if (place === null) return () => true;
  // Written another way it may still be the same one: not every disk tells "Dist" from "dist".
  const around = new Set<string>();
  const aroundOutput = new Set<string>();
  let left = MOST_PLACED;
  for (const path of files) {
    const file = located(path, place)?.toLowerCase();
    const parts = file?.split(sep) ?? [];
    left -= parts.length * (file?.length ?? 0);
    if (file === undefined || left < 0) return () => true;
    addWithOuter(around, file);
    const output = parts.findLastIndex((part) => BUILD_OUTPUT.includes(part));
    if (output > 0) addWithOuter(aroundOutput, dirname(parts.slice(0, output + 1).join(sep)));
  }
  return (path) => {
    const folder = located(path.replace(EVERY, "") || ".", place)?.toLowerCase();
    return folder === undefined || (EVERY.test(path) ? aroundOutput : around).has(folder);
  };
}

/** How a file is called seen from a folder it is in, or null when it is not in that one. */
function pathIn(folder: string, file: string): string | null {
  const inside = relative(folder, file);
  return /^\.\.(?:[\\/]|$)/.test(inside) || isAbsolute(inside) ? null : inside;
}

/** A name as it may stand in a question: on one line, and not the length of a page. */
function named(file: string, { workspace }: TurnPlace): string {
  const name = (pathIn(workspace, file) || file).replace(/\p{C}/gu, " ");
  return name.length > MOST_CHARS_NAMED ? `…${name.slice(-MOST_CHARS_NAMED)}` : name;
}

interface Found {
  readonly path: string;
  readonly name: string;
  readonly isFolder: boolean;
}

/** What is in these folders, one folder after the other, as far as it may still be looked at. */
async function entriesIn(
  folders: readonly string[],
  look: LookLeft,
  what: keyof LookLeft,
): Promise<Found[]> {
  const all: Found[] = [];
  const read = async (folder: string): Promise<Found[]> => {
    const inside: Found[] = [];
    look[what] -= OPENING;
    if (look[what] < 0) return inside;
    const entries = await opendir(folder, { bufferSize: NAMES_AT_ONCE }).catch((error: unknown) => {
      // One that may not be read is no place for a build to put something in, either.
      if (isMissing(error) || what === "places") return [];
      throw error;
    });
    for await (const entry of entries) {
      look[what] -= 1;
      if (look[what] < 0) break;
      inside.push({
        path: join(folder, entry.name),
        name: entry.name,
        isFolder: entry.isDirectory(),
      });
    }
    return inside;
  };
  for (let at = 0; at < folders.length && look[what] > 0; at += FOLDERS_AT_ONCE) {
    all.push(...(await Promise.all(folders.slice(at, at + FOLDERS_AT_ONCE).map(read))).flat());
  }
  return all;
}

/** How many more files may be asked about; asking about all `count` is paid for either way. */
function mayAsk(count: number, look: LookLeft, what: keyof LookLeft): number {
  const most = Math.max(0, Math.floor(look[what] / ASKING));
  look[what] -= ASKING * count;
  return most;
}

/** Goes through folders, nearest first, and says which files in them are newer than `since`. */
class Search {
  readonly found: string[] = [];
  /** A folder has been given or has lost something since. */
  isTouched = false;
  private readonly since: number;
  private readonly place: TurnPlace;
  private readonly left: LookLeft;

  constructor(since: number, place: TurnPlace, left: LookLeft) {
    this.since = since;
    this.place = place;
    this.left = left;
  }

  async through(start: readonly string[]): Promise<void> {
    let folders = await this.look(start);
    while (folders.length > 0 && this.found.length <= MOST_NAMED) {
      const inside = await entriesIn(folders, this.left, "files");
      folders = await this.look(inside.map((entry) => entry.path));
    }
  }

  /** Looks at these files, and returns the folders among them. */
  private async look(paths: readonly string[]): Promise<string[]> {
    const looked = await Promise.all(
      paths.slice(0, mayAsk(paths.length, this.left, "files")).map(async (path) => {
        const info = await lstat(path).catch((error: unknown) => {
          if (isMissing(error)) return null;
          throw error;
        });
        return { path, info };
      }),
    );
    const folders: string[] = [];
    for (const { path, info } of looked) {
      if (info === null) continue;
      // When a file was last written can be set, and is when one is copied or unpacked. `since` is
      // in whole milliseconds, and what was made in that one was made by what ended in it.
      const isNewer = Math.floor(info.ctimeMs) > this.since;
      if (info.isDirectory()) {
        folders.push(path);
        this.isTouched ||= isNewer;
      } else if (isNewer) this.found.push(named(path, this.place));
    }
    return folders;
  }
}

/**
 * The folders that builds put things in, as in "dist", "app/dist" and "packages/app/dist" seen
 * from `folder`, as far as may be looked for.
 */
async function outputFolders(folder: string, look: LookLeft): Promise<string[]> {
  const found: string[] = [];
  let parts = [folder];
  for (let depth = 0; depth < 2; depth += 1) {
    const inside = (await entriesIn(parts, look, "places")).filter((entry) => entry.isFolder);
    found.push(...inside.filter(({ name }) => BUILD_OUTPUT.includes(name)).map(({ path }) => path));
    parts = inside
      .filter(({ name }) => !BUILD_OUTPUT.includes(name) && !/^(?:\.|node_modules$)/.test(name))
      .map(({ path }) => path);
  }
  const deepest = parts.flatMap((part) => BUILD_OUTPUT.map((name) => join(part, name)));
  const asked = deepest.slice(0, mayAsk(deepest.length, look, "places"));
  const isThere = await Promise.all(
    asked.map((path) =>
      lstat(path).then(
        (info) => info.isDirectory(),
        () => false,
      ),
    ),
  );
  found.push(...asked.filter((_path, at) => isThere[at]));
  return found;
}

export interface MadeSince {
  readonly names: readonly string[];
  /** There are, or may be, others. */
  readonly hasMore: boolean;
}

/**
 * The files in these folders that were made or changed after `since`: the first few by name. A
 * path that ends in "*" is every folder in there that a build puts things in. Null where nothing
 * is known: too many of them to look at, not to be read, or not told where they are.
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
      if (folder === null) return null;
      start.push(...(EVERY.test(path) ? await outputFolders(folder, look) : [folder]));
    }
    const search = new Search(since, place, look);
    await search.through(start);
    const isAll = look.places >= 0 && look.files >= 0;
    const { found, isTouched } = search;
    if (!isAll && found.length === 0 && !isTouched) return null;
    return { names: found.slice(0, MOST_NAMED), hasMore: !isAll || found.length > MOST_NAMED };
  } catch {
    return null;
  }
}
