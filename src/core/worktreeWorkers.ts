import { readFile, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { processIsAlive } from "./cryptoPrimitives.ts";
import { processGroupFolders, processStartStamp } from "./processStamp.ts";
import { stopLeftCommand } from "./shell.ts";

/**
 * What is known of the worker that writes in a copy. `background`: its command has ended, but
 * something the command started still works in the copy, such as a job sent there with `&` or a
 * server. Nobody can say whether that will still write, so it is for the owner to decide.
 */
export type WorkerState = "running" | "background" | "ended" | "unknown";

/**
 * What came of stopping what a worker left behind. `another_app`: another run of the app is open
 * and the worker is its own, so it is left alone.
 */
export type StopAnswer = "stopped" | "another_app" | "nothing_left";

/** A file beside a copy's folder, named after it, that goes when the copy goes. */
export const WORKER_NOTE_SUFFIX = ".worker.json";

/** A process, by its number and when it started: numbers are given out again. */
interface NotedProcess {
  pid: number;
  /** Null until the system has said it, or when it can't. */
  started: string | null;
}

function asNotedProcess(value: unknown): NotedProcess | null {
  if (typeof value !== "object" || value === null) return null;
  const { pid, started } = value as { pid?: unknown; started?: unknown };
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return null;
  return { pid, started: typeof started === "string" ? started : null };
}

let ownStart: Promise<string | null> | null = null;

/**
 * Notes which process writes in a mission's worktree, so that what is left of a worker is known
 * after its command has ended and after a crash of the app.
 */
export class WorktreeWorkers {
  /** Process numbers of the workers this run of the app started, by worktree. */
  private readonly started = new Map<string, number>();

  async note(worktreePath: string, pid: number): Promise<void> {
    const file = `${worktreePath}${WORKER_NOTE_SUFFIX}`;
    const write = (started: string | null, appStarted: string | null): Promise<void> => {
      const app: NotedProcess = { pid: process.pid, started: appStarted };
      return writeFile(file, JSON.stringify({ pid, started, app }), { mode: 0o600 });
    };
    this.started.set(worktreePath, pid);
    await write(null, null);
    // Some systems take a second to answer, and the worker may have ended by then.
    ownStart ??= processStartStamp(process.pid);
    const [started, appStarted] = await Promise.all([processStartStamp(pid), ownStart]);
    if (this.started.get(worktreePath) === pid) await write(started, appStarted);
    if (!this.started.has(worktreePath)) await this.settle(worktreePath, pid);
  }

  /** The command of the copy's worker has ended. The note stays while anything is left of it. */
  async commandEnded(worktreePath: string): Promise<void> {
    const pid = this.started.get(worktreePath);
    this.started.delete(worktreePath);
    if (pid !== undefined) await this.settle(worktreePath, pid);
  }

  private async settle(worktreePath: string, pid: number): Promise<void> {
    if ((await this.leftBehind(worktreePath, pid)) === "ended") await this.forget(worktreePath);
  }

  private async forget(worktreePath: string): Promise<void> {
    await rm(`${worktreePath}${WORKER_NOTE_SUFFIX}`, { force: true });
  }

  /**
   * What a command that has ended left at work in the copy. Its process group may by now be
   * that of another program, so only a process in this very copy counts: no other folder has
   * the copy's name.
   */
  private async leftBehind(
    worktreePath: string,
    pid: number,
  ): Promise<Exclude<WorkerState, "running">> {
    const folders = await processGroupFolders(pid);
    if (folders === null) return "unknown";
    const copy = basename(worktreePath);
    return folders.some((folder) => folder.split("/").includes(copy)) ? "background" : "ended";
  }

  private async readNote(
    worktreePath: string,
  ): Promise<{ worker: NotedProcess | null; app: NotedProcess | null }> {
    try {
      const text = await readFile(`${worktreePath}${WORKER_NOTE_SUFFIX}`, "utf8");
      const note = JSON.parse(text) as { app?: unknown } | null;
      return { worker: asNotedProcess(note), app: asNotedProcess(note?.app) };
    } catch {
      return { worker: null, app: null };
    }
  }

  /** Whether the run of the app that started a copy's worker is another one, and still open. */
  private async isOfAnotherApp(worktreePath: string): Promise<boolean> {
    const { app } = await this.readNote(worktreePath);
    if (app === null || app.pid === process.pid || !processIsAlive(app.pid)) return false;
    const now = await processStartStamp(app.pid);
    // In doubt it is: a worker that runs on can still be stopped, a stopped one is lost.
    return now === null || app.started === null || now === app.started;
  }

  /** What an earlier command left at work in a copy. The note is not trusted. */
  private async leftover(worktreePath: string): Promise<{ state: WorkerState; pid: number } | null> {
    const { worker } = await this.readNote(worktreePath);
    if (worker === null) return null;
    const { pid, started } = worker;
    if (processIsAlive(pid)) {
      const now = await processStartStamp(pid);
      if (now === null || started === null) return { state: "unknown", pid };
      if (now === started) return { state: "running", pid };
      // The number belongs to another program by now, so nothing is left of the worker's group.
    } else {
      const state = await this.leftBehind(worktreePath, pid);
      if (state !== "ended") return { state, pid };
    }
    await this.forget(worktreePath).catch(() => undefined);
    return null;
  }

  async leftoverState(worktreePath: string): Promise<WorkerState> {
    return (await this.leftover(worktreePath))?.state ?? "ended";
  }

  /**
   * Stops what is left of a worker, if it is certain which processes those are. The worker of
   * another run of the app that is still open is no leftover: only `always` stops that too.
   */
  async stopLeftover(worktreePath: string, always = false): Promise<StopAnswer> {
    const left = await this.leftover(worktreePath);
    if (left === null) return "nothing_left";
    if (!always && (await this.isOfAnotherApp(worktreePath))) return "another_app";
    if (left.state !== "running" && left.state !== "background") return "nothing_left";
    await stopLeftCommand(left.pid);
    return "stopped";
  }
}
