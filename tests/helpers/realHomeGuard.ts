import fs, { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import workerThreads from "node:worker_threads";

/**
 * A test run never looks in the user's real home folder.
 *
 * Every test file is given a temporary home of its own (`tests/helpers/testHome.ts`): `HOME`,
 * `USERPROFILE`, AppData, the XDG folders and the temporary folder all point into it. That
 * alone does not catch code that found the real one some other way (a path worked out before
 * the change, a Windows call that reads the profile rather than the environment, a test that
 * builds the path itself). So loading this file changes Node's own file calls, in this
 * process, so that opening, looking at or writing anything under the real home, the real
 * profile or the real AppData folders fails at once and is written down; the setup fails the
 * test that caused it, naming the path.
 *
 * The checkout the tests run from, its `node_modules` and Node's own install are allowed,
 * wherever they are. Node children load this file through `NODE_OPTIONS=--import` and write
 * what they refused to a file the test reads, as the network guard's children do; so this
 * file imports only what Node ships and uses only syntax Node can strip. A program that is
 * not Node (git, Python, a shell) is not watched.
 */

/** The real home, profile and AppData folders, as a JSON list, captured before any change. */
export const REAL_HOME_ROOTS_ENV = "ASTRA_TEST_REAL_HOME_ROOTS";
/** Folders under those that may be used all the same (the checkout), as a JSON list. */
export const REAL_HOME_ALLOWED_ENV = "ASTRA_TEST_REAL_HOME_ALLOWED";
/**
 * Folders that may be looked at and listed but not read from or written to, as a JSON list:
 * those on the search path (`PATH`), which every program lookup goes through.
 */
export const REAL_HOME_LOOKABLE_ENV = "ASTRA_TEST_REAL_HOME_LOOKABLE";
/** Where children write what they refused, one JSON object a line. */
export const REAL_HOME_LOG_ENV = "ASTRA_TEST_REAL_HOME_LOG";
/** The process that keeps its refusals in memory: the one running the test. */
export const REAL_HOME_OWNER_ENV = "ASTRA_TEST_REAL_HOME_OWNER";
export const REAL_HOME_CODE = "ERR_TEST_REAL_HOME";

export interface RealHomeTouch {
  /** The call, e.g. `fs.readFileSync` or `fs.promises.stat`. */
  call: string;
  path: string;
  /** What it reached: the real home folder, or (on Windows) another machine. */
  reached?: "real home" | "network path";
  stack: string;
  pid: number;
  program: string;
}

interface GuardState {
  touches: RealHomeTouch[];
  roots: string[];
  allowed: string[];
  lookable: string[];
}

const STATE_KEY = Symbol.for("astra-navi.tests.realHomeGuard");
type WithState = typeof globalThis & { [STATE_KEY]?: GuardState };
type AnyFunction = (...args: unknown[]) => unknown;

/** The calls that name a path, and which of their arguments are paths. */
const PATH_ARGUMENTS: Readonly<Record<string, readonly number[]>> = {
  access: [0],
  appendFile: [0],
  chmod: [0],
  chown: [0],
  copyFile: [0, 1],
  cp: [0, 1],
  createReadStream: [0],
  createWriteStream: [0],
  exists: [0],
  lchmod: [0],
  lchown: [0],
  link: [0, 1],
  lstat: [0],
  lutimes: [0],
  mkdir: [0],
  mkdtemp: [0],
  mkdtempDisposable: [0],
  open: [0],
  openAsBlob: [0],
  opendir: [0],
  readdir: [0],
  readFile: [0],
  readlink: [0],
  realpath: [0],
  rename: [0, 1],
  rm: [0],
  rmdir: [0],
  stat: [0],
  statfs: [0],
  // The target is only text kept in the link; the link itself is what is made.
  symlink: [1],
  truncate: [0],
  unlink: [0],
  unwatchFile: [0],
  utimes: [0],
  watch: [0],
  watchFile: [0],
  writeFile: [0],
  // A pattern, or a list of them, and the folder it is read from (`{ cwd }`).
  glob: [0],
};

const RETURN_A_THING = new Set([
  "createReadStream",
  // `fs.promises.glob` and `fs.glob`'s answer is an iterator or a callback of its own kind.
  "glob",
  "createWriteStream",
  "openAsBlob",
  "unwatchFile",
  "watch",
  "watchFile",
]);

const foldCase = process.platform === "win32" || process.platform === "darwin";

function comparable(path: string): string {
  const absolute = resolve(path);
  return foldCase ? absolute.toLowerCase() : absolute;
}

function within(path: string, folder: string): boolean {
  if (path === folder) return true;
  // The separator of the system this runs on, also while a test stands in another one.
  const joiner = folder.endsWith(sep) ? "" : sep;
  return path.startsWith(`${folder}${joiner}`);
}

/** Every path an argument names: a string, a Buffer, a file URL, or a list of them. */
function pathsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => pathsOf(item));
  const one = pathOf(value);
  return one === null ? [] : [one];
}

function pathOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof URL) {
    if (value.protocol !== "file:") return null;
    try {
      return fileURLToPath(value);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Calls that only ask what a name is (not what a folder holds or a file says). They are
 * allowed on the folders above an allowed one: a checkout in the home folder is reached
 * through it, and following links to a file in the checkout looks at each folder on the way.
 * So is a name an allowed folder's name starts with: the rules judging a command that names
 * a file in a checkout whose path holds a space look up the part before the space. And so are
 * the folders on the way to a folder on the search path, which following links to a program
 * there asks about (on Windows those are often in the home folder: `.cargo\bin`).
 */
const ONLY_ASKS_WHAT_IT_IS = new Set(["access", "exists", "lstat", "readlink", "realpath", "stat"]);
/** The names that make a folder one of git's own, asked of each folder on a path's way. */
const GIT_FOLDER_PARTS = new Set([".git", "head", "objects", "refs", "commondir", "gitdir"]);
/** Calls that look at a folder on the search path for a program, and read nothing in it. */
const LOOKS_FOR_A_PROGRAM = new Set([...ONLY_ASKS_WHAT_IT_IS, "readdir", "opendir"]);

/** The real-home path a call names and is not allowed, or null. */
/**
 * On Windows, any lookup of a network path (`\\host\share`, `//host/share`, `\\?\UNC\…`,
 * `\??\…`) reaches that machine through the system's own redirector, which offers it the
 * account's sign-in; a single-label name goes out as an LLMNR/NetBIOS broadcast. The network
 * guard cannot see that traffic (the kernel makes it), so it is stopped here: no test may
 * look one up. Local pipes (`\\.\pipe\…`) are this machine's and are not file lookups.
 */
const isWindows = process.platform === "win32";
export function isNetworkName(path: string): boolean {
  const slashed = path.replace(/\\/g, "/");
  if (!/^\/\//.test(slashed) && !/^\/\?\?\//.test(slashed)) return false;
  // A local pipe only as Windows will read it: `\\.\pipe\..\UNC\host` is not one.
  const tidied = win32.normalize(path).replace(/\\/g, "/");
  return !(/^\/\/\.\/pipe\//i.test(tidied) && !slashed.split("/").includes(".."));
}

/** The paths a call names: its path arguments, and for a glob the folder it reads from. */
function namedPaths(name: string, args: readonly unknown[]): string[] {
  const paths = (PATH_ARGUMENTS[name] ?? []).flatMap((index) => pathsOf(args[index]));
  if (name === "glob") {
    const options = args[1];
    if (typeof options === "object" && options !== null && "cwd" in options) {
      paths.push(...pathsOf((options as { cwd?: unknown }).cwd));
    }
  }
  return paths;
}

/**
 * The real-home path, or (on Windows) network path, a call names and is not allowed, or null.
 * Exported for the guard's own tests; `state` is what `installRealHomeGuard` builds.
 */
export function forbiddenPath(
  state: Pick<GuardState, "roots" | "allowed" | "lookable">,
  name: string,
  args: readonly unknown[],
  windows: boolean = isWindows,
): { path: string; reached: "real home" | "network path" } | null {
  for (const path of namedPaths(name, args)) {
    if (path === "") continue;
    if (windows && isNetworkName(path)) return { path, reached: "network path" };
    if (isWindows && isNetworkName(path)) return { path, reached: "network path" };
    let candidate: string;
    try {
      candidate = comparable(path);
    } catch {
      continue;
    }
    if (!state.roots.some((root) => within(candidate, root))) continue;
    if (state.allowed.some((folder) => within(candidate, folder))) continue;
    if (
      ONLY_ASKS_WHAT_IT_IS.has(name) &&
      [...state.allowed, ...state.lookable].some((folder) => folder.startsWith(candidate))
    )
      continue;
    // Looking for git's own folder parts (a bare repository, a worktree's git folder) asks each
    // folder on the way to an allowed one whether it holds them: those names only, only asked.
    if (
      ONLY_ASKS_WHAT_IT_IS.has(name) &&
      GIT_FOLDER_PARTS.has(basename(candidate).toLowerCase()) &&
      [...state.allowed, ...state.lookable].some((folder) => folder.startsWith(dirname(candidate)))
    )
      continue;
    // A folder on the search path, and the programs directly in it; nothing further down.
    if (
      LOOKS_FOR_A_PROGRAM.has(name) &&
      state.lookable.some((folder) => candidate === folder || dirname(candidate) === folder)
    )
      continue;
    return { path, reached: "real home" };
  }
  return null;
}

/** Frames of the test runner itself, which say nothing about who made the call. */
const RUNNER_FRAME =
  /[\\/]node_modules[\\/](?:vitest|@vitest|tinypool)[\\/]|node:internal\/process\/task_queues|realHomeGuard\.ts/;

function record(
  state: GuardState,
  call: string,
  { path, reached }: { path: string; reached: "real home" | "network path" },
): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    reached === "network path"
      ? `Test file guard: ${call}(${path}) was refused. On Windows looking up a network path offers that machine the account's sign-in; no test may.`
      : `Test home guard: ${call}(${path}) was refused. A test may not look in the real home folder; it has a temporary one of its own (os.homedir()).`,
  );
  error.code = REAL_HOME_CODE;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  try {
    Error.captureStackTrace(error, record);
  } finally {
    Error.stackTraceLimit = limit;
  }
  const stack = (error.stack ?? "")
    .split("\n")
    .filter((line) => !RUNNER_FRAME.test(line))
    .join("\n");
  const touch: RealHomeTouch = {
    call,
    path,
    reached,
    stack,
    pid: process.pid,
    program: process.argv.slice(0, 3).join(" "),
  };
  const logFile = process.env[REAL_HOME_LOG_ENV];
  const keptInMemory =
    process.env[REAL_HOME_OWNER_ENV] === String(process.pid) && workerThreads.isMainThread;
  if (logFile && !keptInMemory) {
    try {
      appendFileSync(logFile, `${JSON.stringify(touch)}\n`);
    } catch {
      // A child that cannot write the log is still refused.
    }
  }
  state.touches.push(touch);
  return error;
}

function wrap(
  state: GuardState,
  holder: Record<string, unknown>,
  name: string,
  label: string,
  style: "sync" | "callback" | "promise",
): void {
  const real = holder[name];
  if (typeof real !== "function") return;
  const realFunction = real as AnyFunction;
  const guarded = function guardedFileCall(this: unknown, ...args: unknown[]): unknown {
    const refused = forbiddenPath(state, name.replace(/Sync$/, ""), args);
    if (refused === null) return Reflect.apply(realFunction, this, args);
    const error = record(state, label, refused);
    if (style === "promise") return Promise.reject(error);
    const callback = args[args.length - 1];
    if (style === "callback" && typeof callback === "function") {
      process.nextTick(() => (callback as AnyFunction)(error));
      return undefined;
    }
    throw error;
  };
  // `realpath.native`, `promisify.custom` and the like stay reachable, and are guarded too.
  for (const key of Reflect.ownKeys(realFunction)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    const descriptor = Object.getOwnPropertyDescriptor(realFunction, key);
    if (descriptor) Object.defineProperty(guarded, key, descriptor);
  }
  if (typeof (realFunction as unknown as { native?: unknown }).native === "function") {
    // The name checked is the function's own: `realpath`.
    Object.defineProperty(guarded, "native", {
      value: function guardedNative(this: unknown, ...args: unknown[]): unknown {
        const refused = forbiddenPath(state, name.replace(/Sync$/, ""), args);
        if (refused !== null) {
          const error = record(state, `${label}.native`, refused);
          if (style === "promise") return Promise.reject(error);
          const callback = args[args.length - 1];
          if (style === "callback" && typeof callback === "function") {
            process.nextTick(() => (callback as AnyFunction)(error));
            return undefined;
          }
          throw error;
        }
        return Reflect.apply(
          (realFunction as unknown as { native: AnyFunction }).native,
          this,
          args,
        );
      },
      configurable: true,
      writable: true,
    });
  }
  holder[name] = guarded;
}

function readList(name: string): string[] {
  try {
    const parsed: unknown = JSON.parse(process.env[name] ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
  } catch {
    return [];
  }
}

/**
 * A Vitest started by a test (to show what a whole run does) is a test runner, like the one
 * running this test, which is not watched: Vite looks for its workspace in every folder above
 * the checkout. Only its main thread is the runner: in Vitest's thread pools a test file runs
 * in a worker thread of that same process, and is watched like any other.
 */
export function isTestRunnerThread(argv1: string, mainThread: boolean): boolean {
  return mainThread && /[\\/]vitest(?:\.mjs)?$/.test(argv1);
}
const isTestRunner = isTestRunnerThread(process.argv[1] ?? "", workerThreads.isMainThread);

/** Puts the guard in place, once for a process, when the real home is known. */
export function installRealHomeGuard(): void {
  const holder = globalThis as WithState;
  if (holder[STATE_KEY] || isTestRunner) return;
  const roots = readList(REAL_HOME_ROOTS_ENV).map(comparable);
  if (roots.length === 0) return;
  const state: GuardState = {
    touches: [],
    roots,
    allowed: readList(REAL_HOME_ALLOWED_ENV).map(comparable),
    lookable: readList(REAL_HOME_LOOKABLE_ENV).map(comparable),
  };
  holder[STATE_KEY] = state;
  const callbacks = fs as unknown as Record<string, unknown>;
  const promises = fs.promises as unknown as Record<string, unknown>;
  for (const name of Object.keys(PATH_ARGUMENTS)) {
    // These answer with a stream, a watcher or a blob, not through a callback: they throw.
    const returnsAThing = RETURN_A_THING.has(name);
    wrap(state, callbacks, name, `fs.${name}`, returnsAThing ? "sync" : "callback");
    wrap(state, callbacks, `${name}Sync`, `fs.${name}Sync`, "sync");
    // `fs.promises.watch` answers with an iterator, not a promise.
    if (name !== "watch") wrap(state, promises, name, `fs.promises.${name}`, "promise");
  }
  // `import { readFileSync } from "node:fs"` reads a copy; this brings the copies up to date.
  syncBuiltinESMExports();
}

/** What was refused in this process since the last call; the list is emptied. */
export function takeRealHomeTouches(): RealHomeTouch[] {
  const state = (globalThis as WithState)[STATE_KEY];
  if (!state) return [];
  return state.touches.splice(0, state.touches.length);
}

/** Whether the guard is watching this process. */
export function realHomeGuardInstalled(): boolean {
  return (globalThis as WithState)[STATE_KEY] !== undefined;
}

installRealHomeGuard();
