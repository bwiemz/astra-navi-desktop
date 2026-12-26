import type { BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { failureOf, type OwnRepository, type WorktreeGit } from "./worktreeGit.ts";
import { addEntries } from "./worktreeIndex.ts";
import { CONVERTING } from "./worktreeLanding.ts";
import {
  hasNulNearStart,
  onDisk,
  parseAttributes,
  parseRawDiff,
  quotedLine,
  shownPath,
  splitPaths,
  textOf,
  type GitPath,
} from "./worktreeListing.ts";
import { isGitLfs, startsFilter, type StartSettings } from "./worktreeSettings.ts";

/**
 * Large files that a worker left in its copy and did not commit, for a look at it. `git add` would
 * write each to the disk once more, and a look keeps nothing: it would do so again after every
 * change of any file. So here git only says which number the content has, and what stands for it
 * among the objects is its size: enough for a file that is shown as "binary" anyway. A merge
 * stores them like all others.
 */

/** Git reads no more of a file past this in a look, and calls it binary (`makeOwnRepository`). */
const ALWAYS_BYTES = 32 * 1024 * 1024;
/** Past this one is left out when git would call it binary in any case. */
const BINARY_BYTES = 1024 * 1024;
/** Each is named in a command line, which Windows ends at 32,767 characters. */
const MAX_FILES = 100;
const MAX_NAMES_LENGTH = 16_000;

export interface LargeFile {
  /** Changes whenever the file does, or an attribute by which git reads it. */
  stamp: string;
  mode: string;
  size: number;
  /** The number of what git keeps of it, and that as a file of an object store. */
  object: string;
  kept: Buffer | null;
  /** For one that Git LFS keeps elsewhere: the number of the file as it is. */
  asItIs: string | null;
}

interface Found {
  path: GitPath;
  mode: string;
  st: BigIntStats;
}

const statOf = (copy: string, path: GitPath): Promise<BigIntStats | null> =>
  lstat(onDisk(copy, path), { bigint: true }).catch(() => null);

/** Whether git keeps such a file as it is, or by Git LFS; `values` are those of `CONVERTING`. */
function isKeptAsItIs([, ...values]: readonly string[]): boolean {
  // Text that git is to find by itself is none of these: they have a NUL, or are too large.
  return values.every((value) => /^(?:unspecified|unset|auto)$/.test(value));
}

const stampOf = (st: BigIntStats): string =>
  [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");

/** An object of which only the size is known. Git reads no more of one that is not shown. */
const sizeOnly = (size: number): Buffer => deflateSync(`blob ${size}\0`);

const placeOf = (store: string, object: string): string =>
  join(store, object.slice(0, 2), object.slice(2));

async function putObject(store: string, object: string, bytes: Buffer): Promise<void> {
  const file = placeOf(store, object);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes, { flag: "wx" }).catch(() => undefined);
}

/** The changed files of a copy that are worth it, the largest first. */
async function findLargeFiles(
  git: WorktreeGit,
  own: OwnRepository,
  copy: string,
  trustsModes: boolean,
): Promise<Found[]> {
  const [others, changed] = await Promise.all([
    git.inOwn(own, ["ls-files", "-z", "--others", "--exclude-standard"], { bytes: true }),
    // By what the system says of them, without reading one.
    git.inOwn(own, ["diff-files", "--raw", "-z", "--ignore-submodules=all"], { bytes: true }),
  ]);
  const modes = new Map<GitPath, string | null>(
    splitPaths(others.stdout).map((path) => [path, null]),
  );
  for (const { path, newMode } of parseRawDiff(changed.stdout)) modes.set(path, newMode);
  const paths = [...modes.keys()].filter((path) => textOf(path) !== null);
  const found: Found[] = [];
  while (paths.length > 0) {
    const look = async (path: GitPath): Promise<Found[]> => {
      const st = await statOf(copy, path);
      if (!st?.isFile() || st.size <= BINARY_BYTES) return [];
      const file = join(copy, shownPath(path));
      if (st.size <= ALWAYS_BYTES && !(await hasNulNearStart(file).catch(() => false))) return [];
      const isProgram = trustsModes && (st.mode & 0o100n) !== 0n;
      return [{ path, st, mode: modes.get(path) ?? (isProgram ? "100755" : "100644") }];
    };
    found.push(...(await Promise.all(paths.splice(0, 64).map(look))).flat());
  }
  let length = 0;
  return found
    .toSorted((a, b) => Number(b.st.size - a.st.size))
    .slice(0, MAX_FILES)
    .filter(({ path }) => (length += path.length + 30) <= MAX_NAMES_LENGTH);
}

/**
 * Enters the large files of a copy into `own`'s index. Returns them, and those that something
 * writes to right now. `known` are those of the last look.
 */
export async function takeLargeFiles(
  git: WorktreeGit,
  own: OwnRepository,
  from: {
    copy: string;
    store: string;
    settings: StartSettings;
    known: ReadonlyMap<GitPath, LargeFile>;
    timeoutMs: number;
  },
): Promise<{ taken: Map<GitPath, LargeFile>; changing: GitPath[] }> {
  const { copy, store, known, timeoutMs } = from;
  const { config } = from.settings;
  const taken = new Map<GitPath, LargeFile>();
  const changing: GitPath[] = [];
  const trustsModes = config.findLast(({ key }) => key === "core.filemode")?.value !== "false";
  const found = await findLargeFiles(git, own, copy, trustsModes);
  if (found.length === 0) return { taken, changing };
  const { stdout } = await git.inOwn(own, ["check-attr", "-z", "--stdin", ...CONVERTING], {
    input: found.map(({ path }) => `${path}\0`).join(""),
    bytes: true,
  });
  const attributes = parseAttributes(stdout, CONVERTING.length);
  /** Git goes by the attributes of a file only from the folder that they are in. */
  const numbersOf = async (paths: readonly GitPath[], ...how: string[]): Promise<string[]> => {
    if (paths.length === 0) return [];
    try {
      const args = ["hash-object", ...how, "--stdin-paths"];
      const input = paths.map(quotedLine).join("");
      const at = { ...own, cwd: copy };
      const hashed = await git.inOwn(at, args, { input, bytes: true, timeoutMs });
      return hashed.stdout.trim().split(/\r?\n/);
    } catch (error) {
      if (failureOf(error).timedOut) throw error;
      if (paths.length === 1) return [""];
      // One that can't be read ends it for all.
      const each: string[] = [];
      for (const path of paths) each.push(...(await numbersOf([path], ...how)));
      return each;
    }
  };
  const by = createHash("sha256").update(JSON.stringify(config)).digest("hex");
  const files = found.flatMap((one, i) => {
    const values = attributes[i] ?? [];
    const [filter = ""] = values;
    const isLfs = isGitLfs(config, filter);
    if (!isKeptAsItIs(values) || (startsFilter(config, filter) && !isLfs)) return [];
    return [{ ...one, isLfs, stamp: [stampOf(one.st), by, ...values].join("\n") }];
  });
  const isNew = ({ path, stamp }: (typeof files)[number]): boolean =>
    known.get(path)?.stamp !== stamp;
  const plain = files.filter((file) => !file.isLfs && isNew(file)).map(({ path }) => path);
  const lfs = files.filter((file) => file.isLfs && isNew(file)).map(({ path }) => path);
  const numbered = async (paths: GitPath[], ...how: string[]): Promise<Map<GitPath, string>> => {
    const numbers = await numbersOf(paths, ...how);
    return new Map(paths.map((path, i) => [path, numbers[i] ?? ""]));
  };
  const inGit = new Map([...(await numbered(plain)), ...(await numbered(lfs, "-w"))]);
  const asTheyAre = await numbered(lfs, "--no-filters");
  for (const { path, mode, st, isLfs, stamp } of files) {
    let file = known.get(path);
    if (file?.stamp !== stamp) {
      const object = inGit.get(path) ?? "";
      const asItIs = isLfs ? (asTheyAre.get(path) ?? "") : null;
      const now = await statOf(copy, path);
      if (object === "" || asItIs === "" || now === null || stampOf(now) !== stampOf(st)) {
        changing.push(path);
        continue;
      }
      const size = Number(st.size);
      // What Git LFS has git keep is three lines, or the file itself where that is one already.
      const kept = isLfs
        ? await readFile(placeOf(store, object)).catch(() => null)
        : sizeOnly(size);
      file = { stamp, mode, size, object, kept, asItIs };
    }
    taken.set(path, { ...file, mode });
  }
  const objects = [...taken.values()].flatMap(({ object, asItIs, kept, size }) => [
    { object, bytes: kept },
    ...(asItIs === null ? [] : [{ object: asItIs, bytes: sizeOnly(size) }]),
  ]);
  if (objects.length > 0) {
    // One that the repository has in full stays readable.
    const asked = await git.inOwn(own, ["cat-file", "--batch-check"], {
      input: objects.map(({ object }) => `${object}\n`).join(""),
    });
    const missing = new Set(
      asked.stdout.split("\n").flatMap((line) => line.match(/^([0-9a-f]+) missing$/)?.[1] ?? []),
    );
    for (const { object, bytes } of objects) {
      if (bytes !== null && missing.has(object)) await putObject(store, object, bytes);
    }
    await addEntries(
      git,
      own,
      [...taken].map(([path, one]) => ({ path, mode: one.mode, object: one.object })),
    );
  }
  return { taken, changing };
}

/** Has `own` call these files binary without a look at what they hold. */
export async function callBinary(own: OwnRepository, paths: Iterable<GitPath>): Promise<void> {
  const lines = [...paths].map((path) => {
    const pattern = `/${path.replace(/[\\*?[\]]/g, "\\$&")}`;
    return `${quotedLine(pattern).trimEnd()} -diff\n`;
  });
  if (lines.length > 0) await appendFile(join(own.dir, "info", "attributes"), lines.join(""));
}
