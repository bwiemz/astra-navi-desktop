import { createHash, randomBytes } from "node:crypto";
import { statfsSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, rm, rmdir, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

/** `f_type` of a tmpfs and a ramfs on Linux (see statfs(2)): file systems held in memory. */
const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;

export interface RamDirOptions {
  /** Defaults to `$XDG_RUNTIME_DIR`. */
  runtimeDir?: string | undefined;
  platform?: NodeJS.Platform;
  statfsImpl?: (path: string) => Promise<{ type: number }>;
}

function tagFor(forDataDir: string): string {
  return createHash("sha256").update(forDataDir).digest("hex").slice(0, 16);
}

/**
 * A private folder held in memory, for files that must never reach the disk (a picture of
 * the screen while it is read), or null when there is none. On Linux that is a folder under
 * `$XDG_RUNTIME_DIR`, the per-user tmpfs systemd sets up, used only when it is in memory,
 * owned by this user and closed to everyone else. Each data folder gets its own folder in
 * it, so two instances never clear each other's.
 */
export async function ramBackedDir(
  forDataDir: string,
  purpose: string,
  options: RamDirOptions = {},
): Promise<string | null> {
  if ((options.platform ?? process.platform) !== "linux") return null;
  const base = "runtimeDir" in options ? options.runtimeDir : process.env["XDG_RUNTIME_DIR"];
  if (!base || !isAbsolute(base)) return null;
  try {
    const info = await stat(base);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) return null;
    const { type } = await (options.statfsImpl ?? statfs)(base);
    if (type !== TMPFS_MAGIC && type !== RAMFS_MAGIC) return null;
  } catch {
    return null;
  }
  return join(base, "astra-navi", tagFor(forDataDir), purpose);
}

export interface PrivateRuntimeDirOptions {
  /** Defaults to `$XDG_RUNTIME_DIR`. */
  runtimeDir?: string | undefined;
  /** Defaults to the system's folder for temporary files. */
  tmpDir?: string;
  platform?: NodeJS.Platform;
  statfsSyncImpl?: (path: string) => { type: number };
}

/** Where short-lived private files of one data folder go, outside that data folder. */
export interface PrivateRuntimeDir {
  /** The folder itself: `<root>/<a tag of the data folder>/<purpose>`. */
  path: string;
  /** The first folder of hers on the way there, in a place other programs may share. */
  root: string;
  /** True when it is held in memory and never reaches the disk. */
  ramBacked: boolean;
}

/** The same test as `ramBackedDir`, for callers that cannot wait (a path worked out in a constructor). */
function ramBaseSync(options: PrivateRuntimeDirOptions): string | null {
  if ((options.platform ?? process.platform) !== "linux") return null;
  const base = "runtimeDir" in options ? options.runtimeDir : process.env["XDG_RUNTIME_DIR"];
  if (!base || !isAbsolute(base)) return null;
  try {
    const info = statSync(base);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) return null;
    const { type } = (options.statfsSyncImpl ?? statfsSync)(base);
    if (type !== TMPFS_MAGIC && type !== RAMFS_MAGIC) return null;
  } catch {
    return null;
  }
  return base;
}

/**
 * The folder for one data folder's short-lived private files that must not be kept in the
 * data folder itself: the daemon's session token, and her SSH key for the moment `ssh` reads
 * it. Never under the data folder.
 *
 * - Linux with a per-user tmpfs (`$XDG_RUNTIME_DIR`): there, in memory, as `ramBackedDir`.
 * - Anywhere else (macOS, Windows, a Linux session without that folder): under the system's
 *   folder for temporary files, in a folder of this user's own. That is on disk; `ramBacked`
 *   says which.
 *
 * Nothing is created here: `ensurePrivateRuntimeDir` does that, and checks it.
 */
export function privateRuntimeDirSync(
  forDataDir: string,
  purpose: string,
  options: PrivateRuntimeDirOptions = {},
): PrivateRuntimeDir {
  const tag = tagFor(forDataDir);
  const ram = ramBaseSync(options);
  if (ram !== null) {
    const root = join(ram, "astra-navi");
    return { path: join(root, tag, purpose), root, ramBacked: true };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const root = join(
    options.tmpDir ?? tmpdir(),
    uid === null ? "astra-navi-runtime" : `astra-navi-runtime-${uid}`,
  );
  return { path: join(root, tag, purpose), root, ramBacked: false };
}

/** Throws unless `dir` is a real folder of this user's that nobody else can enter. */
async function assertPrivateFolder(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Refused "${dir}": it is not a folder of her own.`);
  }
  if (typeof process.getuid !== "function") return;
  if (info.uid !== process.getuid()) {
    throw new Error(`Refused "${dir}": it belongs to another user.`);
  }
  if ((info.mode & 0o077) !== 0) {
    await chmod(dir, 0o700);
    if (((await lstat(dir)).mode & 0o077) !== 0) {
      throw new Error(`Refused "${dir}": others can read it.`);
    }
  }
}

/** Every folder from `where.root` down to `where.path`, outermost first. */
function foldersOf(where: PrivateRuntimeDir): string[] {
  const chain: string[] = [];
  let dir = where.path;
  for (;;) {
    chain.unshift(dir);
    const parent = dirname(dir);
    if (dir === where.root || parent === dir) break;
    dir = parent;
  }
  if (chain[0] !== where.root) {
    throw new Error(`Refused "${where.path}": it is not inside "${where.root}".`);
  }
  return chain;
}

/**
 * Makes the folder (owner only) and checks every folder of hers on the way to it: a link,
 * or a folder another user made first in a shared temporary folder, is refused before
 * anything is written there.
 */
export async function ensurePrivateRuntimeDir(where: PrivateRuntimeDir): Promise<string> {
  const chain = foldersOf(where);
  await mkdir(where.path, { recursive: true, mode: 0o700 });
  for (const dir of chain) await assertPrivateFolder(dir);
  return where.path;
}

/**
 * Removes the folder if it is empty, and the data folder's own folder above it if that is.
 * In memory, under the user's own runtime folder, her first folder goes too when nothing is
 * left in it. In a temporary folder other users share it is kept: there, the name stays hers
 * so that nobody else can take it between two runs.
 */
export async function tidyPrivateRuntimeDir(where: PrivateRuntimeDir): Promise<void> {
  await rmdir(where.path).catch(() => undefined);
  if (dirname(where.path) !== where.root) {
    await rmdir(dirname(where.path)).catch(() => undefined);
  }
  if (where.ramBacked) await rmdir(where.root).catch(() => undefined);
}

/**
 * Runs `work` with a new private folder of its own inside `where`, and removes that folder
 * and everything in it when `work` ends, however it ends.
 */
export async function withPrivateScratch<T>(
  where: PrivateRuntimeDir,
  work: (dir: string) => Promise<T>,
): Promise<T> {
  const parent = await ensurePrivateRuntimeDir(where);
  const dir = join(parent, randomBytes(8).toString("hex"));
  // Recursive: another call ending just now may have tidied the (checked, private) parent away.
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await tidyPrivateRuntimeDir(where);
  }
}
