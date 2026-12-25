import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { nameOnAnotherMachineSync } from "../pathIdentity.ts";
import { normalizePosix } from "./pathPatterns.ts";

/**
 * Which folders on disk the user's own wildcard rules ("any folder called taxes") name, looked up
 * for a command that reads a whole folder.
 *
 * A project's own files are looked at first and every time anew (but for a few seconds, so the
 * parts of one line and a command put again share one look). The folders package managers fill
 * hold most of a project's entries and hardly ever change: they come last, and what was found is
 * kept until the folder itself changes. A look never holds the event loop for long, and it is
 * waited for only so long: what is not known by then is said to be unknown, never taken for
 * clear.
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
  /** When to stop waiting (`performance.now()` time). */
  until: number;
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
const MAX_PLACES = 200;
const MAX_LINKS = 20_000;
const READS_AT_ONCE = 8;
/** The longest one stretch of matching names may hold the event loop. */
export const STRETCH_MS = 6;
const OWN_KEPT_MS = 15_000;
const DEPENDENCY_KEPT_MS = 5 * 60_000;
const MAX_KEPT = 256;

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

/** The names on the way from `dir` down to `path`. */
export function segmentsBelow(path: string, dir: string): string[] {
  return path === dir ? [] : path.slice(dir === "/" ? 1 : dir.length + 1).split("/");
}

/** One look through a folder, shared by everyone who asks about it while it is going on. */
class Look {
  readonly places: PrivatePlace[] = [];
  /** Package folders met on the way: left out here, each has a look of its own. */
  readonly dependencies: string[] = [];
  /** Links met on the way: they are not gone through here. */
  readonly links: string[] = [];
  done = false;
  complete = true;
  endedAt = 0;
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
  private readonly own = new Map<string, Look>();
  private readonly dependencies = new Map<string, { look: Look; changedAt: number }>();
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

  /** Forgets what is known of the user's own folders: something may have changed them. */
  forget(): void {
    this.own.clear();
  }

  /** Looks through `root`; `from` is the path `look.counts` is given places below. */
  async under(root: string, from: string, look: FolderLook): Promise<PrivatePlacesFound> {
    // Looking a name up on another machine offers it the account's sign-in: never done.
    if (nameOnAnotherMachineSync(root) !== null) return { places: [], complete: false };
    const own = this.ownLook(root, look.maxDepth);
    const places: PrivatePlace[] = [];
    let complete = await this.collect(own, from, look, places);
    if (places.length > 0) return { places, complete };
    const ignored =
      look.repository === undefined ? null : await ignoredFolders(look.repository, root);
    const inside = own.dependencies.filter((folder) => !ignored?.has(basename(folder)));
    // Begun together, so that each is known sooner than one after the other.
    const looks = await Promise.all(inside.map((folder) => this.dependencyLook(folder)));
    for (const dependency of looks) {
      complete = (await this.collect(dependency, from, look, places)) && complete;
      if (places.length > 0) break;
    }
    return { places, complete };
  }

  /** The links below `root`, those in the folders of package managers last. */
  async linksUnder(
    root: string,
    { maxDepth, until }: Pick<FolderLook, "maxDepth" | "until">,
  ): Promise<{ links: string[]; complete: boolean }> {
    if (nameOnAnotherMachineSync(root) !== null) return { links: [], complete: false };
    const own = this.ownLook(root, maxDepth);
    const ended = async (look: Look): Promise<boolean> => {
      while (!look.done && performance.now() < until) await look.news(until);
      return look.done && look.complete;
    };
    let complete = await ended(own);
    const links = [...own.links];
    for (const look of await Promise.all(own.dependencies.map((dir) => this.dependencyLook(dir)))) {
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

  private ownLook(root: string, maxDepth: number | undefined): Look {
    const key = `${maxDepth ?? ""}\0${root}`;
    const known = this.own.get(key);
    if (known && (!known.done || performance.now() - known.endedAt < OWN_KEPT_MS)) return known;
    const look = new Look();
    keepNewest(this.own, MAX_KEPT);
    this.own.set(key, look);
    void this.run(look, root, maxDepth ?? Number.POSITIVE_INFINITY, isInDependency(root));
    return look;
  }

  private async dependencyLook(folder: string): Promise<Look> {
    const changedAt = (await stat(folder).catch(() => null))?.mtimeMs ?? 0;
    const known = this.dependencies.get(folder);
    if (
      known &&
      known.changedAt === changedAt &&
      (!known.look.done || performance.now() - known.look.endedAt < DEPENDENCY_KEPT_MS)
    ) {
      return known.look;
    }
    const look = new Look();
    keepNewest(this.dependencies, MAX_KEPT);
    this.dependencies.set(folder, { look, changedAt });
    void this.run(look, folder, Number.POSITIVE_INFINITY, true);
    return look;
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
      // A folder that cannot be opened cannot be read by her commands either.
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      const inGit = dir.endsWith(".git");
      const base = this.normal(dir);
      const prefix = base === "/" ? "/" : `${base}/`;
      for (const [index, entry] of entries.entries()) {
        if ((index & 63) === 0) await this.breathe();
        if (full()) {
          look.complete = false;
          return;
        }
        entriesSeen += 1;
        const { name } = entry;
        const folder = entry.isDirectory();
        const path = prefix + (this.caseInsensitive ? name.toLowerCase() : name);
        const pattern = this.match(path);
        if (pattern !== null) {
          const written = join(dir, name).replaceAll(sep, "/");
          look.places.push({ path, written, folder, pattern, inDependency });
          look.wake();
        } else if (entry.isSymbolicLink()) {
          look.links.push(join(dir, name));
        } else if (folder && depth < maxDepth) {
          if (inGit && GIT_NAME_FOLDERS.has(name)) continue;
          const child = { dir: join(dir, name), depth: depth + 1, inDependency };
          if (inDependency || !isDependencyName(name)) queue.push(child);
          else if (maxDepth === Number.POSITIVE_INFINITY) look.dependencies.push(child.dir);
          else queue.push({ ...child, inDependency: true });
        }
      }
    };

    // Level by level, so a private folder near the top is met before the rest is read.
    await new Promise<void>((resolve) => {
      const more = (): void => {
        while (reading < READS_AT_ONCE && next < queue.length && !full()) {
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
    if (next < queue.length) look.complete = false;
    look.done = true;
    look.endedAt = performance.now();
    look.wake();
  }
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
