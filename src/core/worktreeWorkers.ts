import { readFile, rm, writeFile } from "node:fs/promises";
import { processIsAlive } from "./cryptoPrimitives.ts";
import { processStartStamp } from "./processStamp.ts";
import { stopLeftCommand } from "./shell.ts";

/** Whether the worker that writes in a copy has ended, as far as that can be told. */
export type WorkerState = "running" | "ended" | "unknown";

/** A file beside a copy's folder, named after it, that goes when the copy goes. */
export const WORKER_NOTE_SUFFIX = ".worker.json";

/**
 * Notes which process writes in a mission's worktree, so that after a crash of the app a worker
 * that is still at it can be told from one that has ended.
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
    if (!this.started.has(worktreePath)) await rm(file, { force: true });
  }

  /** The worker of the copy has ended. */
  async forget(worktreePath: string): Promise<void> {
    this.started.delete(worktreePath);
    await rm(`${worktreePath}${WORKER_NOTE_SUFFIX}`, { force: true });
  }

  /** The process an earlier run of the app left at work in a copy. The note is not trusted. */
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
    }
    // The number is free, or belongs to another program by now.
    await this.forget(worktreePath).catch(() => undefined);
    return null;
  }

  async leftoverState(worktreePath: string): Promise<WorkerState> {
    return (await this.leftover(worktreePath))?.state ?? "ended";
  }

  /** Stops a worker an earlier run of the app left behind, if it is certain which process it is. */
  async stopLeftover(worktreePath: string): Promise<void> {
    const left = await this.leftover(worktreePath);
    if (left?.state === "running") await stopLeftCommand(left.pid);
  }
}
