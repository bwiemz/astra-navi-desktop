import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LinuxPlatformAdapter } from "../src/core/platform/linux.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { childrenStillRunning } from "./helpers/testHome.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Putting her away leaves nothing she started running: her hands' helper has exited, and a
 * desktop command she was still waiting on (a window list, pw-dump) is stopped, by the time
 * the adapter's dispose() or the daemon's stop() returns. A stop that returned first left
 * them running past it (into the next test's home, in the suite).
 */

const HANDS_SCRIPT = resolve(import.meta.dirname, "..", "hands", "hands.py");
const realPath = process.env["PATH"] ?? "";
const folders: string[] = [];

function folder(): string {
  const made = mkdtempSync(join(tmpdir(), "astra-stop-leaves-"));
  folders.push(made);
  return made;
}

afterEach(() => {
  process.env["PATH"] = realPath;
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

/** What was started since `before` and still runs: its program and the file it ran. */
function startedSince(before: ReadonlySet<ChildProcess>): string[] {
  return childrenStillRunning()
    .filter((child) => !before.has(child))
    .map((child) =>
      child.spawnargs.map((arg) => basename(arg).split("\n")[0]?.slice(0, 40) ?? "").join(" "),
    );
}

/**
 * Puts a stand-in for `program` first on PATH: it notes that it started, then waits a minute
 * (`deaf`: ignoring the polite stop). Returns the note's path.
 */
function slowStandIn(program: string, deaf = false): string {
  const bin = folder();
  const started = join(bin, `${program}.started`);
  const path = join(bin, program);
  const waits = deaf ? "trap '' TERM\nwhile :; do sleep 0.1; done" : "exec sleep 60";
  writeFileSync(path, `#!/bin/sh\n: > '${started}'\n${waits}\n`);
  chmodSync(path, 0o755);
  process.env["PATH"] = `${bin}:${realPath}`;
  return started;
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Gave up waiting for ${what}.`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

describe.runIf(process.platform === "linux")("putting her away leaves nothing running", () => {
  it("the Linux adapter's dispose() resolves once her hands' helper has exited", async () => {
    const adapter = new LinuxPlatformAdapter({ scriptDir: folder(), handsScript: HANDS_SCRIPT });
    const before = new Set(childrenStillRunning());
    await adapter.abilities();
    expect(startedSince(before)).not.toEqual([]);

    await adapter.dispose();

    expect(startedSince(before)).toEqual([]);
  });

  it("dispose() stops a pw-dump the adapter is still waiting on", async () => {
    const started = slowStandIn("pw-dump");
    const adapter = new LinuxPlatformAdapter({ scriptDir: folder(), handsScript: HANDS_SCRIPT });
    const before = new Set(childrenStillRunning());
    const streams = adapter.audioLoopback.listStreams();
    await until(() => existsSync(started), "the stand-in pw-dump to start");

    await adapter.dispose();

    expect(startedSince(before)).toEqual([]);
    await expect(streams).resolves.toEqual([]);
  });

  it(
    "dispose() kills outright a command that ignores the stop, then returns",
    async () => {
      const started = slowStandIn("pw-dump", true);
      const adapter = new LinuxPlatformAdapter({ scriptDir: folder(), handsScript: HANDS_SCRIPT });
      const before = new Set(childrenStillRunning());
      const streams = adapter.audioLoopback.listStreams();
      await until(() => existsSync(started), "the stand-in pw-dump to start");

      const asked = Date.now();
      await adapter.dispose();

      expect(startedSince(before)).toEqual([]);
      // About 2 s (the kill outright); without it, dispose() never returned.
      expect(Date.now() - asked).toBeLessThan(8_000);
      await expect(streams).resolves.toEqual([]);
    },
    testLimit(15_000),
  );

  it("dispose() stops a window-list probe the adapter is still waiting on", async () => {
    const started = slowStandIn("python3");
    const adapter = new LinuxPlatformAdapter({
      scriptDir: folder(),
      handsScript: HANDS_SCRIPT,
      // A Wayland session that is neither KDE, Hyprland nor Sway: the window list comes from
      // the accessibility probe, a python3 run.
      env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-stand-in" },
    });
    const before = new Set(childrenStillRunning());
    const layout = adapter.windowManager.layout();
    const stopped = expect(layout).rejects.toThrow(/aborted/);
    await until(() => existsSync(started), "the stand-in window-list probe to start");

    await adapter.dispose();

    expect(startedSince(before)).toEqual([]);
    await stopped;
  });

  it("the daemon's stop() returns once her hands' helper has exited", async () => {
    const dir = folder();
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    const before = new Set(childrenStillRunning());
    await daemon.start();
    // What her start-up asks her hands (without the background timers, asked here).
    await daemon.getPlatformAdapter()?.abilities?.();
    const helper = (): string[] =>
      startedSince(before).filter(
        (run) => run.includes("hands.py") || run.includes("linux-hands"),
      );
    expect(helper()).not.toEqual([]);

    await daemon.stop();

    expect(helper()).toEqual([]);
  });
});
