import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { join } from "node:path";
import { processIsAlive } from "./cryptoPrimitives.ts";
import { processProgram, processStartStamp } from "./processStamp.ts";
import { userCacheDir } from "./transientDirs.ts";
import { STARTED_AT_SH } from "./workspaceXDisplay.ts";

/**
 * Ends the programs that work for the app when the app is gone, however it went: killed by force,
 * crashed or out of memory. A model server hears nothing of that by itself and would keep the
 * graphics card's memory until the computer is restarted.
 *
 * Linux and macOS: a shell waits beside each of them, on a pipe that only the app holds. The
 * system closes that pipe with the app, and the shell then ends the program.
 * Windows: nothing is needed. Node puts every child that is not `detached` into a job that the
 * system ends with the app (libuv, `uv__init_global_job_handle` in src/win/process.c).
 *
 * Should one be left all the same, a note names it to the next start (`endLeftHelpers`). The
 * notes hold no more than process numbers, start times and the program's path. Like all that is
 * only of the moment they lie outside the data folder, readable by their owner alone.
 */

/** How long a program has to end by itself once it was asked to. */
const GRACE_MS = 3_000;
const LOOK_EVERY_MS = 100;
/** By then a script that only starts the real program (Nix, asdf, npx) has become that program. */
const NOTED_AFTER_MS = 2_000;

/** Beside the folders that each run of the app has for itself (transientDirs.ts). */
const notesFolder = (): string => join(userCacheDir(), "run", "helpers");

/** `started_at N` as `processStartStamp` has it where there is no /proc. */
const STARTED_AT_BY_PS_SH: readonly string[] = [
  "started_at() {",
  '  set -- $(ps -o lstart= -p "$1" 2>/dev/null)',
  "  printf '%s' \"$*\"",
  "}",
];

/**
 * Arguments: the program's process number, when it started, and what is signalled (the number, or
 * minus the number for its whole group). A number that belongs to another program by now has
 * another start and is let be.
 */
function watcherScript(platform: NodeJS.Platform): string {
  return [
    "trap '' HUP INT TERM",
    'pid="$1"',
    'start="$2"',
    'target="$3"',
    ...(platform === "linux" ? STARTED_AT_SH : STARTED_AT_BY_PS_SH),
    'is_it() { [ "$(started_at "$pid")" = "$start" ]; }',
    // Nothing is ever written there: this ends when the app does.
    "read -r _",
    "is_it || exit 0",
    'kill -s TERM -- "$target" 2>/dev/null',
    "tries=0",
    `while [ "$tries" -lt ${GRACE_MS / 200} ]; do`,
    "  sleep 0.2 || sleep 1",
    "  is_it || exit 0",
    "  tries=$((tries + 1))",
    "done",
    'kill -s KILL -- "$target" 2>/dev/null',
  ].join("\n");
}

export interface HelperLifelineOptions {
  /** It was started `detached`: all of its process group ends with it. */
  readonly group?: boolean;
  /** Tests only. */
  readonly platform?: NodeJS.Platform;
}

interface NotedProcess {
  readonly pid: number;
  readonly started: string;
}

interface HelperNote extends NotedProcess {
  readonly program: string;
  readonly group: boolean;
  /** The run of the app it works for. */
  readonly app: NotedProcess;
}

const hasEnded = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

let ownStart: Promise<string | null> | null = null;
const ownStartStamp = (): Promise<string | null> => (ownStart ??= processStartStamp(process.pid));

/** Ties a program that was just started to the life of this app, and returns it. */
export function endsWithTheApp<T extends ChildProcess>(
  child: T,
  options: HelperLifelineOptions = {},
): T {
  // One that could not be started has no number.
  if (child.pid !== undefined) void tie(child, child.pid, options).catch(() => undefined);
  return child;
}

async function tie(child: ChildProcess, pid: number, options: HelperLifelineOptions): Promise<void> {
  const platform = options.platform ?? process.platform;
  const group = options.group === true && platform !== "win32";
  const started = await processStartStamp(pid, platform);
  // Until this process has heard of its end, the number can't have been given to another.
  if (started === null || hasEnded(child)) return;
  if (platform !== "win32") {
    const watcher = startWatcher(platform, pid, started, group);
    child.once("exit", () => {
      watcher.kill("SIGKILL");
      watcher.stdin?.destroy();
    });
  }
  await note(child, { pid, started, group });
}

/** The shell that ends one program once its own standard input closes. */
export function startWatcher(
  platform: NodeJS.Platform,
  pid: number,
  started: string,
  group: boolean,
): ChildProcess {
  const target = group ? `-${pid}` : String(pid);
  const watcher = spawn(
    "/bin/sh",
    ["-c", watcherScript(platform), "astra-helper-watcher", String(pid), started, target],
    {
      // The locale and time zone that `processStartStamp` asks `ps` in. Not every system has the
      // usual programs in the usual folders (NixOS), so the app's own path comes after them.
      env: {
        PATH: `/usr/bin:/bin:${process.env["PATH"] ?? ""}`,
        LC_ALL: "C",
        TZ: "UTC0",
      },
      cwd: "/",
      stdio: ["pipe", "ignore", "ignore"],
      // What ends the app's own group, such as Ctrl+C in a terminal, must not end it first.
      detached: true,
    },
  );
  watcher.on("error", () => undefined);
  watcher.stdin?.on("error", () => undefined);
  if (watcher.stdin instanceof Socket) watcher.stdin.unref();
  watcher.unref();
  return watcher;
}

async function note(
  child: ChildProcess,
  { pid, started, group }: Pick<HelperNote, "pid" | "started" | "group">,
): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, NOTED_AFTER_MS).unref();
  });
  const [program, appStarted] = await Promise.all([processProgram(pid), ownStartStamp()]);
  if (program === null || appStarted === null || hasEnded(child)) return;
  const folder = notesFolder();
  const file = join(folder, `${pid}.json`);
  const text: HelperNote = {
    pid,
    started,
    program,
    group,
    app: { pid: process.pid, started: appStarted },
  };
  const forget = (): void => rmSync(file, { force: true });
  child.once("exit", forget);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(text), { mode: 0o600 });
  if (hasEnded(child)) forget();
}

function asNotedProcess(value: unknown): NotedProcess | null {
  if (typeof value !== "object" || value === null) return null;
  const { pid, started } = value as { pid?: unknown; started?: unknown };
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 && typeof started === "string"
    ? { pid, started }
    : null;
}

async function readNote(file: string): Promise<HelperNote | null> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> | null;
    const helper = asNotedProcess(raw);
    const app = asNotedProcess(raw?.["app"]);
    const program = raw?.["program"];
    if (helper === null || app === null || typeof program !== "string") return null;
    return { ...helper, program, group: raw?.["group"] === true, app };
  } catch {
    return null;
  }
}

/** Whether the process a note names still runs; null when the system does not say. */
async function stillRuns({ pid, started }: NotedProcess): Promise<boolean | null> {
  if (!processIsAlive(pid)) return false;
  // Asking about this run itself each time would take half a second on Windows.
  const now = await (pid === process.pid ? ownStartStamp() : processStartStamp(pid));
  if (now !== null) return now === started;
  return processIsAlive(pid) ? null : false;
}

/**
 * Ends what an earlier run of the app left at work, and returns how many programs that were. Only
 * one that its note names for certain is ended: by its number, its start and its program file. What
 * works for a run of the app that is still open is let be, and so is every program without a note.
 */
export async function endLeftHelpers(): Promise<number> {
  try {
    const folder = notesFolder();
    const names = (await readdir(folder)).filter((name) => name.endsWith(".json"));
    const ended = await Promise.all(names.map((name) => endLeft(join(folder, name))));
    return ended.filter(Boolean).length;
  } catch {
    // No such folder: nothing was ever noted.
    return 0;
  }
}

async function endLeft(file: string): Promise<boolean> {
  const left = await readNote(file);
  if (left !== null) {
    // In doubt it is another run's: a program that runs on can still be ended.
    if ((await stillRuns(left.app)) !== false) return false;
    const runs = await stillRuns(left);
    if (runs === null) return false;
    if (runs && (await processProgram(left.pid)) === left.program) {
      if (!(await end(left))) return false;
      rmSync(file, { force: true });
      return true;
    }
  }
  rmSync(file, { force: true });
  return false;
}

/** Asks a left program to end, and makes it when it does not. False when it is still there. */
async function end(left: HelperNote): Promise<boolean> {
  const target = left.group ? -left.pid : left.pid;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(target, signal);
    } catch {
      // Gone by itself meanwhile.
    }
    for (let waited = 0; waited < GRACE_MS; waited += LOOK_EVERY_MS) {
      if ((await stillRuns(left)) === false) return true;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, LOOK_EVERY_MS));
    }
  }
  return false;
}
