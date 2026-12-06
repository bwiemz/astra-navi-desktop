import { ChildProcess, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, posix, resolve, sep, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import {
  installRealHomeGuard,
  realHomeGuardInstalled,
  REAL_HOME_ALLOWED_ENV,
  REAL_HOME_LOG_ENV,
  REAL_HOME_LOOKABLE_ENV,
  REAL_HOME_OWNER_ENV,
  REAL_HOME_ROOTS_ENV,
  takeRealHomeTouches,
  type RealHomeTouch,
} from "./realHomeGuard.ts";

/**
 * Every test file gets a home folder of its own.
 *
 * `tests/setup.ts` loads this before anything else, so by the time any other module asks,
 * `os.homedir()` (which reads `HOME`, and `USERPROFILE` on Windows), the AppData and XDG
 * folders and the temporary folder all point into a new temporary folder. A Windows run once
 * wrote her workspace into the real `%USERPROFILE%\Documents` because only `HOME` was
 * changed. Set once a file: a test that sets one of these itself keeps its own value.
 *
 * The real folders are written down first, and `realHomeGuard.ts` fails any test that looks
 * in them anyway, in this process and in its Node children.
 *
 * When the file ends its home is removed (`removeTestHome`), after the processes the file
 * left running are stopped: on Windows a folder cannot be removed while a process holds a
 * file in it or works in it.
 */

/** The variables that say where the home folder, its data and the temporary folder are. */
const HOME_VARIABLES = [
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOMESHARE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "TEMP",
  "TMP",
  "TMPDIR",
] as const;

const before = new Map<string, string | undefined>(
  HOME_VARIABLES.map((name) => [name, process.env[name]]),
);
const beforeNodeOptions = process.env["NODE_OPTIONS"];

const checkout = resolve(import.meta.dirname, "..", "..");

function realOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  }
}

/**
 * Every spelling of a folder a test or the product may reach it by. On Windows `TEMP` is often
 * given in 8.3 short form (`C:\Users\RUNNER~1\...`, as on GitHub's runners) while the product's
 * path code reaches the same folder by its long name: only `realpath.native` expands it, and
 * `realpath` does not.
 */
function everyFormOf(path: string): string[] {
  const forms = [resolve(path)];
  for (const real of [realpathSync.native, realpathSync]) {
    try {
      forms.push(real(path));
    } catch {
      // Not there (yet): the given form stands.
    }
  }
  return [...new Set(forms)];
}

function isRoot(path: string): boolean {
  const absolute = resolve(path);
  return parse(absolute).root === absolute;
}

/**
 * The git folders of the checkout: its own `.git`, or for a linked worktree the folder its
 * `.git` file names and the repository's shared folder. Git reads them for any command run in
 * the checkout, and so do the checks that read a repository's settings.
 */
function gitFoldersOf(folder: string): string[] {
  const dotGit = join(folder, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return [dotGit];
    const named = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
    if (!named) return [];
    const gitdir = resolve(folder, named);
    try {
      return [gitdir, resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim())];
    } catch {
      return [gitdir];
    }
  } catch {
    return [];
  }
}

/**
 * Node's own install: the folder above `bin` (`…/node-v24/bin/node`), or on Windows the
 * folder `node.exe` is in. Never a folder that holds a home folder (`~/bin/node` would make
 * it all of home), so a Node in an odd place is just not allowed.
 */
function nodeInstallFolder(): string {
  const program = realOrSelf(process.execPath);
  const folder = dirname(program);
  const install = process.platform === "win32" ? folder : dirname(folder);
  const isInstall = process.platform === "win32" || /^bin$/i.test(basename(folder));
  const holdsAHome = [homedir(), process.env["USERPROFILE"], process.env["HOME"]].some(
    (home) => home !== undefined && home !== "" && within(resolve(home), install),
  );
  return isInstall && !holdsAHome && !isRoot(install) ? install : program;
}

function within(path: string, folder: string): boolean {
  // In any case where the system ignores it: `C:\users\me` holds `C:\Users\me\x`.
  const fold = (name: string): string =>
    process.platform === "win32" || process.platform === "darwin" ? name.toLowerCase() : name;
  const [inner, outer] = [fold(path), fold(folder)];
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);
}

/**
 * The folders on the search path a program may be looked for in: absolute ones, and never the
 * home folder itself or a folder that holds it (a PATH with the home folder on it would
 * otherwise let a test look at everything in the home folder). On Windows in any case:
 * `C:\users\me` on the search path is the home folder `C:\Users\me`.
 */
export function lookableFolders(
  searchPath: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const paths = platform === "win32" ? win32 : posix;
  const foldsCase = platform === "win32" || platform === "darwin";
  const comparable = (path: string): string => {
    const absolute = paths.resolve(path);
    return foldsCase ? absolute.toLowerCase() : absolute;
  };
  const holdsARoot = (folder: string): boolean =>
    roots.some((root) => {
      const outer = comparable(folder);
      const inner = comparable(root);
      return (
        inner === outer ||
        inner.startsWith(outer.endsWith(paths.sep) ? outer : `${outer}${paths.sep}`)
      );
    });
  return searchPath
    .split(platform === "win32" ? ";" : ":")
    .filter((folder) => folder !== "" && paths.isAbsolute(folder) && !holdsARoot(folder));
}

/**
 * The real home, profile and AppData folders, captured once for a process tree: a later test
 * file in the same process, and every child, sees the list made before anything changed.
 */
function captureRealFolders(): void {
  if (process.env[REAL_HOME_ROOTS_ENV]) return;
  const value = (name: string): string | undefined => process.env[name]?.trim() || undefined;
  const drive = value("HOMEDRIVE");
  const path = value("HOMEPATH");
  const candidates = [
    homedir(),
    value("HOME"),
    value("USERPROFILE"),
    drive && path ? `${drive}${path}` : undefined,
    value("APPDATA"),
    value("LOCALAPPDATA"),
    value("XDG_DATA_HOME"),
    value("XDG_CONFIG_HOME"),
    value("XDG_CACHE_HOME"),
    value("XDG_STATE_HOME"),
  ].filter((item): item is string => item !== undefined && isAbsolute(item) && !isRoot(item));
  const roots = [...new Set(candidates.flatMap(everyFormOf))];
  // Allowed wherever they are: the checkout the tests run from, the packages it uses, Node's
  // own install and the temporary folder the run started with.
  const nodeModules = join(checkout, "node_modules");
  const allowed = [
    ...everyFormOf(checkout),
    ...gitFoldersOf(checkout).flatMap(everyFormOf),
    ...(existsSync(nodeModules) ? everyFormOf(nodeModules) : []),
    nodeInstallFolder(),
    ...everyFormOf(tmpdir()),
  ];
  // Programs are looked for on the search path, wherever its folders are.
  const searchPath = lookableFolders(process.env["PATH"] ?? "", roots);
  process.env[REAL_HOME_ROOTS_ENV] = JSON.stringify(roots);
  process.env[REAL_HOME_ALLOWED_ENV] = JSON.stringify([...new Set(allowed)]);
  process.env[REAL_HOME_LOOKABLE_ENV] = JSON.stringify([...new Set(searchPath)]);
}

captureRealFolders();

/**
 * Where each variable points for a home folder at `home` on `platform`; undefined means the
 * variable is taken away. The temporary folder is `t` inside it.
 */
export function homeVariables(
  home: string,
  platform: NodeJS.Platform,
): Record<(typeof HOME_VARIABLES)[number], string | undefined> {
  // The rules of the system named, not of the one this runs on.
  const paths = platform === "win32" ? win32 : posix;
  const temporary = paths.join(home, "t");
  const drive = platform === "win32" ? win32.parse(home).root.replace(/[\\/]+$/, "") : "";
  return {
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: platform === "win32" ? drive : undefined,
    HOMEPATH: platform === "win32" ? home.slice(drive.length) || "\\" : undefined,
    // A home share would make the home drive count as another machine's.
    HOMESHARE: undefined,
    APPDATA: paths.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: paths.join(home, "AppData", "Local"),
    XDG_DATA_HOME: paths.join(home, ".local", "share"),
    XDG_CONFIG_HOME: paths.join(home, ".config"),
    XDG_CACHE_HOME: paths.join(home, ".cache"),
    XDG_STATE_HOME: paths.join(home, ".local", "state"),
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
  };
}

// Short: a socket's name may be 100 bytes at most here, past which her IPC moves it
// elsewhere, so every byte spent here is one a test's own folder names cannot use.
const home = realOrSelf(mkdtempSync(join(tmpdir(), "h-")));
const variables = homeVariables(home, process.platform);
for (const [name, value] of Object.entries(variables)) {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}
mkdirSync(variables.TMPDIR ?? join(home, "t"));

// What children refuse they cannot tell this process, so they write it here.
const logFile = join(home, "real-home-guard.jsonl");
writeFileSync(logFile, "");
process.env[REAL_HOME_LOG_ENV] = logFile;
process.env[REAL_HOME_OWNER_ENV] = String(process.pid);
const guardFlag = `--import=${pathToFileURL(join(import.meta.dirname, "realHomeGuard.ts")).href}`;
const inheritedOptions = process.env["NODE_OPTIONS"] ?? "";
if (!inheritedOptions.includes(guardFlag)) {
  process.env["NODE_OPTIONS"] = `${inheritedOptions} ${guardFlag}`.trim();
}
installRealHomeGuard();
// Never run unwatched: a guard that did not take hold fails the file rather than pass it.
if (!realHomeGuardInstalled()) {
  throw new Error(
    "The test home guard did not install in this test process (tests/helpers/realHomeGuard.ts), so no test here could be shown to leave the real home folder alone.",
  );
}

/** This test file's home folder. */
export const testHome = home;

let logOffset = 0;

function readChildTouches(): RealHomeTouch[] {
  let size: number;
  try {
    size = statSync(logFile).size;
  } catch {
    return [];
  }
  if (size <= logOffset) return [];
  const chunk = Buffer.alloc(size - logOffset);
  const fd = openSync(logFile, "r");
  try {
    readSync(fd, chunk, 0, chunk.length, logOffset);
  } finally {
    closeSync(fd);
  }
  const text = chunk.toString("utf8");
  // A child may be half way through a line; that line is left for the next look.
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  logOffset += Buffer.byteLength(complete, "utf8");
  return complete
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as RealHomeTouch;
      } catch {
        return { call: "unreadable entry", path: line, stack: "", pid: 0, program: "" };
      }
    });
}

/** Everything refused since the last call, here and in Node children. */
export function drainRealHomeTouches(): RealHomeTouch[] {
  return [...takeRealHomeTouches(), ...readChildTouches()];
}

/** Throws, naming each path and where it was looked at from, if anything was refused. */
export function assertNoRealHomeTouches(): void {
  const touches = drainRealHomeTouches();
  if (touches.length === 0) return;
  const lines = touches.map((touch, index) => {
    const from = touch.pid === process.pid ? "this test process" : `child ${touch.program}`;
    const what = touch.reached === "network path" ? "a network path" : "the real home folder";
    return `${index + 1}. ${touch.call}(${touch.path}), ${what} (from ${from})\n${touch.stack}`;
  });
  throw new Error(
    [
      `This test looked in the real home folder or (on Windows) up a network path, ${touches.length} time(s); each was refused.`,
      `Tests have a home folder of their own (${home}); use os.homedir() or a temporary folder.`,
      "",
      ...lines,
    ].join("\n"),
  );
}

/**
 * The processes this test process started, while they run. A test that times out leaves the
 * ones it started running, holding files in its home open or working in it. Every way of
 * starting one (`spawn`, `execFile`, `exec`, `fork`) goes through `ChildProcess.prototype.spawn`;
 * the synchronous ones are over by the time they return.
 */
const CHILDREN_KEY = Symbol.for("astra-navi.tests.testHome.children");

function trackChildren(): Set<ChildProcess> {
  const holder = globalThis as typeof globalThis & { [CHILDREN_KEY]?: Set<ChildProcess> };
  const known = holder[CHILDREN_KEY];
  if (known) return known;
  const running = new Set<ChildProcess>();
  holder[CHILDREN_KEY] = running;
  const proto = ChildProcess.prototype as unknown as { spawn: (...args: unknown[]) => unknown };
  const realSpawn = proto.spawn;
  proto.spawn = function trackedSpawn(this: ChildProcess, ...args: unknown[]): unknown {
    const result = Reflect.apply(realSpawn, this, args);
    if (this.pid !== undefined) {
      running.add(this);
      this.once("exit", () => running.delete(this));
    }
    return result;
  };
  return running;
}

const children = trackChildren();

/** Windows' own `taskkill`, by its full name in the system folder. */
function taskkillProgram(): string {
  const systemRoot = process.env["SystemRoot"] ?? "";
  const root = /^[A-Za-z]:\\/.test(systemRoot) ? systemRoot : "C:\\Windows";
  return win32.join(root, "System32", "taskkill.exe");
}

const stillRunning = (child: ChildProcess): boolean =>
  child.exitCode === null && child.signalCode === null;

/**
 * Stops the processes this test process started that still run, on Windows with what each
 * started in turn (a CLI's daemon holds the home's files as much as the CLI does), and waits up
 * to `waitMs` for them to exit, which is when Windows lets their files go. Returns each one's
 * name, for the warning.
 */
async function stopChildrenStillRunning(waitMs: number): Promise<string[]> {
  const left = [...children].filter(stillRunning);
  if (left.length === 0) return [];
  const exited = left.map(
    (child) =>
      new Promise<void>((done) => {
        if (!stillRunning(child)) done();
        else child.once("exit", () => done());
      }),
  );
  for (const child of left) {
    const stopped =
      process.platform === "win32" && child.pid !== undefined
        ? spawnSync(taskkillProgram(), ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 3_000,
          }).status === 0
        : false;
    if (!stopped) child.kill("SIGKILL");
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(exited),
    new Promise<void>((done) => {
      timer = setTimeout(done, waitMs);
    }),
  ]);
  clearTimeout(timer);
  // The program and the file it ran, by name only: what else it was given may be a secret.
  return left.map((child) => {
    const first = child.spawnargs[1];
    const ran = first === undefined ? "" : ` ${basename(first)}`;
    return `pid ${child.pid} (${basename(child.spawnfile)}${ran})`;
  });
}

/** How long, in turn, removing a folder waits for what still holds a file in it to let go. */
const REMOVAL_WAITS_MS: readonly number[] = [50, 100, 200, 400, 800, 1200, 1600];

/**
 * Removes `folder`, trying again while something still holds a file in it. Windows will not
 * delete a file that is open, or a folder a process works in, and says so with whichever code
 * it pleases (EBUSY, EPERM, ENOTEMPTY, …); a process just stopped lets its files go only as it
 * finishes exiting. Any failure is tried again (mine: waiting costs time only while removal
 * fails). Never throws: the last failure is returned, or null once the folder is gone.
 */
export async function removePatiently(
  folder: string,
  remove: (folder: string) => void = (path) => rmSync(path, { recursive: true, force: true }),
  waits: readonly number[] = REMOVAL_WAITS_MS,
): Promise<Error | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      remove(folder);
      return null;
    } catch (error) {
      const wait = waits[attempt];
      if (wait === undefined) return error instanceof Error ? error : new Error(String(error));
      await new Promise((done) => setTimeout(done, wait));
    }
  }
}

/**
 * Says so where it is always seen: straight to this process's error output, which Vitest
 * neither hides nor holds back (a `console.warn` from the setup's last cleanup never showed).
 */
function warnLoudly(message: string): void {
  process.stderr.write(`\n${message}\n`);
}

/**
 * A folder the setup made for this file: one in this file's home is left for `removeTestHome`,
 * which stops what the file left running first; one elsewhere is removed here. Never throws,
 * so the home's own cleanup, which runs after this, always runs.
 */
export async function removeOwnFolder(folder: string): Promise<void> {
  if (within(resolve(folder), home)) return;
  const failure = await removePatiently(folder);
  if (failure !== null) {
    warnLoudly(`Test folder NOT removed: ${folder} is left behind (${failure.message}).`);
  }
}

/**
 * Puts the variables back as they were, stops what the file left running, and removes this
 * file's home folder, and only that. Never throws: a home that cannot be removed is named,
 * loudly, and left, rather than fail tests that passed or hide why a test failed. `file` is
 * the test file, for the warnings.
 */
export async function removeTestHome(file = "this test file"): Promise<void> {
  for (const [name, value] of before) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  if (beforeNodeOptions === undefined) delete process.env["NODE_OPTIONS"];
  else process.env["NODE_OPTIONS"] = beforeNodeOptions;
  const stopped = await stopChildrenStillRunning(3_000);
  if (stopped.length > 0) {
    warnLoudly(
      `Test home: ${stopped.length} process(es) ${file} started were still running when it ended, and were stopped so that its home folder could be removed: ${stopped.join("; ")}.`,
    );
  }
  const failure = await removePatiently(home);
  if (failure !== null) {
    warnLoudly(
      `Test home NOT removed: ${home} is left behind by ${file} (${failure.message}). Something still holds a file in it or works in it: a process not started from this test process, or a file or database a test did not close. Remove that folder once nothing holds it.`,
    );
  }
}
