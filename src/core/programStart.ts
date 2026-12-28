import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { enableCompileCache, flushCompileCache, getCompileCacheDir } from "node:module";
import { dirname, join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { userCacheDir, type TransientDirOptions } from "./transientDirs.ts";

/**
 * What her programs (the desktop app's main process, and the `astra` command with her daemon) do
 * before any of their own code loads: `src/entry/*` call this and only then import the program.
 * Keep what this file imports small, since all of it is compiled without the cache it opens.
 */

/** Longer than a start takes, also on a slow computer. */
const STARTED_AFTER_MS = 10_000;

let folderInUse: string | null = null;

/** The folder this process keeps compiled code in, or null: for the code of her pages, too. */
export function compiledCodeFolder(): string | null {
  return folderInUse;
}

export interface ProgramStartOptions extends TransientDirOptions {
  /** The program about to be imported: which build it is decides where its code is kept. */
  program: string;
  startedAfterMs?: number;
}

/**
 * Sets this process up for loading her program: with a small young heap while it does, and with
 * the code compiled at an earlier start (`reuseCompiledCode`), whose folder it returns.
 *
 * Loading makes V8 grow the part of the heap that new objects start in from 1 MB to 16 MB, three
 * times over, and that memory stays taken long after; what a start makes mostly lives on anyway,
 * so the room gains it nothing. Only while it starts: later on, work on much data at once
 * (reading 10 MB of records, say) takes two to three times the processor time in a small one, so
 * V8 may then grow it as it sees fit. V8 reads the flag each time it would grow; 2 is its own
 * default.
 */
export function prepareProgramStart(options: ProgramStartOptions): string | null {
  setFlagsFromString("--semi-space-growth-factor=1");
  folderInUse = reuseCompiledCode(options);
  setTimeout(() => {
    // Node also writes it when the process ends by itself, which a daemon that is stopped may not.
    // Written first: V8 takes compiled code back only under the flags it was written under.
    if (folderInUse !== null) flushCompileCache();
    setFlagsFromString("--semi-space-growth-factor=2");
  }, options.startedAfterMs ?? STARTED_AFTER_MS).unref();
  return folderInUse;
}

/**
 * Where compiled code is kept, under the user's cache folder for her. It is run as it is found,
 * so the permission rules (`pathRiskRules.ts`) know this name wherever the folder is: her tools
 * never write there unasked.
 */
export const COMPILED_CODE_DIR = "astra-navi-compiled-code";

/** Compiled code of this many other builds is kept (an older version still running, say). */
const OTHER_BUILDS_KEPT = 2;

/**
 * Keeps the compiled form of her code between starts, so that it is not compiled again every
 * time. Returns the folder in use, or null when there is none: nothing depends on it, so whatever
 * stands in the way only makes a start slower.
 *
 * What is in the folder is run in place of the source, unchecked. So it is used only when it is
 * this user's own and no other account can reach into it, and never by a packaged app: that runs
 * only the code sealed in its `app.asar`, which is checked as it is read.
 *
 * Node keeps apart what different versions of Node, V8 and its flags made, and drops an entry
 * whose source has changed.
 */
function reuseCompiledCode(options: ProgramStartOptions): string | null {
  try {
    if (/\.asar(?:\.unpacked)?(?:[\\/]|$)/i.test(options.program)) return null;
    // Set up from outside (NODE_COMPILE_CACHE): that folder is not hers to look after.
    if (getCompileCacheDir() !== undefined) return null;
    const cacheRoot = userCacheDir(options);
    const builds = join(cacheRoot, COMPILED_CODE_DIR);
    const folder = join(builds, buildId(options.program));
    // Whoever can write to the folder around it could put another in its place.
    if (!isOwnFolder(cacheRoot, 0o022) || !isOwnFolder(builds, 0o077)) return null;
    const firstStart = lstatSync(folder, { throwIfNoEntry: false }) === undefined;
    if (!isOwnFolder(folder, 0o077)) return null;
    if (firstStart) forgetOldBuilds(builds, folder);
    // Its age says when this build last started, which is what `forgetOldBuilds` goes by.
    const now = new Date();
    utimesSync(folder, now, now);
    return enableCompileCache(folder).directory === undefined ? null : folder;
  } catch {
    return null;
  }
}

/** One build of her program: file names inside it change with every build, so each has a folder. */
function buildId(program: string): string {
  const { size, mtimeMs } = statSync(program);
  return createHash("sha256")
    .update(`${program}\0${size}\0${mtimeMs}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Whether `path` is a real folder (no link) of this user's with none of the `refused` permission
 * bits, making it when it is missing and the folder it goes into is this user's. Windows has
 * neither: there the user's own profile folder keeps other accounts out.
 */
function isOwnFolder(path: string, refused: number): boolean {
  const uid = process.getuid?.();
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    let parent = dirname(path);
    while (lstatSync(parent, { throwIfNoEntry: false }) === undefined) parent = dirname(parent);
    // `sudo astra` keeps the user's home: root must leave nothing of its own in there.
    if (uid !== undefined && statSync(parent).uid !== uid) return false;
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  const info = lstatSync(path);
  if (!info.isDirectory()) return false;
  return uid === undefined || (info.uid === uid && (info.mode & refused) === 0);
}

function forgetOldBuilds(builds: string, current: string): void {
  const others = readdirSync(builds, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name))
    .map((entry) => join(builds, entry.name))
    .filter((folder) => folder !== current)
    .map((folder) => ({ folder, at: statSync(folder).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { folder } of others.slice(OTHER_BUILDS_KEPT)) {
    rmSync(folder, { recursive: true, force: true });
  }
}
