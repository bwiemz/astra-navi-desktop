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
 * How much may still be looked at for one call, counted in names read from a folder. Past that
 * the answer is "not known" where it is about what builds put somewhere (`places` to find that,
 * `files` in there), and a folder is not told as filled by a build past `samples`.
 */
export interface LookLeft {
  places: number;
  files: number;
  samples: number;
}
/** Enough for a project of some dozens of parts and for what a build makes. */
export function fullLook(): LookLeft {
  return { places: 4_000, files: 3_000, samples: 1_000 };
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
/** How much of a folder is looked at to tell whether a build has filled it. */
const MOST_SAMPLED = 64;
/** Ends a path that stands for every folder in the one before it that a build makes. */
const EVERY = /(?:^|\/)\*$/;
/** No system opens a longer path. */
const MAX_PATH_CHARS = 4_096;
/** How many characters of paths `whereabouts` reads before it no longer keeps them apart. */
const MOST_PLACED = 1_000_000;
/** The disk may put a file down as made a little before the clock says: it is that much behind. */
const CLOCK_LAG_MS = 15;

/** From when to when a call ran, in milliseconds. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

/** What is known of the calls of a turn that helps to tell whose a file is. */
export interface Known {
  /** When the build ran last that is about to run again. */
  readonly build: Span | null;
  /** Files that were written since. */
  readonly written: readonly string[];
  /** When something ran since that can as well make again what it made. */
  readonly remakers: readonly Span[];
}
const NOTHING_KNOWN: Known = { build: null, written: [], remakers: [] };

/** The clock tells whole milliseconds, and the disk parts of them too. */
function isIn(time: number, { from, to }: Span): boolean {
  return time >= from - CLOCK_LAG_MS && Math.floor(time) <= to;
}

/**
 * The file a path names, or null where that is not written in it ("$OUT/a", "*.log", "cd -") or
 * where it is on another computer: asking about one of those would sign in there.
 */
function located(path: string, { workspace, home }: TurnPlace): string | null {
  if (path.length > MAX_PATH_CHARS) return null;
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

/** The folders around a path that are in `folder`, the outermost first. */
function foldersAround(path: string, folder: string, look: LookLeft): string[] {
  const inside = pathIn(folder, path) ?? "";
  const around: string[] = [];
  let outer = folder;
  for (const part of inside.split(sep).slice(0, -1)) {
    outer = join(outer, part);
    around.push(outer);
  }
  look.samples -= 1 + around.length;
  return look.samples < 0 ? [] : around;
}

/** Tells of a folder whether it is one of some paths or holds one. */
function holdsOneOf(paths: readonly string[]): (folder: string) => boolean {
  const all = new Set(paths);
  const sorted = [...all].sort();
  return (folder) => {
    if (all.has(folder)) return true;
    const start = folder.endsWith(sep) ? folder : folder + sep;
    let low = 0;
    for (let high = sorted.length; low < high;) {
      const middle = (low + high) >> 1;
      if ((sorted[middle] ?? "") < start) low = middle + 1;
      else high = middle;
    }
    return sorted[low]?.startsWith(start) === true;
  };
}

/** Says of a folder ("*": see `madeSince`) whether one of some files is, was or may be in it. */
export function whereabouts(
  files: readonly string[],
  place: TurnPlace | null,
): (folder: string) => boolean {
  if (files.length === 0) return () => false;
  if (place === null) return () => true;
  // Written another way it may still be the same one: not every disk tells "Dist" from "dist".
  const all: string[] = [];
  const outputs: string[] = [];
  let left = MOST_PLACED;
  for (const path of files) {
    left -= path.length;
    const file = left < 0 ? undefined : located(path, place)?.toLowerCase();
    if (file === undefined) return () => true;
    all.push(file);
    const parts = file.split(sep);
    const output = parts.findLastIndex((part) => BUILD_OUTPUT.includes(part));
    if (output > 0) outputs.push(dirname(parts.slice(0, output + 1).join(sep)));
  }
  const holdsFile = holdsOneOf(all);
  const holdsOutput = holdsOneOf(outputs);
  return (path) => {
    const folder = located(path.replace(EVERY, "") || ".", place)?.toLowerCase();
    return folder === undefined || (EVERY.test(path) ? holdsOutput : holdsFile)(folder);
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

/** What is in these folders, `most` of each, as far as it may still be looked at. */
async function entriesIn(
  folders: readonly string[],
  look: LookLeft,
  what: keyof LookLeft,
  most = Infinity,
): Promise<Found[]> {
  const all: Found[] = [];
  const read = async (folder: string): Promise<Found[]> => {
    const inside: Found[] = [];
    look[what] -= OPENING;
    if (look[what] < 0) return inside;
    const entries = await opendir(folder, { bufferSize: NAMES_AT_ONCE }).catch((error: unknown) => {
      // One that may not be read is no place for a build to put something in, either.
      if (isMissing(error) || what !== "files") return [];
      throw error;
    });
    for await (const entry of entries) {
      look[what] -= 1;
      if (look[what] < 0 || inside.length >= most) break;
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
  private readonly remakers: readonly Span[];
  private readonly place: TurnPlace;
  private readonly left: LookLeft;

  constructor(since: number, remakers: readonly Span[], place: TurnPlace, left: LookLeft) {
    this.since = since;
    this.remakers = remakers;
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
      const changed = Math.floor(info.ctimeMs);
      const isNewer = changed > this.since && !this.remakers.some((span) => isIn(changed, span));
      if (info.isDirectory()) {
        folders.push(path);
        this.isTouched ||= isNewer;
      } else if (isNewer) this.found.push(named(path, this.place));
    }
    return folders;
  }
}

/**
 * True for a folder with nothing in it from before the build and something made by it: it was
 * cleared or made for that, whatever it is called, and will be again. A look at some of what is
 * in there has to do.
 */
async function isFilledBy(folder: string, build: Span, look: LookLeft): Promise<boolean> {
  look.samples -= ASKING;
  if (look.samples < 0) return false;
  const info = await lstat(folder).catch(() => null);
  if (!info?.isDirectory() || info.ctimeMs < build.from - CLOCK_LAG_MS) return false;
  const inside = await entriesIn([folder], look, "samples", MOST_SAMPLED);
  const asked = inside.slice(0, mayAsk(inside.length, look, "samples"));
  const born = await Promise.all(
    asked.map(({ path }) =>
      lstat(path).then(
        ({ birthtimeMs }) => birthtimeMs,
        () => Infinity,
      ),
    ),
  );
  const isAllNew = born.every((time) => time >= build.from - CLOCK_LAG_MS);
  return isAllNew && born.some((time) => isIn(time, build));
}

/**
 * The folders in `folder` that builds put things in: the ones called "dist" or the like, there and
 * up to two folders down, and the ones that the build has filled. As far as may be looked for.
 */
async function outputFolders(
  folder: string,
  { build, written }: Known,
  place: TurnPlace,
  look: LookLeft,
): Promise<string[]> {
  const found = new Set<string>();
  // Those that something is known to have been put in come first.
  const others = new Set<string>();
  for (const path of build === null ? [] : written) {
    if (look.samples < 0) break;
    const file = located(path, place);
    if (file !== null) for (const outer of foldersAround(file, folder, look)) others.add(outer);
  }
  let parts = [folder];
  for (let depth = 0; depth < 2; depth += 1) {
    const inside = (await entriesIn(parts, look, "places")).filter((entry) => entry.isFolder);
    parts = [];
    for (const { path, name } of inside) {
      if (BUILD_OUTPUT.includes(name)) found.add(path);
      else if (!/^(?:\.|node_modules$)/.test(name)) parts.push(path);
    }
    for (const part of parts) others.add(part);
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
  asked.filter((_path, at) => isThere[at]).forEach((path) => found.add(path));
  if (build === null) return [...found];
  const isFilled = await Promise.all(
    [...others].map((path) => !found.has(path) && isFilledBy(path, build, look)),
  );
  [...others].filter((_path, at) => isFilled[at]).forEach((path) => found.add(path));
  // One that is in another of them is gone through with that one.
  return [...found].filter((path) => {
    let outer = dirname(path);
    while (outer.length > folder.length && !found.has(outer)) outer = dirname(outer);
    return outer.length <= folder.length;
  });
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
  known: Known = NOTHING_KNOWN,
): Promise<MadeSince | null> {
  if (place === null) return null;
  try {
    const start: string[] = [];
    for (const path of folders) {
      const folder = located(path.replace(EVERY, "") || ".", place);
      if (folder === null) return null;
      start.push(
        ...(EVERY.test(path) ? await outputFolders(folder, known, place, look) : [folder]),
      );
    }
    const search = new Search(since, known.remakers, place, look);
    await search.through(start);
    const isAll = look.places >= 0 && look.files >= 0;
    const { found, isTouched } = search;
    if (!isAll && found.length === 0 && !isTouched) return null;
    return { names: found.slice(0, MOST_NAMED), hasMore: !isAll || found.length > MOST_NAMED };
  } catch {
    return null;
  }
}

/**
 * Of the files written since a build ran, the first few that are in a folder which that build has
 * filled, whatever it is called. No more than these files and the folders around them is looked at.
 */
export async function writtenIntoFilled(
  folders: readonly string[],
  place: TurnPlace | null,
  look: LookLeft,
  { build, written }: Known,
): Promise<MadeSince> {
  const names: string[] = [];
  if (place === null || build === null) return { names, hasMore: false };
  const bases = folders.map((path) => located(path.replace(EVERY, "") || ".", place));
  const filled = new Map<string, boolean>();
  for (const path of written) {
    if (look.samples < 0 || names.length > MOST_NAMED) break;
    const file = located(path, place);
    if (file === null) continue;
    const around = bases.flatMap((base) => (base === null ? [] : foldersAround(file, base, look)));
    for (const outer of around) {
      const isFilled = filled.get(outer) ?? (await isFilledBy(outer, build, look));
      filled.set(outer, isFilled);
      if (!isFilled) continue;
      if (!(await areGone([path], place, look))) names.push(named(file, place));
      break;
    }
  }
  return { names: names.slice(0, MOST_NAMED), hasMore: names.length > MOST_NAMED };
}
