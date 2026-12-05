import { createHash, randomBytes } from "node:crypto";
import { rmdirSync, rmSync } from "node:fs";
import { lstat, readdir, readlink, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { ramBackedDir, type RamDirOptions } from "./ramDir.ts";

/**
 * Where the files that exist only while they are used are kept: a picture of the screen
 * while it is read, a script handed to the window manager, the working folder of an isolated
 * workspace. None of them can be sealed, because another program has to open them as
 * ordinary files, so none of them is kept under the data folder, where everything else is
 * sealed.
 *
 * - Small files (`scratch`) go to a folder held in memory where the system has one for this
 *   user (Linux: the tmpfs at `$XDG_RUNTIME_DIR`) and never reach the disk there. Elsewhere
 *   they go to the user's cache folder, on disk, and are deleted as soon as they are read.
 * - Workspaces can be large, so they always go to the user's cache folder.
 *
 * Each running instance has a folder of its own in both places, named after its process, so
 * one instance never clears what another is using. What a crash left behind is removed by the
 * next instance that starts on the same data folder.
 */

/** Overrides where the small transient files go (a folder; this user's, not shared). */
export const RUNTIME_DIR_ENV = "ASTRA_NAVI_RUNTIME_DIR";
/** Overrides the user's cache folder for her (a folder; this user's, not shared). */
export const CACHE_DIR_ENV = "ASTRA_NAVI_CACHE_DIR";

/** Names an older version kept under the data folder for what now lives outside it. */
const LEGACY_TRANSIENT_NAMES = [
  "scratch",
  "workspaces",
  "kwin-helper.js",
  "hardware-profile.json",
  "hardware-profile.json.tmp",
] as const;

/**
 * Where what was measured of this machine's hardware is kept between starts: in the user's
 * cache folder, since it is a cache (measured again whenever it is missing) and names the
 * graphics card and how much memory there is, which the data folder must not say readably.
 */
export function hardwareProfileFile(options: TransientDirOptions = {}): string {
  return join(userCacheDir(options), "hardware-profile.json");
}

const INSTANCE_DIR_RE = /^i-(\d+)-[0-9a-f]{8}$/;

export interface TransientDirOptions {
  /** Where the small files go, instead of the system's runtime folder. Wins over the env. */
  runtimeDir?: string | undefined;
  /** The cache folder to use, instead of the user's own. Wins over the env. */
  cacheDir?: string | undefined;
  /** This instance's own tag (8 hex digits), so a restarted instance keeps its paths. */
  instanceId?: string | undefined;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  pid?: number;
  /** For `ramBackedDir` (tests). */
  ram?: RamDirOptions;
  isProcessAlive?: (pid: number) => boolean;
}

export interface TransientDirs {
  /** Small files that exist for a moment. Made (0700) by whoever writes the first one. */
  readonly scratch: string;
  /** True when `scratch` is held in memory and never reaches the disk (short of swap). */
  readonly scratchInMemory: boolean;
  /** The working folders of isolated workspaces: on disk, outside the data folder. */
  readonly workspaces: string;
  /** Removes everything this instance put in either place. */
  release(): Promise<void>;
  /** As `release`, at once: for a process that is exiting and cannot wait (`"exit"`). */
  releaseSync(): void;
}

/** The transient place could not be used: nothing is written, and never to the data folder. */
export class TransientDirRefusedError extends Error {
  readonly code = "TRANSIENT_DIR_REFUSED" as const;
  constructor(message: string) {
    super(message);
    this.name = "TransientDirRefusedError";
  }
}

function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

/**
 * This user's cache folder for her: `$XDG_CACHE_HOME/astra-navi` or `~/.cache/astra-navi`
 * on Linux, `~/Library/Caches/astra-navi` on macOS, `%LOCALAPPDATA%\astra-navi\Cache` on
 * Windows. It lies in the user's own home, so no other account can put anything there.
 */
export function userCacheDir(options: TransientDirOptions = {}): string {
  const env = options.env ?? process.env;
  const explicit = trimmed(options.cacheDir) ?? trimmed(env[CACHE_DIR_ENV]);
  if (explicit) {
    if (!isAbsolute(explicit)) {
      throw new TransientDirRefusedError(`${CACHE_DIR_ENV} must be an absolute path.`);
    }
    return resolve(explicit);
  }
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  if (platform === "win32") {
    const local = trimmed(env["LOCALAPPDATA"]);
    return join(
      local && isAbsolute(local) ? local : join(home, "AppData", "Local"),
      "astra-navi",
      "Cache",
    );
  }
  if (platform === "darwin") return join(home, "Library", "Caches", "astra-navi");
  const xdg = trimmed(env["XDG_CACHE_HOME"]);
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".cache"), "astra-navi");
}

/** More links than this on one path is a loop: the system refuses it too. */
const MAX_LINKS_FOLLOWED = 40;

function pathParts(path: string): string[] {
  return path.split(process.platform === "win32" ? /[\\/]+/ : /\/+/).filter(Boolean);
}

/**
 * Where `path` leads, worked out one name at a time as the system does: a link is followed
 * where it stands, so a `..` after it leaves the folder the link points to, not the one it
 * sits in. Names that do not exist yet are taken as written (they hold no link).
 */
async function physicalPath(path: string): Promise<string> {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  const { root } = parse(absolute);
  const pending = pathParts(absolute.slice(root.length));
  let current = root;
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift() ?? "";
    if (part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    const info = await lstat(next).catch(() => null);
    if (!info?.isSymbolicLink()) {
      current = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS_FOLLOWED) return resolve(absolute);
    const target = await readlink(next);
    if (isAbsolute(target)) {
      const parsed = parse(target);
      current = parsed.root;
      pending.unshift(...pathParts(target.slice(parsed.root.length)));
    } else {
      pending.unshift(...pathParts(target));
    }
  }
  return current;
}

function isInsideOrSame(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/**
 * True when the deepest folder on `target`'s way that exists, or any folder above it, is the
 * data folder itself: the same device and inode, however its name is spelled. A file system
 * that ignores case (or a second name for the same folder) gets no way past the text.
 */
async function reachesDataDirByIdentity(target: string, dataDir: string): Promise<boolean> {
  const data = await stat(dataDir, { bigint: true }).catch(() => null);
  // No data folder yet, or a system that gives folders no identity: the text decides.
  if (!data || data.ino === 0n) return false;
  let at = target;
  for (;;) {
    const info = await stat(at, { bigint: true }).catch(() => null);
    if (info && info.dev === data.dev && info.ino === data.ino) return true;
    const parent = dirname(at);
    if (parent === at) return false;
    at = parent;
  }
}

/**
 * True when `path` is the data folder or lies inside it: links followed on both sides where
 * they stand, and what exists compared by device and inode, not only by name.
 */
export async function isInsideDataDir(path: string, dataDir: string): Promise<boolean> {
  const [target, root] = await Promise.all([physicalPath(path), physicalPath(dataDir)]);
  if (isInsideOrSame(target, root) || isInsideOrSame(resolve(path), resolve(dataDir))) {
    return true;
  }
  return reachesDataDirByIdentity(target, dataDir);
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // No such process is the only answer that means it is gone.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * A folder that exists must be a real folder of this user's: a link, a file, or a folder
 * someone else owns is refused, since what is written there would be theirs to read.
 */
async function assertOwnFolderIfPresent(path: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new TransientDirRefusedError(`"${path}" is not a plain folder.`);
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new TransientDirRefusedError(`"${path}" belongs to another account.`);
  }
}

/** Removes what instances that are gone left in `root`, and `extra` names an older layout used. */
async function sweep(
  root: string,
  ownName: string,
  ownPid: number,
  isAlive: (pid: number) => boolean,
  extra: readonly string[],
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    const match = INSTANCE_DIR_RE.exec(name);
    const stale = match
      ? name === ownName || Number(match[1]) === ownPid || !isAlive(Number(match[1]))
      : extra.includes(name);
    if (stale) await rm(join(root, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A stable short name for a data folder, so each data folder has transient folders of its own. */
function dataDirTag(forDataDir: string): string {
  return createHash("sha256").update(forDataDir).digest("hex").slice(0, 16);
}

/**
 * Works out this instance's transient folders for `forDataDir`, clears what earlier
 * instances that are gone left there, and creates nothing: each folder is made, closed to
 * everyone else, by whoever writes the first file into it.
 *
 * Throws `TransientDirRefusedError` when a place would lie inside the data folder, or is not
 * this user's own folder. The caller then has no transient place at all: it must not fall
 * back to the data folder.
 */
export async function openTransientDirs(
  forDataDir: string,
  options: TransientDirOptions = {},
): Promise<TransientDirs> {
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const instanceId = options.instanceId ?? randomBytes(4).toString("hex");
  if (!/^[0-9a-f]{8}$/.test(instanceId)) {
    throw new TransientDirRefusedError("The instance id must be 8 hex digits.");
  }
  const instance = `i-${pid}-${instanceId}`;
  const tag = dataDirTag(forDataDir);

  const cacheRoot = join(userCacheDir(options), "run", tag);

  let scratchRoot: string;
  let scratchInMemory = false;
  const explicitRuntime = trimmed(options.runtimeDir) ?? trimmed(env[RUNTIME_DIR_ENV]);
  if (explicitRuntime) {
    if (!isAbsolute(explicitRuntime)) {
      throw new TransientDirRefusedError(`${RUNTIME_DIR_ENV} must be an absolute path.`);
    }
    scratchRoot = join(resolve(explicitRuntime), tag);
  } else {
    // `ramBackedDir` answers "<runtime>/astra-navi/<tag>/<purpose>": its parent is the root.
    const inRam = await ramBackedDir(forDataDir, "x", {
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.env ? { runtimeDir: options.env["XDG_RUNTIME_DIR"] } : {}),
      ...options.ram,
    });
    if (inRam) {
      scratchRoot = dirname(inRam);
      scratchInMemory = true;
    } else {
      scratchRoot = cacheRoot;
    }
  }

  for (const root of new Set([scratchRoot, cacheRoot])) {
    if (await isInsideDataDir(root, forDataDir)) {
      throw new TransientDirRefusedError(
        `"${root}" lies inside the data folder "${forDataDir}". Transient files are never kept there; set ${RUNTIME_DIR_ENV} and ${CACHE_DIR_ENV} to folders outside it.`,
      );
    }
    await assertOwnFolderIfPresent(root);
    // "sight" is where an older version kept screen pictures, directly under the root.
    await sweep(root, instance, pid, isAlive, ["sight"]);
  }

  const scratchHome = join(scratchRoot, instance);
  const cacheHome = join(cacheRoot, instance);
  return {
    scratch: join(scratchHome, "scratch"),
    scratchInMemory,
    workspaces: join(cacheHome, "workspaces"),
    release: async () => {
      for (const home of new Set([scratchHome, cacheHome])) {
        await rm(home, { recursive: true, force: true }).catch(() => undefined);
      }
      // The data folder's own folder goes too once no instance has anything in it.
      for (const root of new Set([scratchRoot, cacheRoot])) {
        await rmdir(root).catch(() => undefined);
      }
    },
    releaseSync: () => {
      for (const home of new Set([scratchHome, cacheHome])) {
        try {
          rmSync(home, { recursive: true, force: true });
        } catch {
          // In use or gone: the next instance on this data folder clears it.
        }
      }
      for (const root of new Set([scratchRoot, cacheRoot])) {
        try {
          rmdirSync(root);
        } catch {
          // Another instance still has something there.
        }
      }
    },
  };
}

/**
 * Removes the transient folders an older version kept under the data folder (`scratch/`,
 * `workspaces/`, the window-manager helper script, the cached hardware measurement). They
 * only ever held files of the moment or what is measured again, so nothing is moved: what
 * is still there was left by a crash or an older version. Returns what was removed.
 */
export async function removeLegacyTransientFolders(dataDir: string): Promise<string[]> {
  const removed: string[] = [];
  for (const name of LEGACY_TRANSIENT_NAMES) {
    const target = join(dataDir, name);
    try {
      // A link is removed itself, never followed: `rm` does not follow links.
      await lstat(target);
    } catch {
      continue;
    }
    try {
      await rm(target, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Still in use (an older instance is running); the next start tries again.
    }
  }
  return removed;
}
