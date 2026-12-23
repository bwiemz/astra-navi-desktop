import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, rmdirSync, rmSync } from "node:fs";
import { lstat, mkdir, readdir, readlink, rename, rm, rmdir, stat, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from "node:path";
import { openNoFollow } from "./noFollowOpen.ts";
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
 * one instance never clears what another is using, and touches it while it runs. What a crash
 * left behind is removed, once it has gone untouched for a while, by an instance running on
 * the same data folder, a couple of minutes after it starts and from then on; what an
 * instance itself left before a restart under the same name, as soon as it starts again.
 */

/** Overrides where the small transient files go (a folder; this user's, not shared). */
export const RUNTIME_DIR_ENV = "ASTRA_NAVI_RUNTIME_DIR";
/** Overrides the user's cache folder for her (a folder; this user's, not shared). */
export const CACHE_DIR_ENV = "ASTRA_NAVI_CACHE_DIR";

/**
 * Where what was measured of this machine's hardware is kept between starts: in the user's
 * cache folder, since it is a cache (measured again whenever it is missing) and names the
 * graphics card and how much memory there is, which the data folder must not say readably.
 */
export function hardwareProfileFile(options: TransientDirOptions = {}): string {
  return join(userCacheDir(options), "hardware-profile.json");
}

const INSTANCE_DIR_RE = /^i-(\d+)-[0-9a-f]{8}$/;
/**
 * A running instance touches its own folders this often, and clears then what instances that
 * are gone left. The touch is what tells another instance it is alive: asking the system about
 * its process does not, since one in another PID namespace (a sandboxed app beside a host CLI
 * that shares the runtime folder) looks gone, and a second instance in the same process has
 * the same process id.
 *
 * Another instance's folders are only ever judged on a beat that follows another on time
 * (`beat` in `openTransientDirs`): never at a start, nor in the first beats after the machine
 * slept, when every live instance's folders look untouched until its own next beat.
 */
const TRANSIENT_HEARTBEAT_MS = 60_000;
/** Untouched this long, an instance's folders are a crash's if its process looks gone or is ours. */
const TRANSIENT_STALE_MS = 10 * 60_000;
/** Untouched this long, they are a crash's whatever process has that id now (ids are reused). */
const TRANSIENT_FORGOTTEN_MS = 24 * 60 * 60_000;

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
  /** How often this instance touches its folders and clears a crash's (tests). */
  heartbeatMs?: number;
  /** The clock those folders' ages are told by (tests). */
  now?: () => number;
}

export interface TransientDirs {
  /** Small files that exist for a moment. Made (0700) by whoever writes the first one. */
  readonly scratch: string;
  /** True when `scratch` is held in memory and never reaches the disk (short of swap). */
  readonly scratchInMemory: boolean;
  /** The working folders of isolated workspaces: on disk, outside the data folder. */
  readonly workspaces: string;
  /**
   * Persistent staging folder for unmerged isolated mission git worktrees: on disk, outside the
   * data folder, and preserved across normal restarts so pending worker results stay reviewable.
   */
  readonly worktrees: string;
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
  // That system's path rules, not this one's: the same as the host's in use, and a Windows
  // folder asked for elsewhere is still spelled as Windows spells it.
  const path = platform === "win32" ? win32 : posix;
  if (platform === "win32") {
    const local = trimmed(env["LOCALAPPDATA"]);
    return path.join(
      local && path.isAbsolute(local) ? local : path.join(home, "AppData", "Local"),
      "astra-navi",
      "Cache",
    );
  }
  if (platform === "darwin") return path.join(home, "Library", "Caches", "astra-navi");
  const xdg = trimmed(env["XDG_CACHE_HOME"]);
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, ".cache"), "astra-navi");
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

/**
 * Removes from `root` what `extra` names (an older layout's), this instance's own name with
 * `own.clear` (at its opening: what is there then is what it left before a restart), and with
 * `own.others` what other instances that are gone left. Another instance's folder is taken for
 * gone only once nothing has touched it for a while (a live one touches its folders,
 * `TRANSIENT_HEARTBEAT_MS`), and then only when its process looks gone or is this one; or,
 * whatever its process, once it has been untouched for a long time.
 */
async function sweep(
  root: string,
  own: { name: string; pid: number; clear: boolean; others: boolean },
  isAlive: (pid: number) => boolean,
  extra: readonly string[],
  now: () => number,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    const match = INSTANCE_DIR_RE.exec(name);
    let stale: boolean;
    if (!match) {
      stale = extra.includes(name);
    } else if (name === own.name) {
      stale = own.clear;
    } else if (!own.others) {
      continue;
    } else {
      const info = await lstat(join(root, name)).catch(() => null);
      if (!info) continue;
      const idle = now() - info.mtimeMs;
      const pid = Number(match[1]);
      stale =
        idle > TRANSIENT_FORGOTTEN_MS ||
        (idle > TRANSIENT_STALE_MS && (pid === own.pid || !isAlive(pid)));
    }
    if (stale) await rm(join(root, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A stable short name for a data folder, so each data folder has transient folders of its own. */
function dataDirTag(forDataDir: string): string {
  return createHash("sha256").update(forDataDir).digest("hex").slice(0, 16);
}

/**
 * Works out this instance's transient folders for `forDataDir`, clears what this instance
 * left there before a restart (and an older layout's folders), and creates nothing: each
 * folder is made, closed to everyone else, by whoever writes the first file into it. While it
 * runs (until `release`), it touches its folders and clears what other instances that are
 * gone left (`TRANSIENT_HEARTBEAT_MS`).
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
  const clock = options.now ?? ((): number => Date.now());
  const instanceId = options.instanceId ?? randomBytes(4).toString("hex");
  if (!/^[0-9a-f]{8}$/.test(instanceId)) {
    throw new TransientDirRefusedError("The instance id must be 8 hex digits.");
  }
  const instance = `i-${pid}-${instanceId}`;
  const tag = dataDirTag(forDataDir);

  const cacheRoot = join(userCacheDir(options), "run", tag);
  const worktreesRoot = join(userCacheDir(options), "worktrees", tag);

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
    // "sight" is where an older version kept screen pictures, directly under the root. Other
    // instances' folders are not judged now: the machine may have just woken, and a live
    // instance's folders look untouched until its next beat.
    const own = { name: instance, pid, clear: true, others: false };
    await sweep(root, own, isAlive, ["sight"], clock);
  }

  if (await isInsideDataDir(worktreesRoot, forDataDir)) {
    throw new TransientDirRefusedError(
      `"${worktreesRoot}" lies inside the data folder "${forDataDir}". Isolated worktrees are never kept there; set ${CACHE_DIR_ENV} to a folder outside it.`,
    );
  }
  await assertOwnFolderIfPresent(worktreesRoot);

  const scratchHome = join(scratchRoot, instance);
  const cacheHome = join(cacheRoot, instance);
  // While it runs, this instance touches its folders, so no other instance takes them for a
  // crash's, and clears what instances that are gone left.
  const heartbeatMs = options.heartbeatMs ?? TRANSIENT_HEARTBEAT_MS;
  let lastBeat = clock();
  let onTimeBeats = 0;
  let beating = false;
  const beat = async (): Promise<void> => {
    const now = clock();
    // A beat a whole beat late (the machine slept, say) starts the count again: every live
    // instance's folders may look untouched until its own next beat.
    const onTime = now - lastBeat <= heartbeatMs + Math.max(heartbeatMs, 1000);
    lastBeat = now;
    onTimeBeats = onTime ? onTimeBeats + 1 : 0;
    const touched = new Date(now);
    for (const home of new Set([scratchHome, cacheHome])) {
      await utimes(home, touched, touched).catch(() => undefined);
    }
    // Two beats on time in a row (or since it opened): every live instance has had a whole
    // beat, awake, to touch its folders since this one last could not tell.
    if (onTimeBeats < 2) return;
    const own = { name: instance, pid, clear: false, others: true };
    for (const root of new Set([scratchRoot, cacheRoot])) {
      await sweep(root, own, isAlive, [], clock);
    }
  };
  const heartbeat = setInterval(() => {
    if (beating) return;
    beating = true;
    void beat().finally(() => {
      beating = false;
    });
  }, heartbeatMs);
  heartbeat.unref();
  return {
    scratch: join(scratchHome, "scratch"),
    scratchInMemory,
    workspaces: join(cacheHome, "workspaces"),
    worktrees: worktreesRoot,
    release: async () => {
      clearInterval(heartbeat);
      for (const home of new Set([scratchHome, cacheHome])) {
        await rm(home, { recursive: true, force: true }).catch(() => undefined);
      }
      // The data folder's own folder goes too once no instance has anything in it.
      // `worktreesRoot` is only removed if empty, preserving pending unmerged worker worktrees.
      for (const root of new Set([scratchRoot, cacheRoot, worktreesRoot])) {
        await rmdir(root).catch(() => undefined);
      }
    },
    releaseSync: () => {
      clearInterval(heartbeat);
      for (const home of new Set([scratchHome, cacheHome])) {
        try {
          rmSync(home, { recursive: true, force: true });
        } catch {
          // In use or gone: the next instance on this data folder clears it.
        }
      }
      for (const root of new Set([scratchRoot, cacheRoot, worktreesRoot])) {
        try {
          rmdirSync(root);
        } catch {
          // Another instance or pending worktree still has something there.
        }
      }
    },
  };
}

/**
 * Why something found under one of an older version's names in the data folder was left
 * exactly where it is. A code from this fixed set; the sentence is made when it is shown.
 *
 * - `link`: a link. Not followed, not removed.
 * - `not-recognised`: nothing shows it is this program's own (its name, its format or its
 *   shape is not one this program makes), so it may be the user's.
 * - `move-failed`: this program's own, holding something that may be wanted, which could not
 *   be moved out (another disk, or the place it would go is taken); kept rather than deleted.
 * - `no-place-outside`: where it would be moved to lies inside the data folder itself.
 * - `unreadable`: this program's own, holding something that may be wanted, which could not
 *   be read (`code` says why); kept rather than deleted, and never read again.
 */
export type LeftBehindReason =
  "link" | "not-recognised" | "move-failed" | "no-place-outside" | "unreadable";

/** One thing left where it was: its path relative to the data folder, and why. */
export interface LeftBehind {
  path: string;
  why: LeftBehindReason;
  /** For `unreadable`: the system's error code (`EISDIR`, `EACCES`, ...), never its message. */
  code?: string;
}

export interface LegacyCleanup {
  /** Paths, relative to the data folder, removed: this program's own, needed by nobody. */
  removed: string[];
  /** This program's own folders moved out of the data folder: from (relative), to (absolute). */
  moved: { from: string; to: string }[];
  /** Everything else found under those names, left exactly where it is. */
  left: LeftBehind[];
}

/**
 * What an older version put in `<data>/scratch`, and in `scratch/sight`: scripts it handed
 * the window manager, and pictures of the screen while they were read.
 */
const SCRATCH_FILE_RE =
  /^(?:ai-chan-task-aichan[0-9a-f]{16}\.js|ai-chan-watch\.js|(?:screen|front|find|som-screen|som-ann|ground-screen)-[0-9a-f]{12}\.png)$/;
/** A workspace id as her program accepts one (`WORKSPACE_ID_RE` in isolatedWorkspace.ts). */
const WORKSPACE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
/** The folders she made in a workspace's working folder for the program run in it. */
const WORKSPACE_FOLDERS: ReadonlySet<string> = new Set(["config", "data", "work"]);
/** The pictures she took of a workspace's screen, beside those folders. */
const WORKSPACE_PICTURE_RE = /^(?:frame|spectacle)-[0-9a-f]{8}\.png$/;
/** More entries than this under one workspace and it is taken to hold work, unwalked. */
const MAX_WORKSPACE_ENTRIES = 10_000;

/** A plain file's bytes, read without following a link, or null (not one, or too large). */
async function readOwnCandidate(path: string, maxBytes: number): Promise<Buffer | null> {
  const listed = await lstat(path).catch(() => null);
  if (!listed?.isFile() || listed.size > maxBytes) return null;
  const handle = await openNoFollow(path, fsConstants.O_RDONLY).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    return await handle.readFile();
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The script she gave KWin to keep her window in its corner (`helperScript` in kwin.ts). */
function isOwnKwinHelper(bytes: Buffer): boolean {
  const text = bytes.toString("utf8");
  return (
    /^\s*var APP_ID = "[^"\n]*";\s*\nvar TITLE = /.test(text) &&
    text.includes("function isCompanion(w)")
  );
}

/** What she measured of the hardware, as `hardwareTuner.ts` writes it (now and before). */
function isOwnHardwareProfile(bytes: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    const profile = record["profile"];
    if (typeof profile === "object" && profile !== null) {
      return typeof (profile as Record<string, unknown>)["totalVramBytes"] === "number";
    }
    return typeof record["totalVramBytes"] === "number";
  } catch {
    return false;
  }
}

/**
 * The temporary file that measurement was written through: its own, or one cut short (empty,
 * or the start of a JSON object).
 */
function isOwnHardwareProfileTemp(bytes: Buffer): boolean {
  const text = bytes.toString("utf8").trim();
  return text === "" || text.startsWith("{");
}

/**
 * True when a workspace's working folder holds a file someone wrote (beside the pictures she
 * took of its screen): the program run in it may have kept work there that is nowhere else.
 */
async function holdsWork(folder: string): Promise<boolean> {
  let seen = 0;
  const walk = async (dir: string, top: boolean): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      seen += 1;
      if (seen > MAX_WORKSPACE_ENTRIES) return true;
      if (entry.isDirectory()) {
        if (await walk(join(dir, entry.name), false)) return true;
      } else if (entry.isFile() && !(top && WORKSPACE_PICTURE_RE.test(entry.name))) {
        return true;
      }
      // A link or a socket holds nothing of anyone's.
    }
    return false;
  };
  return walk(folder, true);
}

/** True for a working folder shaped as she makes one: her folders and her pictures, no more. */
async function isOwnWorkspaceFolder(folder: string, name: string): Promise<boolean> {
  if (!WORKSPACE_NAME_RE.test(name)) return false;
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.every(
    (entry) =>
      (entry.isDirectory() && WORKSPACE_FOLDERS.has(entry.name)) ||
      (entry.isFile() && WORKSPACE_PICTURE_RE.test(entry.name)),
  );
}

/** A free name for `name` in `parent`: itself, else with `.from-data-folder` (and a number). */
async function freeName(parent: string, name: string): Promise<string | null> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate =
      attempt === 0 ? name : `${name}.from-data-folder${attempt === 1 ? "" : `-${attempt}`}`;
    if (!(await lstat(join(parent, candidate)).catch(() => null))) return join(parent, candidate);
  }
  return null;
}

export interface LegacyCleanupOptions {
  /** The user's cache folder for her, where a workspace holding work is moved to. */
  cacheDir?: string | undefined;
}

/**
 * Clears what an older version kept under the data folder for what now lives outside it:
 * `scratch/` (scripts for the window manager, pictures of the screen), `workspaces/` (the
 * working folders of isolated workspaces), the window-manager helper script, and the cached
 * hardware measurement. It runs before her key is asked for, in a data folder the user may
 * also keep other things in, so it touches only what is recognisably this program's own:
 *
 * - in `scratch/` and `scratch/sight/`, plain files with her own names (`SCRATCH_FILE_RE`);
 * - in `workspaces/`, a folder with a workspace id's name that holds only the folders and
 *   pictures she makes: removed when nothing was written in it, otherwise moved whole to
 *   `legacy-workspaces/` in the user's cache folder (where workspaces live now), never deleted;
 * - `kwin-helper.js` and `hardware-profile.json(.tmp)` when their contents are hers.
 *
 * Everything else, links included, stays exactly where it is and is named in `left`. Folders
 * of hers that end up empty are removed.
 */
export async function removeLegacyTransientFolders(
  dataDir: string,
  options: LegacyCleanupOptions = {},
): Promise<LegacyCleanup> {
  const result: LegacyCleanup = { removed: [], moved: [], left: [] };
  const leave = (rel: string, why: LeftBehindReason): void => {
    result.left.push({ path: rel.split(sep).join("/"), why });
  };
  const remove = async (rel: string, recursive = false): Promise<void> => {
    try {
      await rm(join(dataDir, rel), { recursive, force: true });
      result.removed.push(rel.split(sep).join("/"));
    } catch {
      // Still in use (an older instance is running); the next start tries again.
    }
  };
  /** The entry's kind without following it: null when there is none. */
  const kindOf = async (rel: string): Promise<"link" | "dir" | "file" | "other" | null> => {
    const info = await lstat(join(dataDir, rel)).catch(() => null);
    if (!info) return null;
    if (info.isSymbolicLink()) return "link";
    return info.isDirectory() ? "dir" : info.isFile() ? "file" : "other";
  };
  /** A folder found under an old name: links and other things are left and named. */
  const folderAt = async (rel: string): Promise<boolean> => {
    const kind = await kindOf(rel);
    if (kind === null) return false;
    if (kind === "dir") return true;
    leave(rel, kind === "link" ? "link" : "not-recognised");
    return false;
  };

  // scratch/ and scratch/sight/: her own scripts and pictures.
  const clearScratch = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(dataDir, rel), { withFileTypes: true })) {
      const child = join(rel, entry.name);
      if (entry.isSymbolicLink()) leave(child, "link");
      else if (entry.isFile() && SCRATCH_FILE_RE.test(entry.name)) await remove(child);
      else if (entry.isDirectory() && rel === "scratch" && entry.name === "sight") {
        await clearScratch(child);
      } else leave(child, "not-recognised");
    }
    await rmdir(join(dataDir, rel)).catch(() => undefined);
  };
  if (await folderAt("scratch")) await clearScratch("scratch").catch(() => undefined);

  // workspaces/: the working folders she made, each one whole.
  if (await folderAt("workspaces")) {
    const entries = await readdir(join(dataDir, "workspaces"), { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      const rel = join("workspaces", entry.name);
      const full = join(dataDir, rel);
      if (entry.isSymbolicLink()) {
        leave(rel, "link");
        continue;
      }
      if (
        !entry.isDirectory() ||
        !(await isOwnWorkspaceFolder(full, entry.name).catch(() => false))
      ) {
        leave(rel, "not-recognised");
        continue;
      }
      if (!(await holdsWork(full).catch(() => true))) {
        await remove(rel, true);
        continue;
      }
      // Work may be in it that is nowhere else: moved out whole, never deleted.
      const parent = join(userCacheDir({ cacheDir: options.cacheDir }), "legacy-workspaces");
      if (await isInsideDataDir(parent, dataDir)) {
        leave(rel, "no-place-outside");
        continue;
      }
      try {
        await mkdir(parent, { recursive: true, mode: 0o700 });
        const target = await freeName(parent, entry.name);
        if (!target) throw new Error("no free name");
        await rename(full, target);
        result.moved.push({ from: rel.split(sep).join("/"), to: target });
      } catch {
        leave(rel, "move-failed");
      }
    }
    await rmdir(join(dataDir, "workspaces")).catch(() => undefined);
  }

  // Single files of hers, known by what is in them.
  const ownFiles: readonly [string, (bytes: Buffer) => boolean][] = [
    ["kwin-helper.js", isOwnKwinHelper],
    ["hardware-profile.json", isOwnHardwareProfile],
    ["hardware-profile.json.tmp", isOwnHardwareProfileTemp],
  ];
  for (const [name, isOwn] of ownFiles) {
    const kind = await kindOf(name);
    if (kind === null) continue;
    if (kind === "link") {
      leave(name, "link");
      continue;
    }
    const bytes = kind === "file" ? await readOwnCandidate(join(dataDir, name), 1024 * 1024) : null;
    if (bytes && isOwn(bytes)) await remove(name);
    else leave(name, "not-recognised");
  }
  return result;
}
