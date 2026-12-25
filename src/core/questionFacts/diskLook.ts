import type { Stats } from "node:fs";
import { lstat, opendir, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { withLinkMemo } from "../pathIdentity.ts";
import { canonical } from "../riskRules.ts";
import { matchesPattern, type Deed, type Pick } from "./commandReading.ts";

/**
 * A short look at the disk as a question is put: where the paths of a command really lead, how
 * many files a wildcard stands for right now, and whether they lie on a disk of this PC. Names
 * only, never what is in a file. A place that may not be looked at, is slow, or holds very much
 * stays "not known".
 */

/** Where a pick is once every link on the way there is followed. */
export interface Whereabouts {
  /** As the path in the command says. */
  asked: string;
  /** By the system's own name for it. */
  real: string;
  /** The same place as the user would write it. */
  place: string;
  /** Whether a link leads there from the path in the command. */
  linked: boolean;
}

export type SeenPick =
  /** `folders`: those of the names that go with everything in them, and how many files that is. */
  (
    | { kind: "names"; names: string[]; folders: ReadonlyMap<string, number | null> }
    /**
     * `shared`: the same file stands under another name as well, wherever that is.
     * `itself`: only this name changes, not what is in the file.
     */
    | { kind: "file"; shared: boolean; itself: boolean }
    | { kind: "folder"; files: number | null }
    | { kind: "missing" }
    /** Neither a file nor a folder: a device, a pipe, a socket. What goes in comes out elsewhere. */
    | { kind: "other" }
    | { kind: "unknown" }
  ) & { at: Whereabouts | null };

export interface DiskLook {
  picks: ReadonlyMap<Pick, SeenPick>;
  /** Every place is certainly on a disk of this PC. */
  onOwnDisks: boolean;
  /** The system's own names for the user's folder and for hers. */
  home: string;
  workspace: string | null;
  /** Where the programs of the line are found, behind every link; null when not looked up. */
  programPlaces: readonly string[] | null;
}

export interface LookLimits {
  ms?: number;
  entries?: number;
}

/** The folders that programs are found in, null when not known, and those a line runs by name. */
interface Programs {
  folders: readonly string[] | null;
  names: readonly string[];
}

export interface LookAround {
  home: string;
  workspace: string | null;
  /** Whether a place may be looked at at all. */
  mayLook: (path: string) => boolean;
  /** Looked for when given. */
  programs?: Programs;
  limits?: LookLimits | undefined;
}

/** Whether `path` is `folder` or lies in it. */
export function isWithin(folder: string, path: string): boolean {
  const steps = relative(folder, path);
  return steps !== ".." && !/^\.\.[\\/]/.test(steps) && !isAbsolute(steps);
}

/** Whether two names are the same place to a system that may ignore case and accents' form. */
function sameName(a: string, b: string): boolean {
  const plain = (name: string): string =>
    process.platform === "linux" ? name : name.normalize("NFC").toLowerCase();
  return plain(a) === plain(b);
}

/** File systems that keep what is on them on this machine (their numbers in statfs(2)). */
const OWN_DISKS = new Set([
  0xef53, // ext2, ext3, ext4
  0x9123683e, // btrfs
  0x58465342, // xfs
  0x01021994, // tmpfs
  0x2fc12fc1, // zfs
  0xf2f52010, // f2fs
  0xca451a4e, // bcachefs
  0x794c7630, // overlay
  0x7366746e, // ntfs3
  0x4d44, // vfat
  0x2011bab0, // exfat
  0xf15f, // ecryptfs
]);

/** What the disk says of every pick of `deeds`. */
export async function lookAtPicks(deeds: readonly Deed[], around: LookAround): Promise<DiskLook> {
  const { limits = {}, mayLook } = around;
  const until = performance.now() + (limits.ms ?? 150);
  const budget = { left: limits.entries ?? 5000, until };
  const picks = new Map<Pick, SeenPick>();
  const disks = new Map<string, Promise<boolean>>();
  const roots = { home: around.home, workspace: around.workspace };
  let onOwnDisks = true;
  let programPlaces: string[] | null = null;
  // Where everything lies comes first: it is worth more than how many files are in it.
  const counts: (() => Promise<void>)[] = [];

  const whereIs = (typed: string, real: string): Whereabouts => {
    const linked = ![[typed, typed], [around.home, roots.home], [around.workspace, roots.workspace]]
      .some(([from, to]) =>
        from && to && isWithin(from, typed) && sameName(join(to, relative(from, typed)), real),
      ); // prettier-ignore
    const place = !linked
      ? typed
      : isWithin(roots.home, real)
        ? join(around.home, relative(roots.home, real))
        : real;
    return { asked: typed, real, place, linked };
  };

  const lookAt = async (pick: Pick, itself: boolean, deed: Deed): Promise<SeenPick> => {
    let typed = pick.path;
    let real =
      itself && pick.pattern === null
        ? join(await canonical(dirname(typed)), basename(typed))
        : await canonical(typed);
    const inside = deed.folders && deed.kind !== "write" && deed.kind !== "look";
    if (!mayLook(real)) return { kind: "unknown", at: whereIs(typed, real) };
    if (pick.pattern !== null) {
      const names = await namesIn(real, pick.pattern, inside, budget);
      if (names.kind === "names") {
        for (const name of names.folders.keys()) {
          const folder = join(real, name);
          if (!mayLook(folder)) continue;
          counts.push(async () => void names.folders.set(name, await filesUnder(folder, budget)));
        }
      }
      return { ...names, at: whereIs(typed, real) };
    }
    let info = await entryAt(real);
    // `rm -r link/` empties the folder behind the link, and `mv a link` moves into it.
    if (isLink(info) && (pick.slash || pick.into !== undefined)) {
      const behind = await canonical(real);
      const there = mayLook(behind) ? await entryAt(behind) : null;
      if (there === null || (isFolder(there) && deed.kind === "bin")) {
        return { kind: "unknown", at: null };
      }
      if (isFolder(there)) [real, info] = [behind, there];
    }
    if (pick.into !== undefined && isFolder(info)) {
      typed = join(typed, pick.into);
      real = itself ? join(real, pick.into) : await canonical(join(real, pick.into));
      info = mayLook(real) ? await entryAt(real) : null;
    }
    const at = whereIs(typed, real);
    if (info === null) return { kind: "unknown", at };
    if (info === "missing") return { kind: "missing", at };
    if (info.isDirectory()) {
      const folder: SeenPick = { kind: "folder", files: null, at };
      if (inside) counts.push(async () => void (folder.files = await filesUnder(real, budget)));
      return folder;
    }
    // What is removed or replaced is only its name, whatever it is.
    return info.isFile() || itself
      ? { kind: "file", shared: info.isFile() && info.nlink > 1, itself, at }
      : { kind: "other", at };
  };

  /** Whether a link is copied as a link: it then takes the place of what stands there. */
  const holdsLink = async (from: readonly string[] = []): Promise<boolean> => {
    for (const source of from) if (mayLook(source) && isLink(await entryAt(source))) return true;
    return false;
  };

  const look = async (): Promise<void> => {
    roots.home = await canonical(around.home);
    if (around.workspace !== null) roots.workspace = await canonical(around.workspace);
    for (const deed of deeds) {
      for (const pick of deed.picks) {
        budget.left -= 1;
        if (budget.left < 0 || performance.now() > budget.until || !mayLook(pick.path)) {
          picks.set(pick, { kind: "unknown", at: null });
          onOwnDisks = false;
          continue;
        }
        const itself = deed.itself === true || (await holdsLink(pick.from));
        const seen = await lookAt(pick, itself, deed);
        picks.set(pick, seen);
        // A folder with too much in it to count is still where it is.
        const placed = seen.kind !== "unknown" || pick.pattern !== null;
        if (seen.at === null || seen.kind === "other" || !placed || !mayLook(seen.at.real)) {
          onOwnDisks = false;
          continue;
        }
        const on = itself && pick.pattern === null ? dirname(seen.at.real) : seen.at.real;
        const known = disks.get(on) ?? isOnOwnDisk(on);
        disks.set(on, known);
        onOwnDisks = (await known) && onOwnDisks;
      }
    }
    if (around.programs?.folders) programPlaces = await lookForPrograms(around.programs);
    for (const count of counts) await count();
  };

  const lookForPrograms = async ({ folders, names }: Programs): Promise<string[] | null> => {
    const places = new Set<string>();
    for (const folder of folders ?? []) {
      if (performance.now() > budget.until) return null;
      const real = mayLook(folder) ? await canonical(folder) : null;
      places.add(real ?? folder);
      if (real === null) continue;
      for (const program of names.map((name) => join(real, name))) {
        // What a link in the folder leads to is the program just as well.
        if (isLink(await entryAt(program))) places.add(await canonical(program));
      }
    }
    return [...places];
  };
  // A sleeping disk or a lost network folder must not hold the question back.
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(resolve, (limits.ms ?? 150) * 2, "late");
  });
  const outcome = await Promise.race([withLinkMemo(look).catch(() => "late" as const), late]);
  clearTimeout(timer);
  return outcome === "late"
    ? { picks: new Map(picks), onOwnDisks: false, ...roots, programPlaces: null }
    : { picks, onOwnDisks: onOwnDisks && process.platform === "linux", ...roots, programPlaces };
}

interface Budget {
  left: number;
  until: number;
}

/** What stands at a path, a link as itself; null when the system does not say. */
type Entry = Stats | "missing" | null;

const entryAt = (path: string): Promise<Entry> =>
  lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "missing" : null));
const isLink = (entry: Entry): boolean =>
  entry !== null && entry !== "missing" && entry.isSymbolicLink();
const isFolder = (entry: Entry): boolean =>
  entry !== null && entry !== "missing" && entry.isDirectory();

type Names =
  { kind: "names"; names: string[]; folders: Map<string, number | null> } | { kind: "unknown" };

async function namesIn(
  folder: string,
  pattern: NonNullable<Pick["pattern"]>,
  inside: boolean,
  budget: Budget,
): Promise<Names> {
  const names: string[] = [];
  const folders = new Map<string, number | null>();
  try {
    for await (const entry of await opendir(folder)) {
      budget.left -= 1;
      if (budget.left < 0 || performance.now() > budget.until) return { kind: "unknown" };
      if (!matchesPattern(entry.name, pattern)) continue;
      // Without the option for it, `rm` leaves folders where they are.
      if (entry.isDirectory()) {
        if (!inside) continue;
        folders.set(entry.name, null);
      }
      names.push(entry.name);
    }
  } catch {
    return { kind: "unknown" };
  }
  return { kind: "names", names, folders };
}

async function filesUnder(folder: string, budget: Budget): Promise<number | null> {
  let files = 0;
  const waiting = [folder];
  try {
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      for await (const entry of await opendir(next)) {
        budget.left -= 1;
        if (budget.left < 0 || performance.now() > budget.until) return null;
        if (entry.isDirectory()) waiting.push(join(next, entry.name));
        else files += 1;
      }
    }
  } catch {
    return null;
  }
  return files;
}

/** For a place that is not there yet, the disk that it will be on. */
async function isOnOwnDisk(path: string): Promise<boolean> {
  const info = await statfs(path).catch((error: NodeJS.ErrnoException) => error.code);
  if (info === "ENOENT" && dirname(path) !== path) return isOnOwnDisk(dirname(path));
  return typeof info === "object" && OWN_DISKS.has(info.type >>> 0);
}
