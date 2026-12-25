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

/** A file beside a copy's folder, named after it, that goes when the copy goes. */
export const WORKER_NOTE_SUFFIX = ".worker.json";

/**
 * Notes which process writes in a mission's worktree, so that what is left of a worker is known
 * after its command has ended and after a crash of the app.
 */
export class WorktreeWorkers {
  /** Process numbers of the workers this run of the app started, by worktree. */
  private readonly started = new Map<string, number>();

  async note(worktreePath: string, pid: number): Promise<void> {
    const file = `${worktreePath}${WORKER_NOTE_SUFFIX}`;
    const write = (started: string | null): Promise<void> =>
      writeFile(file, JSON.stringify({ pid, started }), { mode: 0o600 });
    this.started.set(worktreePath, pid);
    await write(null);
    // Some systems take a second to answer, and the worker may have ended by then.
    const started = await processStartStamp(pid);
    if (started !== null && this.started.get(worktreePath) === pid) await write(started);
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

  /** What an earlier command left at work in a copy. The note is not trusted. */
  private async leftover(worktreePath: string): Promise<{ state: WorkerState; pid: number } | null> {
    let pid: unknown;
    let started: unknown;
    try {
      const text = await readFile(`${worktreePath}${WORKER_NOTE_SUFFIX}`, "utf8");
      ({ pid, started } = JSON.parse(text) as { pid?: unknown; started?: unknown });
    } catch {
      return null;
    }
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return null;
    if (processIsAlive(pid)) {
      const now = await processStartStamp(pid);
      if (now === null || typeof started !== "string") return { state: "unknown", pid };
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

  /** Stops what is left of a worker, if it is certain which processes those are. */
  async stopLeftover(worktreePath: string): Promise<void> {
    const left = await this.leftover(worktreePath);
    if (left?.state === "running" || left?.state === "background") await stopLeftCommand(left.pid);
  }
}
