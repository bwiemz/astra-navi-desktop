import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { processIsAlive } from "../src/core/cryptoPrimitives.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import { MissionControl } from "../src/core/missions.ts";
import { processStartStamp } from "../src/core/processStamp.ts";
import { WorktreeWorkers } from "../src/core/worktreeWorkers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { waitFor } from "./helpers/waitFor.ts";
import { git, makeRig, removeRigs } from "./helpers/workerCopyRig.ts";

/**
 * Two runs of the app on one computer, such as `astra ... --standalone` beside the open app, and
 * a job started again under a name that is taken. No model and no sandbox.
 */

const idle: ChildProcess[] = [];

async function stopIdle(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolvePromise) => child.once("exit", resolvePromise));
  child.kill("SIGKILL");
  await gone;
}

afterEach(async () => {
  for (const child of idle.splice(0)) await stopIdle(child);
  await removeRigs();
});

/** Stands for another program that is open: the app a second time, or one of its workers. */
async function openProgram(): Promise<{ pid: number; close: () => Promise<void> }> {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
    detached: true,
  });
  idle.push(child);
  await new Promise((resolvePromise) => child.once("spawn", resolvePromise));
  if (child.pid === undefined) throw new Error("Expected a process");
  return { pid: child.pid, close: () => stopIdle(child) };
}

/** What the run of the app with process `appPid` would have noted of its worker. */
async function noteFor(copy: string, worker: number, appPid: number | null): Promise<void> {
  const app = appPid === null ? {} : { app: { pid: appPid, started: await processStartStamp(appPid) } };
  const note = { pid: worker, started: await processStartStamp(worker), ...app };
  writeFileSync(`${copy}.worker.json`, JSON.stringify(note));
}

interface Noted {
  app?: { pid?: number; started?: string | null };
}

describe("a worker that another open run of the app started", () => {
  it("is no leftover until that app is gone", async () => {
    const { repo } = await makeRig();
    const copy = join(repo, "..", "copy");
    const app = await openProgram();
    const worker = await openProgram();
    await noteFor(copy, worker.pid, app.pid);
    expect(await new WorktreeWorkers().leftoverState(copy)).toBe("running");
    expect(await new WorktreeWorkers().stopLeftover(copy)).toBe("another_app");
    expect(processIsAlive(worker.pid)).toBe(true);

    await app.close();
    expect(await new WorktreeWorkers().stopLeftover(copy)).toBe("stopped");
    await waitFor(() => expect(processIsAlive(worker.pid)).toBe(false));
    expect(await new WorktreeWorkers().leftoverState(copy)).toBe("ended");
    expect(await new WorktreeWorkers().stopLeftover(copy)).toBe("nothing_left");
  }, testLimit(30_000));

  it("is a leftover when only the app's number is in use again, or nobody noted the app", async () => {
    const { repo } = await makeRig();
    const copy = join(repo, "..", "copy");
    const other = await openProgram();
    const first = await openProgram();
    await noteFor(copy, first.pid, other.pid);
    const note = JSON.parse(readFileSync(`${copy}.worker.json`, "utf8")) as Noted;
    // Some systems can't tell when a process started; it is then taken to be the app.
    const isKnown = typeof note.app?.started === "string";
    note.app = { ...note.app, started: "long ago" };
    writeFileSync(`${copy}.worker.json`, JSON.stringify(note));
    expect(await new WorktreeWorkers().stopLeftover(copy)).toBe(isKnown ? "stopped" : "another_app");

    const second = await openProgram();
    await noteFor(copy, second.pid, null);
    expect(await new WorktreeWorkers().stopLeftover(copy)).toBe("stopped");
    await waitFor(() => expect(processIsAlive(second.pid)).toBe(false));
  }, testLimit(30_000));

  it("is noted with the app that started it", async () => {
    const { repo } = await makeRig();
    const copy = join(repo, "..", "copy");
    const worker = await openProgram();
    await new WorktreeWorkers().note(copy, worker.pid);
    const { app } = JSON.parse(readFileSync(`${copy}.worker.json`, "utf8")) as Noted;
    expect(app).toEqual({ pid: process.pid, started: await processStartStamp(process.pid) });
  }, testLimit(30_000));

  it("goes on when this run of the app closes, is kept from a discard, and stops on Hands off", async () => {
    const { repo, copies } = await makeRig();
    const safety = { handsOff: false };
    const openApp = (): MissionControl =>
      new MissionControl(repo, () => undefined, {
        isolatedWorkspace: new IsolatedWorkspaceManager({
          runtimeDir: copies,
          workspaceDir: repo,
          preservePendingWorktreesOnDispose: true,
        }),
        preserveUnmergedWorktreesOnStop: true,
        getSafetyState: () => safety,
      });
    const missions = openApp();
    missions.start("busy", "node -e 0", { missionId: "busy", isolateWorktree: true, mutating: true });
    await missions.waitForMission("busy");
    const copy = missions.get("busy")?.worktree?.worktreePath ?? "";
    writeFileSync(join(copy, "half.txt"), "half\n");
    const app = await openProgram();
    const worker = await openProgram();
    await noteFor(copy, worker.pid, app.pid);

    const second = openApp();
    await second.stopAll();
    expect(processIsAlive(worker.pid)).toBe(true);
    const third = openApp();
    await third.restorePersistedWorktrees();
    expect(await third.workerState("busy")).toBe("running");
    expect(await third.cleanupWorktree("busy")).toMatchObject({
      ok: false,
      removedWorktree: false,
      reason: expect.stringMatching(/open a second time.*Stop it there/s) as unknown,
    });
    expect(existsSync(join(copy, "half.txt"))).toBe(true);
    expect(processIsAlive(worker.pid)).toBe(true);

    // "Hands off" means every worker there is.
    safety.handsOff = true;
    await third.stopAll();
    await waitFor(() => expect(processIsAlive(worker.pid)).toBe(false));
    expect(readFileSync(join(copy, "half.txt"), "utf8")).toBe("half\n");
    safety.handsOff = false;
    expect(await third.cleanupWorktree("busy")).toMatchObject({ ok: true, removedWorktree: true });
  }, testLimit(60_000));
});

describe("a job started again under the name of an earlier one", () => {
  it("says where the earlier work waits, and starts once that is merged or discarded", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "fix", repoPath: repo });
    writeFileSync(join(wt.worktreePath, "work.txt"), "work\n");
    const again = mgr.createWorktree({ missionId: "fix", repoPath: repo });
    await expect(again).rejects.toThrow(
      /"fix" already exists, and its work waits for you in the Workbench\. Merge or discard it there and start this job again, or give this job another name\./,
    );
    await expect(again).rejects.toThrow(wt.worktreePath);
    expect(readFileSync(join(wt.worktreePath, "work.txt"), "utf8")).toBe("work\n");
    expect((await mgr.cleanupWorktree("fix")).ok).toBe(true);
    expect((await mgr.createWorktree({ missionId: "fix", repoPath: repo })).worktreePath).not.toBe("");
  }, testLimit(30_000));

  it("says to wait while the earlier one is at work", async () => {
    const { repo, manager } = await makeRig();
    const mgr = manager();
    const wt = await mgr.createWorktree({ missionId: "fix", repoPath: repo });
    const worker = await openProgram();
    await noteFor(wt.worktreePath, worker.pid, process.pid);
    await expect(mgr.createWorktree({ missionId: "fix", repoPath: repo })).rejects.toThrow(
      /still at work\. Wait until it has finished/,
    );
  }, testLimit(30_000));

  it("keeps a branch of that name that has no copy any more, and says so", async () => {
    const { repo, manager } = await makeRig();
    git(repo, "branch", "astra/mission-fix");
    const mgr = manager();
    await expect(mgr.createWorktree({ missionId: "fix", repoPath: repo })).rejects.toThrow(
      /branch "astra\/mission-fix" of an earlier job.*already exists.*git branch -D astra\/mission-fix/s,
    );
    expect(git(repo, "branch", "--list", "astra/*")).toContain("astra/mission-fix");
    expect(readdirSync(join(repo, "..", "copies", "git-worktrees"))).toEqual([]);
    git(repo, "branch", "-D", "astra/mission-fix");
    expect((await mgr.createWorktree({ missionId: "fix", repoPath: repo })).state).toBe("active");
  }, testLimit(30_000));
});
