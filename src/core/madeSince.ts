import type { Dirent, Stats } from "node:fs";
import { lstat, opendir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Clearing } from "./commandWords.ts";
import { isWindowsNetworkPath } from "./riskRules/shared.ts";

/**
 * What was made or changed in the files and folders of a turn since a call in it made or cleared
 * them, for the ledger of the turn (`clusterTurnLedger.ts`). Only looks, and only on this computer.
 */

/** Where the commands of a turn start, and what "~" stands for. */
export interface TurnPlace {
  readonly workspace: string;
  readonly home: string;
}

/** From when to when a call ran, in milliseconds. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

/** What came after a call, up to where the turn was cut off. */
export interface Since {
  readonly call: Span;
  readonly until: number;
  /** When something ran that can as well make again what it made: tests, builds, the same call. */
  readonly remakers: readonly Span[];
  readonly written: Written;
  /** Something was among it that may have put files anywhere: what was not looked at may be new. */
  readonly isUnclear: boolean;
}

/** The files that calls are known to have written, by each folder they are in. */
export class Written {
  readonly paths: readonly string[];
  private readonly byFolder = new Map<string, Set<string>>();

  constructor(paths: readonly string[], place: TurnPlace | null) {
    this.paths = paths;
    for (const path of paths) {
      const file = located(path, place ?? ANYWHERE);
      if (file === null) continue;
      for (let at = file, end = ""; at !== end; end = at, at = dirname(at)) {
        const files = this.byFolder.get(at) ?? new Set();
        // Nobody is told of more.
        if (files.size <= MOST_SAMPLED) files.add(file);
        this.byFolder.set(at, files);
      }
    }
  }

  /** The files at a path or in it. */
  in(path: string): readonly string[] {
    return [...(this.byFolder.get(path) ?? [])];
  }

  /** The folders in `folder` that hold any of them, the outermost first. */
  foldersIn(folder: string): string[] {
    const isInside = (path: string): boolean =>
      path !== folder && pathIn(folder, path) !== null && !this.byFolder.get(path)?.has(path);
    return [...this.byFolder.keys()].filter(isInside).sort((a, b) => a.length - b.length);
  }
}

/**
 * Looks at the disk up to a limit, counted in names read from a folder. What costs as much as many
 * of them: opening a folder, asking about one file. What was looked at once is known from then on.
 */
class Look {
  private readonly infos = new Map<string, Promise<Stats | null>>();
  private readonly lists = new Map<string, Promise<Dirent[]>>();
  private left: number;

  constructor(left: number) {
    this.left = left;
  }

  /** Something was left out, so that what was not found may be there all the same. */
  get isSpent(): boolean {
    return this.left < 0;
  }

  private take(count: number): boolean {
    this.left -= count;
    return !this.isSpent;
  }

  /** What the disk tells of these, up to the first that is one too many. */
  async infosOf(paths: readonly string[]): Promise<(Stats | null)[]> {
    const asked: Promise<Stats | null>[] = [];
    for (const path of paths) {
      const info = this.infos.get(path) ?? (this.take(ASKING) ? statOf(path) : null);
      if (info === null) break;
      this.infos.set(path, info);
      asked.push(info);
    }
    return await Promise.all(asked);
  }

  entriesIn(folder: string, most = Infinity): Promise<Dirent[]> {
    const key = `${most} ${folder}`;
    const list = this.lists.get(key) ?? this.read(folder, most);
    this.lists.set(key, list);
    return list;
  }

  private async read(folder: string, most: number): Promise<Dirent[]> {
    const inside: Dirent[] = [];
    if (!this.take(OPENING)) return inside;
    try {
      for await (const entry of await opendir(folder, { bufferSize: 128 })) {
        if (inside.length >= most || !this.take(1)) break;
        inside.push(entry);
      }
    } catch {
      // One that may not be read is no place for a build to put something in, either.
    }
    return inside;
  }
}

/** How much is looked at for one call, so that one part of it leaves enough for the others. */
export class LookLeft {
  /** To find the folders called like those that builds make. */
  readonly search = new Look(6_000);
  /** To tell whether a build has filled another one. */
  readonly filled = new Look(2_000);
  /** To find what is new in them. */
  readonly files = new Look(3_000);
  /** What came of it, by step: a long line may hold the same one hundreds of times. */
  readonly told = new Map<string, readonly string[]>();
}
const OPENING = 30;
const ASKING = 6;
/** Folders gone through side by side: waiting for one after another costs several times as much. */
const FOLDERS_AT_ONCE = 32;
/** How much of a folder is looked at to tell whether a build has filled it: mostly a few do. */
const FEW_SAMPLED = 8;
const MOST_SAMPLED = 64;

export const MOST_NAMED = 3;
const MOST_CHARS_NAMED = 80;
/** Where builds put what they make, of which "clean" clears away some or all. */
const BUILD_OUTPUT: ReadonlySet<string> = new Set(["build", "dist", "out", "target"]);
/** Ends a path that stands for every folder in the one before it that a build makes. */
const EVERY = /(?:^|\/)\*$/;
/** No system opens a longer path. */
const MAX_PATH_CHARS = 4_096;
/** Where the turn runs is not known: then paths are told apart as they are written. */
const ANYWHERE: TurnPlace = { workspace: sep, home: join(sep, "~") };
/** The disk may put a file down as made a little before the clock says: it is that much behind. */
export const CLOCK_LAG_MS = 15;

/**
 * The file a path names, or null where that is not written in it ("$OUT/a", "*.log", "cd -") or
 * where it is on another computer: asking about one of those would sign in there.
 */
function located(path: string, place: TurnPlace): string | null {
  if (path.length > MAX_PATH_CHARS || /^(?:-|\/\/|~[^\\/])|[$`%*?[\]{}\0]/.test(path)) return null;
  const full = path.startsWith("~")
    ? join(place.home, path.slice(1))
    : resolve(place.workspace, path);
  return isWindowsNetworkPath(full) ? null : full;
}

function statOf(path: string): Promise<Stats | null> {
  return lstat(path).catch(() => null);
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

/**
 * True for a folder with nothing in it from before the build and something made by it: it was
 * cleared or made for that, whatever it is called, and will be again. True as well where too much
 * was looked at to tell.
 */
async function isFilledBy(folder: string, { from, to }: Span, look: Look): Promise<boolean> {
  const isBefore = (time: number): boolean => time < from - CLOCK_LAG_MS;
  const [info] = await look.infosOf([folder]);
  if (info === undefined) return true;
  if (!info?.isDirectory() || isBefore(info.ctimeMs)) return false;
  let isMade = false;
  for (const most of [FEW_SAMPLED, MOST_SAMPLED]) {
    const inside = await look.entriesIn(folder, most);
    const born = await look.infosOf(inside.map(({ name }) => join(folder, name)));
    const times = born.map((one) => one?.birthtimeMs ?? Infinity);
    if (times.some(isBefore)) return false;
    isMade = times.some((time) => Math.floor(time) <= to);
    if (inside.length < most) break;
  }
  return isMade || look.isSpent;
}

/**
 * The folders in `folder` that builds put things in: the ones called "dist" or the like, there and
 * up to two folders down, and of those that something is known to have been put in since the ones
 * that the build has filled.
 */
async function outputFolders(
  folder: string,
  written: Written,
  build: Span,
  { filled, search }: LookLeft,
): Promise<string[]> {
  const found = new Set<string>();
  for (const outer of written.foldersIn(folder)) {
    const isInside = [...found].some((one) => pathIn(one, outer) !== null);
    if (
      !isInside &&
      (BUILD_OUTPUT.has(basename(outer)) || (await isFilledBy(outer, build, filled)))
    )
      found.add(outer);
  }
  let parts = [folder];
  for (let depth = 0; depth < 3; depth += 1) {
    const inner: string[] = [];
    for (let at = 0; at < parts.length; at += FOLDERS_AT_ONCE) {
      const some = parts.slice(at, at + FOLDERS_AT_ONCE);
      const inside = await Promise.all(some.map((part) => search.entriesIn(part)));
      for (const [which, entries] of inside.entries()) {
        for (const entry of entries) {
          if (!entry.isDirectory() || /^(?:\.|node_modules$)/.test(entry.name)) continue;
          const path = join(some[which] ?? "", entry.name);
          if (BUILD_OUTPUT.has(entry.name)) found.add(path);
          else if (depth < 2) inner.push(path);
        }
      }
    }
    parts = inner;
  }
  return [...found];
}

/** What was changed, and where that was not looked for to the end. */
interface Changed {
  readonly found: readonly string[];
  readonly unseen: readonly string[];
}

/**
 * Goes through files and folders, nearest first, for what was changed when. Where that was too much
 * and nothing was found, a folder that something came or went in stands for it. One with an older
 * date is `unseen` all the same: a file in it may have been changed, and not every disk keeps the
 * date of a folder. What was read of it is no sample: some systems list by name.
 */
async function changedIn(
  start: readonly string[],
  isWhen: (time: number) => boolean,
  look: Look,
): Promise<Changed> {
  const found: string[] = [];
  let paths = start;
  let places = start;
  let isTold = true;
  let touched: string | null = null;
  while (paths.length > 0 && found.length <= MOST_NAMED) {
    const infos = await look.infosOf(paths);
    const folders: string[] = [];
    for (const [at, info] of infos.entries()) {
      const path = paths[at] ?? "";
      if (info?.isDirectory()) {
        folders.push(path);
        if (isWhen(info.ctimeMs)) touched ??= path;
        // When a file was last written can be set, and is when one is copied or unpacked. What is
        // named is judged by it all the same: made executable, it still says what was written.
      } else if (info && isWhen(isTold ? info.mtimeMs : info.ctimeMs)) found.push(path);
    }
    if (isTold) places = [...folders, ...paths.slice(infos.length)];
    isTold = false;
    const inside: string[] = [];
    for (let at = 0; at < folders.length; at += FOLDERS_AT_ONCE) {
      const some = folders.slice(at, at + FOLDERS_AT_ONCE);
      const entries = await Promise.all(some.map((folder) => look.entriesIn(folder)));
      inside.push(
        ...entries.flatMap((all, which) => all.map(({ name }) => join(some[which] ?? "", name))),
      );
    }
    paths = inside;
  }
  if (found.length > 0 || !look.isSpent) return { found, unseen: [] };
  return touched !== null ? { found: [touched], unseen: [] } : { found, unseen: places };
}

/**
 * The files in these places that were made or changed since a call, the first few by name: what
 * other calls are known to have written there, and what the disk tells. Where that was too much to
 * look through, the folder itself, unless no other call can have put anything there.
 */
export async function madeSince(
  { paths, isWide, called }: Clearing,
  { call, until, remakers, written, isUnclear }: Since,
  place: TurnPlace | null,
  look: LookLeft,
): Promise<string[]> {
  const start: string[] = [];
  const searched: string[] = [];
  for (const path of paths) {
    const folder = located(path.replace(EVERY, "") || ".", place ?? ANYWHERE);
    if (folder === null) continue;
    if (!EVERY.test(path)) start.push(folder);
    else if (place !== null) {
      start.push(...(await outputFolders(folder, written, call, look)));
      searched.push(folder);
    } else
      start.push(...written.foldersIn(folder).filter((one) => BUILD_OUTPUT.has(basename(one))));
  }
  const files = start
    .flatMap((path) => written.in(path))
    .filter((file) => called?.test(basename(file)) ?? true);
  const known = [...new Set(files)].slice(0, MOST_NAMED + 1);
  if (place === null) return known.map((file) => named(file, ANYWHERE));
  const isWhen = (time: number): boolean => {
    const at = Math.floor(time);
    return (
      at > call.to &&
      at < until &&
      !remakers.some(({ from, to }) => time >= from - CLOCK_LAG_MS && at <= to)
    );
  };
  const still = await Promise.all(known.map(statOf));
  const found = new Set(known.filter((_file, at) => still[at] !== null));
  const changed = isWide ? null : await changedIn(start, isWhen, look.files);
  for (const file of changed?.found ?? []) found.add(file);
  if (found.size > 0 || !isUnclear)
    return [...found].slice(0, MOST_NAMED + 1).map((file) => named(file, place));
  // There may be more folders that builds go to than were found.
  const unseen = changed?.unseen.length ? changed.unseen : look.search.isSpent ? searched : [];
  return unseen
    .slice(0, MOST_NAMED + 1)
    .map((folder) => `${named(folder, place)} (too much to look through)`);
}

/** A line of a program that writes, moves or removes what it names. */
const WRITES =
  /\b(?:cp|copy|del|dump|mv|open\([^)]*["'][wax]b?\+?["']|rename|replace|rimraf|rm|rmtree|save|tee|to_\w+|touch|unlink|write\w*)\b|open\([^)]*["'][wax]|>/i;
const MAX_CHARS_READ = 65_536;

/**
 * Of the files other calls have written, those that a program names in a line that writes: what
 * is neither a build nor called after it tells only so what it makes anew.
 */
export async function namedIn(
  program: string,
  script: string | null,
  written: readonly string[],
  place: TurnPlace | null,
): Promise<string[]> {
  const names = new Map(written.map((path) => [basename(path), path]));
  if (names.size === 0) return [];
  const file = script !== null && place ? located(script, place) : null;
  const info = file === null ? null : await statOf(file);
  const text =
    file !== null && info?.isFile() && info.size <= MAX_CHARS_READ
      ? await readFile(file, "utf8").catch(() => "")
      : "";
  const lines = `${program}\n${text}`
    .split("\n")
    .filter((line) => line.length < MAX_PATH_CHARS && WRITES.test(line));
  return [...names]
    .filter(([name]) => lines.some((line) => line.includes(name)))
    .map(([, path]) => path);
}
