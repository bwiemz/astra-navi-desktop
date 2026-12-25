import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { processIsAlive } from "../src/core/cryptoPrimitives.ts";
import { processStartStamp } from "../src/core/processStamp.ts";
import { runCommand, stopLeftCommand } from "../src/core/shell.ts";
import { WorktreeWorkers } from "../src/core/worktreeWorkers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { waitFor } from "./helpers/waitFor.ts";

/** Which process is which after the app was started anew, and stopping one it left behind. */

const started: ChildProcess[] = [];

afterEach(async () => {
  for (const child of started.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const gone = new Promise((resolvePromise) => child.once("exit", resolvePromise));
    child.kill("SIGKILL");
    await gone;
  }
});

async function idleProcess(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  started.push(child);
  await new Promise((resolvePromise) => child.once("spawn", resolvePromise));
  if (child.pid === undefined) throw new Error("Expected a process");
  return child.pid;
}

describe("processStartStamp", () => {
  it("stays the same for one process and is gone with it", async () => {
    const pid = await idleProcess();
    const stamp = await processStartStamp(pid);
    expect(stamp).toMatch(/\S/);
    expect(await processStartStamp(pid)).toBe(stamp);
    expect(await processStartStamp(process.pid)).not.toBe(stamp);
    const child = started[0];
    child?.kill("SIGKILL");
    await waitFor(async () => expect(await processStartStamp(pid)).toBeNull());
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(await processStartStamp(bad)).toBeNull();
  }, testLimit(30_000));

  it.skipIf(process.platform === "win32" || !existsSync("/bin/ps"))(
    "asks ps where there is no /proc",
    async () => {
      const pid = await idleProcess();
      const stamp = await processStartStamp(pid, "darwin");
      expect(stamp).toMatch(/\d\d:\d\d:\d\d \d{4}$/);
      expect(await processStartStamp(pid, "darwin")).toBe(stamp);
      expect(await processStartStamp(999_999_999, "darwin")).toBeNull();
    },
    testLimit(30_000),
  );

  it("asks Windows' own PowerShell for that process alone, and says nothing when it can't", async () => {
    const root = process.env["SystemRoot"];
    process.env["SystemRoot"] = "C:\\Windows";
    try {
      const asked: Array<[string, string]> = [];
      const stamp = await processStartStamp(4321, "win32", (program, args) => {
        asked.push([program, args.at(-1) ?? ""]);
        return Promise.resolve("133800000000000000\r\n");
      });
      expect(stamp).toBe("133800000000000000");
      expect(asked).toHaveLength(1);
      expect(asked[0]?.[0]).toMatch(/^C:\\Windows\\System32\\.*\\powershell\.exe$/i);
      expect(asked[0]?.[1]).toContain("Get-Process -Id 4321 ");
      const fails = (): Promise<string> => Promise.reject(new Error("not allowed here"));
      expect(await processStartStamp(4321, "win32", fails)).toBeNull();
      expect(await processStartStamp(4321, "win32", () => Promise.resolve("  "))).toBeNull();
    } finally {
      if (root === undefined) delete process.env["SystemRoot"];
      else process.env["SystemRoot"] = root;
    }
  });
});

describe("stopLeftCommand", () => {
  it("ends a command with what it started, and nothing for a number that is no command", async () => {
    const node = `"${process.execPath}"`;
    const child = `setInterval(()=>{},1000);console.log('child '+process.pid)`;
    const other = await idleProcess();
    let pid = 0;
    const running = runCommand(`${node} -e "${child}" && ${node} -e "${child}"`, {
      cwd: process.cwd(),
      timeoutMs: 60_000,
      onStarted: (number) => {
        pid = number;
      },
    });
    expect(pid).toBeGreaterThan(1);
    expect(processIsAlive(pid)).toBe(true);
    for (const wrong of [0, 1, -1, Number.NaN]) await stopLeftCommand(wrong);
    expect(processIsAlive(pid)).toBe(true);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    await stopLeftCommand(pid);
    // Its output closes only once the child is gone as well.
    const result = await running;
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(processIsAlive(other)).toBe(true);
  }, testLimit(30_000));
});

describe("WorktreeWorkers", () => {
  it("leaves no note of a worker that ended while it was being noted", async () => {
    const folder = await mkdtemp(join(tmpdir(), "astra-worker-note-"));
    try {
      const copy = join(folder, "copy");
      const note = `${copy}.worker.json`;
      const workers = new WorktreeWorkers();
      const noting = workers.note(copy, process.pid);
      await workers.forget(copy);
      await noting;
      expect(existsSync(note)).toBe(false);

      // One that goes on is known to the next run of the app, and never to be another program.
      await workers.note(copy, process.pid);
      expect(readFileSync(note, "utf8")).toContain(`"pid":${process.pid}`);
      expect(await new WorktreeWorkers().leftoverState(copy)).toBe("running");
      expect(await new WorktreeWorkers().leftoverState(join(folder, "other"))).toBe("ended");
      await workers.forget(copy);
      expect(existsSync(note)).toBe(false);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, testLimit(30_000));
});
