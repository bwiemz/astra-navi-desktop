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

/** A call that may have made files which it does not name. */
export interface Maker extends Span {
  /** Which call of the turn it is, counted from 1. While it runs, `to` is Infinity. */
  readonly no: number;
  readonly part: number;
  /** It tested or built: what it made can be made again and is nobody's loss. */
  readonly isAgain: boolean;
}

/** What came after a call, up to where the turn was cut off. */
export interface Since {
  readonly call: Span;
  /** The number of that call, and of the last one before the cut. */
  readonly after: number;
  readonly until: number;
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
/**
 * How far the date of a file may be from what the clock said then. Windows moves its clock in steps
 * of up to 16 ms, and the clock of this program runs beside it.
 */
const CLOCK_STEP_MS = 25;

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

/** From when to when it may have been when a disk says it was then. */
function around(time: number, step = CLOCK_STEP_MS): Span {
  return { from: time - step, to: time + step };
}

/** A disk that keeps whole seconds, or every other one, gives no other dates. */
function coarse(time: number): Span {
  return around(time, time % 2_000 === 0 ? 2_000 : time % 1_000 === 0 ? 1_000 : undefined);
}

/**
 * When a file was made, and when something was last done to it. When it was written can be set, and
 * is when it is copied or unpacked; when it was changed cannot. FAT and exFAT do not keep that: they
 * have when it was written to two seconds, and when it was made to ten milliseconds.
 */
function bornAt({ birthtimeMs, ctimeMs }: Stats): Span {
  return ctimeMs > 0 ? coarse(birthtimeMs) : around(birthtimeMs);
}
function changedAt(info: Stats): Span {
  const { birthtimeMs, ctimeMs, mtimeMs } = info;
  if (ctimeMs > 0) return coarse(ctimeMs);
  return mtimeMs > birthtimeMs ? coarse(mtimeMs) : bornAt(info);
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
  const isBefore = (time: Span): boolean => time.to < from;
  const [info] = await look.infosOf([folder]);
  if (info === undefined) return true;
  if (!info?.isDirectory() || isBefore(changedAt(info))) return false;
  let isMade = false;
  for (const most of [FEW_SAMPLED, MOST_SAMPLED]) {
    const inside = await look.entriesIn(folder, most);
    const born = await look.infosOf(inside.map(({ name }) => join(folder, name)));
    // Windows gives a file the date of birth of the one by its name that was removed just before.
    const madeAt = process.platform === "win32" ? changedAt : bornAt;
    const times = born.filter((one) => one !== null).map(madeAt);
    if (times.some(isBefore)) return false;
    isMade = times.some((time) => time.from <= to);
    if (inside.length < most) break;
  }
  return isMade || look.isSpent;
}

/**
 * The folders in `folder` that builds put things in: the ones called "dist" or the like, there and
 * up to two folders down, and of those that something is known to have been put in since a build
 * the ones that it has filled.
 */
async function outputFolders(
  folder: string,
  since: Pick<Since, "call" | "written"> | null,
  { filled, search }: LookLeft,
): Promise<string[]> {
  const found = new Set<string>();
  for (const outer of since?.written.foldersIn(folder) ?? []) {
    const isInside = [...found].some((one) => pathIn(one, outer) !== null);
    if (
      !isInside &&
      (BUILD_OUTPUT.has(basename(outer)) ||
        (await isFilledBy(outer, (since as Since).call, filled)))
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

/** A place as the turn starts from it: one that ends in "*" stands for the folders builds fill. */
async function placesIn(
  paths: readonly string[],
  place: TurnPlace | null,
  since: Pick<Since, "call" | "written"> | null,
  look: LookLeft,
): Promise<{ places: readonly string[]; searched: readonly string[] }> {
  const places = new Set<string>();
  const searched: string[] = [];
  for (const path of new Set(paths)) {
    const folder = located(path.replace(EVERY, "") || ".", place ?? ANYWHERE);
    if (folder === null) continue;
    if (!EVERY.test(path)) {
      places.add(folder);
      continue;
    }
    const inside = since?.written.foldersIn(folder) ?? [];
    const outputs = place
      ? await outputFolders(folder, since, look)
      : inside.filter((one) => BUILD_OUTPUT.has(basename(one)));
    for (const one of outputs) places.add(one);
    searched.push(folder);
  }
  return { places: [...places], searched };
}

/** The files at a path or in it by name, and whether those are all of them. */
async function filesIn(
  start: string,
  look: Look,
): Promise<{ files: readonly string[]; isWhole: boolean }> {
  const [info] = await look.infosOf([start]);
  if (!info?.isDirectory()) return { files: info ? [start] : [], isWhole: info !== undefined };
  const files: string[] = [];
  let folders = [start];
  while (folders.length > 0) {
    const inner: string[] = [];
    for (let at = 0; at < folders.length; at += FOLDERS_AT_ONCE) {
      const some = folders.slice(at, at + FOLDERS_AT_ONCE);
      const inside = await Promise.all(some.map((folder) => look.entriesIn(folder)));
      for (const [which, entries] of inside.entries()) {
        for (const entry of entries)
          (entry.isDirectory() ? inner : files).push(join(some[which] ?? "", entry.name));
      }
    }
    folders = inner;
  }
  return { files, isWhole: !look.isSpent };
}

/** The call that a date speaks for, and past its end half a number more; null for one before all. */
function dated(time: Span, calls: readonly Maker[]): number | null {
  const near = calls.filter(({ from, to }) => from <= time.to && time.from <= to);
  // Where it may have been either, it is somebody's.
  const who = near.findLast(({ isAgain }) => !isAgain) ?? near.at(-1);
  if (who) return who.isAgain ? 0 : who.no;
  const before = calls.findLast(({ from }) => from <= time.to);
  return before ? before.no + 0.5 : null;
}

/** The turn so far, for who can have made a file. */
export interface Turn {
  readonly place: TurnPlace;
  readonly picture: Picture;
  /** How many calls there were, and those of them that may have made files. */
  readonly count: number;
  readonly calls: readonly Maker[];
}

/** A file as it was the last time, and the call that made it so; 0 where it is nobody's loss. */
interface Seen {
  readonly info: Stats | null;
  readonly by: number;
}

/** What was seen of a place. */
interface Sight {
  /** The last call that was over by then, with all before it. */
  readonly at: number;
  readonly isWhole: boolean;
  readonly files: ReadonlyMap<string, Seen>;
}

/**
 * Who made what is in the places that calls clear away or fill. Each is looked at right after such
 * a call, and what is there later is compared with that: names, sizes and dates, all as the disk
 * itself gives them. The clock of this program is asked only about what nobody saw in time.
 */
export class Picture {
  /** The places that were cleared away or filled so far. */
  readonly kept = new Set<string>();
  private readonly sights = new Map<string, Sight>();

  /**
   * Looks at these places as they are now. With `isJustOver`, the last call has just ended:
   * nothing can be newer than what it made.
   */
  async look(
    some: Iterable<string>,
    { calls, count }: Turn,
    look: Look,
    isJustOver = false,
  ): Promise<void> {
    const places = [...new Set(some)];
    await look.infosOf(places);
    const listed: { place: string; files: readonly string[]; isWhole: boolean }[] = [];
    // The names of all come first: a new one tells for itself, whatever is still known of its date.
    for (const place of places) listed.push({ place, ...(await filesIn(place, look)) });
    const running = calls.find(({ to }) => to === Infinity);
    const at = running ? running.no - 1 : count;
    for (const { place, files, isWhole } of listed) {
      const infos = await look.infosOf(files);
      const before = this.sights.get(place);
      const since = before ? calls.filter(({ no }) => no > before.at) : calls;
      const sides = new Set(since.map(({ isAgain, part }) => (isAgain ? -1 : part)));
      const last = since.at(-1);
      // All that was done since comes to the same, so that no date has to tell who it was.
      const sure = sides.size > 1 ? null : last ? (last.isAgain ? 0 : last.no) : count + 0.5;
      const by = (path: string, info: Stats | null): number => {
        const old = before?.files.get(path);
        const isNamed = path === place;
        if (old && (info === null || (old.info && !isChanged(old.info, info, isNamed))))
          return old.by;
        const isNew = old ? old.info !== null : before?.isWhole === true;
        if (isNew && sure !== null) return sure;
        const time = info && (isNamed ? coarse(info.mtimeMs) : changedAt(info));
        const who = time === null ? null : dated(time, isNew ? since : calls);
        return who ?? (isNew ? (since.findLast(({ isAgain }) => !isAgain)?.no ?? 0) : 0);
      };
      const seen = files.map((path, which): [string, Seen] => {
        const info = infos[which] ?? null;
        return [path, { info, by: Math.min(by(path, info), isJustOver ? count : Infinity) }];
      });
      this.sights.set(place, { at, isWhole, files: new Map(seen) });
    }
  }

  /** The files in a place that calls after one and up to another made, and whether that is all. */
  madeIn(place: string, { after, until }: Since): { made: readonly string[]; isSure: boolean } {
    const { files = new Map<string, Seen>(), isWhole = false } = this.sights.get(place) ?? {};
    const made: string[] = [];
    let isSure = isWhole;
    for (const [path, { info, by }] of files) {
      if (by > after && by <= until + 0.5) made.push(path);
      isSure &&= info !== null;
    }
    return { made, isSure };
  }
}

/** What is named is told by what was written: made executable, it still says the same. */
function isChanged(one: Stats, other: Stats, isNamed: boolean): boolean {
  return (
    one.size !== other.size ||
    one.mtimeMs !== other.mtimeMs ||
    (!isNamed && one.ctimeMs !== other.ctimeMs)
  );
}

/**
 * Looks at what a call has cleared away or filled and at the files it wrote anew, before anything
 * else can get in there. With `isAgain` it may have made some of what is in the other places, too.
 */
export async function seeMade(
  turn: Turn,
  { clears, writes, isAgain }: { clears: string[]; writes: string[]; isAgain: boolean },
): Promise<void> {
  const { place, picture } = turn;
  const look = new LookLeft();
  const filled = (await placesIn(clears, place, null, look)).places;
  const files = (await placesIn(writes, place, null, look)).places;
  for (const one of filled) picture.kept.add(one);
  const places = [...filled, ...files, ...(isAgain ? picture.kept : [])];
  await picture.look(places, turn, look.files, true);
}

/**
 * The files in these places that were made or changed since a call, the first few by name: what
 * other calls are known to have written there, and what the disk tells. Where that was too much to
 * look through, the folder itself, unless no other call can have put anything there.
 */
export async function madeSince(
  { paths, isWide, called }: Clearing,
  since: Since,
  turn: Turn | null,
  look: LookLeft,
): Promise<string[]> {
  const { written, isUnclear } = since;
  const { places, searched } = await placesIn(paths, turn?.place ?? null, since, look);
  const files = places
    .flatMap((path) => written.in(path))
    .filter((file) => called?.test(basename(file)) ?? true);
  const known = [...new Set(files)].slice(0, MOST_NAMED + 1);
  if (turn === null) return known.map((file) => named(file, ANYWHERE));
  const { place, picture } = turn;
  const still = await Promise.all(known.map(statOf));
  const found = new Set(known.filter((_file, at) => still[at] !== null));
  const unseen: string[] = [];
  if (!isWide) {
    await picture.look(places, turn, look.files);
    for (const one of places) {
      const { made, isSure } = picture.madeIn(one, since);
      for (const file of made.slice(0, MOST_NAMED + 1)) found.add(file);
      if (!isSure) unseen.push(one);
    }
  }
  if (found.size > 0 || !isUnclear)
    return [...found].slice(0, MOST_NAMED + 1).map((file) => named(file, place));
  // There may be more folders that builds go to than were found.
  return (unseen.length > 0 ? unseen : look.search.isSpent ? searched : [])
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
