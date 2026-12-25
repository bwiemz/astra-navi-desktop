import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { nameOnAnotherMachineSync } from "../pathIdentity.ts";
import { normalizePosix } from "./pathPatterns.ts";

/**
 * Which folders on disk the user's own wildcard rules ("any folder called taxes") name, looked up
 * for a command that reads a whole folder.
 *
 * Every look goes through all of the folder, as anyone may have made a private one in it since the
 * last. What it need not do again is read the names in a folder the disk says has not changed.
 * A project's own files come first, and the folders package managers fill, which hold most of its
 * entries, last. A look never holds the event loop for long, and it is waited for only so long:
 * what is not known by then is said to be unknown, never taken for clear.
 */

/** A folder or file one of the user's rules names. */
export interface PrivatePlace {
  /** Slash-separated, in the case the rules are compared in. */
  path: string;
  /** The same with upper and lower case as they are on disk. */
  written: string;
  /** False for a single file. */
  folder: boolean;
  /** The rule's pattern, as the user wrote it. */
  pattern: string;
  /** Inside a package manager's folder or git's own, where a match is seldom the user's. */
  inDependency: boolean;
  /** Named by a rule, but not on disk (yet). */
  absent?: true;
}

/** A private place told by a name alone. */
export interface NamedPlace {
  place: PrivatePlace;
  /** Its name from the folder it was told below. */
  below: string;
}

export interface PrivatePlacesFound {
  places: PrivatePlace[];
  /** False when part of the folder was not looked at. */
  complete: boolean;
}

export interface FolderLook {
  /** How many levels below the folder are looked at; all of them when left out. */
  maxDepth?: number;
  /**
   * The top folder of the repository when it is git that reads: it shows nothing of `.git`, nor
   * of the packages it is told to ignore.
   */
  repository?: string;
  /** True for a command that goes through the links it meets on the way (`grep -R`). */
  followsLinks?: boolean;
  /** Whether a place counts, by its path below the folder. The look ends at the first that does. */
  counts?(below: readonly string[], place: PrivatePlace): boolean;
  /** True when what is not there now may be by the time the folder is read. */
  mayAppear?: boolean;
  /** When to stop waiting (`performance.now()` time). */
  until: number;
  /**
   * What was seen since then still counts, so that the parts of one line share a look
   * (`performance.now()` time); without it nothing does.
   */
  since?: number;
}

export interface PrivateFolderOptions {
  /** Entries looked at in one folder before the rest of it is given up on. */
  maxEntries?: number;
}

/** Folders that hold only what a package manager put there. */
const DEPENDENCY_FOLDERS: ReadonlySet<string> = new Set([
  "node_modules",
  "bower_components",
  ".pnpm-store",
  ".venv",
  "site-packages",
  ".tox",
  ".gradle",
]);
/** Folders of `.git` whose names are branches or hashes, never folders the user made. */
const GIT_NAME_FOLDERS: ReadonlySet<string> = new Set(["objects", "refs", "logs"]);

const MAX_ENTRIES = 400_000;
const MAX_PLACES = 5_000;
const MAX_LINKS = 20_000;
const READS_AT_ONCE = 8;
/** The longest one stretch of matching names may hold the event loop. */
export const STRETCH_MS = 6;
/** How long the names in a folder are kept at most: not every disk says when one changed. */
const KEPT_MS = 5 * 60_000;
const MAX_KEPT_FOLDERS = 20_000;
/** Disks tell the time of a change to two seconds at worst: another may follow in the same tick. */
const TICK_MS = 2_000;
const MAX_LOOKS = 256;

/** The pattern of the rule that names a path, in the spelling paths are compared in. */
export type PlaceMatcher = (path: string) => string | null;

export function isAtOrUnder(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir === "/" ? "/" : `${dir}/`);
}

/** Whether a folder is there; one on another machine is not looked up, and taken for a folder. */
export async function isFolder(path: string): Promise<boolean> {
  if (nameOnAnotherMachineSync(path) !== null) return true;
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

/** Whether there is anything at `path`; also when that cannot be told. */
export async function isThere(path: string): Promise<boolean> {
  if (nameOnAnotherMachineSync(path) !== null) return true;
  try {
    await lstat(path);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** The names on the way from `dir` down to `path`. */
export function segmentsBelow(path: string, dir: string): string[] {
  return path === dir ? [] : path.slice(dir === "/" ? 1 : dir.length + 1).split("/");
}

/** What there is in one folder, as far as a look needs to know. */
interface Listing {
  changed: Changed;
  readAt: number;
  entries: number;
  /** Names of folders that are not private themselves. */
  folders: readonly string[];
  links: readonly string[];
  private: readonly { name: string; folder: boolean; pattern: string }[];
}

/** When a folder last changed, and which one it is. */
interface Changed {
  names: number;
  /** Also moves when the time above is set back, as unpacking an archive does. */
  anything: number;
  file: number;
}

/** One look through a folder, shared by the parts of a line that ask about it. */
class Look {
  readonly beganAt = performance.now();
  readonly places: PrivatePlace[] = [];
  /** Package folders met on the way: left out here, each has a look of its own. */
  readonly dependencies: string[] = [];
  /** Links met on the way: they are not gone through here. */
  readonly links: string[] = [];
  done = false;
  complete = true;
  stopped = false;
  /** Until when someone may still wait for it. */
  wantedUntil = 0;
  private waiting: (() => void)[] = [];

  wake(): void {
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  /** Settles when something was found, the look is over, or `until` has come. */
  async news(until: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      this.waiting.push(resolve);
      timer = setTimeout(resolve, Math.max(0, until - performance.now()));
    });
    clearTimeout(timer);
  }
}

export class PrivateFolders {
  private readonly looks = new Map<string, Look>();
  private readonly listings = new Map<string, Listing>();
  private readonly match: PlaceMatcher;
  private readonly caseInsensitive: boolean;
  private readonly maxEntries: number;
  private stretchBegan = 0;
  private turn: Promise<void> | null = null;

  constructor(match: PlaceMatcher, caseInsensitive: boolean, options: PrivateFolderOptions = {}) {
    this.match = match;
    this.caseInsensitive = caseInsensitive;
    this.maxEntries = options.maxEntries ?? MAX_ENTRIES;
  }

  /** Looks through `root`; `from` is the path `look.counts` is given places below. */
  async under(root: string, from: string, look: FolderLook): Promise<PrivatePlacesFound> {
    // Looking a name up on another machine offers it the account's sign-in: never done.
    if (nameOnAnotherMachineSync(root) !== null) return { places: [], complete: false };
    const { since = performance.now() } = look;
    const own = this.lookAt(root, since, look.until, look.maxDepth);
    const places: PrivatePlace[] = [];
    let complete = await this.collect(own, from, look, places);
    if (places.length > 0) return { places, complete };
    const ignored =
      look.repository === undefined ? null : await ignoredFolders(look.repository, root);
    const inside = own.dependencies.filter((folder) => !ignored?.has(basename(folder)));
    // Begun together, so that each is known sooner than one after the other.
    for (const dependency of inside.map((folder) => this.lookAt(folder, since, look.until))) {
      complete = (await this.collect(dependency, from, look, places)) && complete;
      if (places.length > 0) break;
    }
    return { places, complete };
  }

  /** The links below `root`, those in the folders of package managers last. */
  async linksUnder(
    root: string,
    {
      maxDepth,
      until,
      since = performance.now(),
    }: Pick<FolderLook, "maxDepth" | "until" | "since">,
  ): Promise<{ links: string[]; complete: boolean }> {
    if (nameOnAnotherMachineSync(root) !== null) return { links: [], complete: false };
    const own = this.lookAt(root, since, until, maxDepth);
    const ended = async (look: Look): Promise<boolean> => {
      while (!look.done && performance.now() < until) await look.news(until);
      return look.done && look.complete;
    };
    let complete = await ended(own);
    const links = [...own.links];
    for (const look of own.dependencies.map((dir) => this.lookAt(dir, since, until))) {
      complete = (await ended(look)) && complete;
      links.push(...look.links);
    }
    return { links: links.slice(0, MAX_LINKS), complete: complete && links.length <= MAX_LINKS };
  }

  /** Waits for `running` and adds what it finds. True when it looked at everything. */
  private async collect(
    running: Look,
    from: string,
    look: FolderLook,
    into: PrivatePlace[],
  ): Promise<boolean> {
    let seen = 0;
    for (;;) {
      for (; seen < running.places.length; seen += 1) {
        const place = running.places[seen];
        if (!place) continue;
        if (look.counts?.(segmentsBelow(place.path, from), place) ?? true) into.push(place);
      }
      if (into.length > 0 || running.done) return running.done && running.complete;
      if (performance.now() >= look.until) return false;
      await running.news(look.until);
    }
  }

  /** A look through `root` begun at `since` or later. */
  private lookAt(
    root: string,
    since: number,
    until: number,
    maxDepth = Number.POSITIVE_INFINITY,
  ): Look {
    const key = `${maxDepth}\0${root}`;
    const known = this.looks.get(key);
    if (known && known.beganAt >= since) {
      known.wantedUntil = Math.max(known.wantedUntil, until);
      return known;
    }
    // One that took too long for whoever asked gives way, so they do not pile up.
    if (known && performance.now() > known.wantedUntil) known.stopped = true;
    const look = new Look();
    look.wantedUntil = until;
    keepNewest(this.looks, MAX_LOOKS);
    this.looks.set(key, look);
    void this.run(look, root, maxDepth, isInDependency(root));
    return look;
  }

  /** What is in `dir`, read anew only when it has changed. */
  private async listing(dir: string): Promise<Listing> {
    const now = Date.now();
    const known = this.listings.get(dir);
    if (known && now - known.readAt < KEPT_MS) {
      const changed = await changeOf(dir);
      if (changed && isSameChange(changed, known.changed)) return known;
    }
    // A folder that cannot be opened cannot be read by her commands either.
    const [changed, entries] = await Promise.all([
      changeOf(dir),
      readdir(dir, { withFileTypes: true }).catch(() => []),
    ]);
    const base = this.normal(dir);
    const prefix = base === "/" ? "/" : `${base}/`;
    const folders: string[] = [];
    const links: string[] = [];
    const found: { name: string; folder: boolean; pattern: string }[] = [];
    for (const [index, entry] of entries.entries()) {
      if ((index & 63) === 0) await this.breathe();
      const { name } = entry;
      const folder = entry.isDirectory();
      const pattern = this.match(prefix + (this.caseInsensitive ? name.toLowerCase() : name));
      if (pattern !== null) found.push({ name, folder, pattern });
      else if (folder) folders.push(name);
      else if (entry.isSymbolicLink()) links.push(name);
    }
    const listing: Listing = {
      changed: changed ?? { names: 0, anything: 0, file: 0 },
      readAt: now,
      entries: entries.length,
      folders,
      links,
      private: found,
    };
    this.listings.delete(dir);
    if (changed && changed.names > 0 && now - Math.max(changed.names, changed.anything) > TICK_MS) {
      keepNewest(this.listings, MAX_KEPT_FOLDERS);
      this.listings.set(dir, listing);
    }
    return listing;
  }

  /** Lets everything else have its turn once names were matched for `STRETCH_MS` on end. */
  private async breathe(): Promise<void> {
    while (performance.now() - this.stretchBegan > STRETCH_MS) {
      this.turn ??= nextTurn().then(() => {
        this.turn = null;
        this.stretchBegan = performance.now();
      });
      await this.turn;
    }
  }

  private normal(path: string): string {
    return normalizePosix(path, this.caseInsensitive);
  }

  private async run(
    look: Look,
    root: string,
    maxDepth: number,
    inDependency: boolean,
  ): Promise<void> {
    const queue = [{ dir: root, depth: 1, inDependency }];
    let next = 0;
    let entriesSeen = 0;
    let reading = 0;
    const full = (): boolean => entriesSeen >= this.maxEntries || look.places.length >= MAX_PLACES;

    const readOne = async ({ dir, depth, inDependency }: (typeof queue)[number]): Promise<void> => {
      const listing = await this.listing(dir);
      if (look.stopped) return;
      entriesSeen += listing.entries;
      const inGit = dir.endsWith(".git");
      for (const { name, folder, pattern } of listing.private) {
        const written = join(dir, name);
        look.places.push({
          path: this.normal(written),
          written: written.replaceAll(sep, "/"),
          folder,
          pattern,
          inDependency,
        });
      }
      if (listing.private.length > 0) look.wake();
      if (full()) {
        look.complete = false;
        return;
      }
      for (const name of listing.links) look.links.push(join(dir, name));
      if (depth >= maxDepth) return;
      for (const name of listing.folders) {
        if (inGit && GIT_NAME_FOLDERS.has(name)) continue;
        const child = { dir: join(dir, name), depth: depth + 1, inDependency };
        if (inDependency || !isDependencyName(name)) queue.push(child);
        else if (maxDepth === Number.POSITIVE_INFINITY) look.dependencies.push(child.dir);
        else queue.push({ ...child, inDependency: true });
      }
    };

    // Level by level, so a private folder near the top is met before the rest is read.
    await new Promise<void>((resolve) => {
      const more = (): void => {
        while (reading < READS_AT_ONCE && next < queue.length && !full() && !look.stopped) {
          const item = queue[next];
          next += 1;
          if (!item) continue;
          reading += 1;
          void readOne(item).finally(() => {
            reading -= 1;
            more();
          });
        }
        if (reading === 0) resolve();
      };
      this.stretchBegan = performance.now();
      more();
    });
    if (next < queue.length || look.stopped) look.complete = false;
    look.done = true;
    look.wake();
  }
}

async function changeOf(dir: string): Promise<Changed | null> {
  const found = await stat(dir).catch(() => null);
  return found && { names: found.mtimeMs, anything: found.ctimeMs, file: found.ino };
}

function isSameChange(a: Changed, b: Changed): boolean {
  return a.names === b.names && a.anything === b.anything && a.file === b.file;
}

/** Whether a path goes through a package manager's folder or git's own. */
export function isInDependency(path: string): boolean {
  return path.split(/[\\/]/).some(isDependencyName);
}

function isDependencyName(name: string): boolean {
  return name === ".git" || DEPENDENCY_FOLDERS.has(name);
}

/** `.git` and the names the repository's `.gitignore` files leave out wherever they stand. */
async function ignoredFolders(...dirs: readonly string[]): Promise<Set<string>> {
  const names = new Set([".git"]);
  for (const dir of new Set(dirs)) {
    const text = await readFile(join(dir, ".gitignore"), "utf8").catch(() => "");
    for (const line of text.split(/\r?\n/)) {
      names.add(
        line
          .trim()
          .replace(/^(?:\*\*)?\//, "")
          .replace(/\/\**$/, ""),
      );
    }
  }
  return names;
}

function keepNewest(map: Map<string, unknown>, size: number): void {
  for (const key of map.keys()) {
    if (map.size < size) return;
    map.delete(key);
  }
}
