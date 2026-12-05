/**
 * The isolated workspace for real, through AstraDaemon and its own workspace manager: a display
 * server is started, a program is put in it, its picture is read, input is sent to it, the user
 * takes over and hands back, and it is stopped. Nothing here is a stand-in.
 *
 * Skipped, with the reason on stderr, where no backend is installed; fails instead in CI on
 * Linux, where the workflow installs Xvfb (see tests/helpers/workspaceRealDisplay.ts).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildXauthorityFile,
  X_CAPTURE_PYTHON_SCRIPT,
} from "../../../src/core/workspaceXDisplay.ts";
import { userCacheDir } from "../../../src/core/transientDirs.ts";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { requireBwrap } from "../../helpers/bwrap.ts";
import {
  decodeRgbPng,
  listXWindowTitles,
  requireRealWorkspace,
  X_TEST_CLIENT_PYTHON,
} from "../../helpers/workspaceRealDisplay.ts";

const cleanups: (() => Promise<void>)[] = [];
/** Processes this file started itself, to be ended by PID if a test fails half-way. */
const ownChildren: ChildProcess[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (ownChildren.length > 0) {
    const child = ownChildren.pop();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** The numeric entries of /proc whose `file` satisfies `test`. Written apart from the app's own finder. */
async function processesWhere(
  file: "environ" | "cmdline",
  test: (parts: string[]) => boolean,
): Promise<number[]> {
  const found: number[] = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const parts = (await readFile(`/proc/${name}/${file}`, "utf8")).split("\0");
      if (test(parts)) found.push(Number(name));
    } catch {
      // gone, or not ours to read
    }
  }
  return found;
}

/** Every process that runs with this workspace's runtime folder: all of the workspace. */
function workspaceProcesses(socketDir: string): Promise<number[]> {
  return processesWhere("environ", (env) => env.includes(`XDG_RUNTIME_DIR=${socketDir}`));
}

/** The workspace's watchdog: the one process that names the folder on its command line. */
function watchdogProcesses(socketDir: string): Promise<number[]> {
  return processesWhere(
    "cmdline",
    (args) => args.includes("astra-workspace-watchdog") && args.includes(socketDir),
  );
}

/** Field 3 (state) and 4 (parent) of /proc/<pid>/stat, which any user may read. */
async function statOf(pid: number): Promise<{ state: string; parent: number } | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    return { state: fields[0] ?? "", parent: Number(fields[1]) };
  } catch {
    return null;
  }
}

/**
 * The processes whose parent is `parent`. Everything a workspace starts is started by the
 * process that owns it, so this sees all of it, including a display server whose environment
 * the kernel will not show (KWin installed with file capabilities).
 */
async function childrenOf(parent: number): Promise<number[]> {
  const found: number[] = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    if ((await statOf(Number(name)))?.parent === parent) found.push(Number(name));
  }
  return found;
}

/** Still running: there, and not merely waiting to be collected by its parent. */
async function stillRunning(pids: readonly number[]): Promise<number[]> {
  const running: number[] = [];
  for (const pid of pids) {
    const stat = await statOf(pid);
    if (stat !== null && stat.state !== "Z") running.push(pid);
  }
  return running;
}

async function waitUntilGone(
  what: string,
  pids: readonly number[],
  timeoutMs = 5000,
): Promise<void> {
  await waitFor(
    what,
    async () => ((await stillRunning(pids)).length === 0 ? true : null),
    timeoutMs,
  );
}

async function waitFor<T>(
  what: string,
  read: () => Promise<T | null>,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Whether an X display can be reached from here, by its socket file or by the abstract socket
 * of the same name. Run inside a sandbox with its own network namespace, the host's display
 * (often only an abstract socket) cannot be, and a display server started in it may take the
 * same number without touching the host's.
 */
async function xDisplayReachable(display: string | undefined): Promise<boolean> {
  const number = /^:(\d+)(?:\.\d+)?$/.exec(display ?? "")?.[1];
  if (number === undefined) return false;
  for (const path of [`/tmp/.X11-unix/X${number}`, `\0/tmp/.X11-unix/X${number}`]) {
    const reached = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ path });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (reached) return true;
  }
  return false;
}

/** An X lock or socket file found before the workspace started. */
interface XFileBefore {
  /** What a lock said (its owner's process number); empty for a socket. */
  content: string;
  /** Whether the server it names was running then (for a socket, its display's lock's). */
  ownerAlive: boolean;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The X lock and socket files there are now, with what each lock says, to tell ours apart. */
async function xFilesNow(): Promise<Map<string, XFileBefore>> {
  const files = new Map<string, XFileBefore>();
  const liveDisplays = new Set<string>();
  for (const name of await readdir("/tmp").catch(() => [])) {
    const number = /^\.X(\d+)-lock$/.exec(name)?.[1];
    if (number === undefined) continue;
    const content = await readFile(`/tmp/${name}`, "utf8").catch(() => "");
    const ownerAlive = processAlive(Number(content.trim()));
    if (ownerAlive) liveDisplays.add(number);
    files.set(`/tmp/${name}`, { content, ownerAlive });
  }
  for (const name of await readdir("/tmp/.X11-unix").catch(() => [])) {
    const number = /^X(\d+)$/.exec(name)?.[1];
    files.set(`/tmp/.X11-unix/${name}`, {
      content: "",
      ownerAlive: number !== undefined && liveDisplays.has(number),
    });
  }
  return files;
}

/**
 * The display's lock and socket files are gone, unless they were there before the workspace
 * started. Those of a server that was running then (such as the host's) are as they were; those
 * a crash left may have been taken over and cleared by the workspace's server, but a lock still
 * there was not rewritten (a socket still there cannot be told from its own).
 */
async function expectXFilesCleared(
  display: string,
  before: Map<string, XFileBefore>,
): Promise<void> {
  const number = display.slice(1);
  for (const path of [`/tmp/.X11-unix/X${number}`, `/tmp/.X${number}-lock`]) {
    const was = before.get(path);
    const isLock = path.endsWith("-lock");
    if (was === undefined) {
      expect(existsSync(path), path).toBe(false);
    } else if (was.ownerAlive) {
      if (isLock) expect(await readFile(path, "utf8").catch(() => null), path).toBe(was.content);
      else expect(existsSync(path), path).toBe(true);
    } else if (isLock && existsSync(path)) {
      expect(await readFile(path, "utf8"), path).toBe(was.content);
    }
  }
}

/** Runs the app's own picture reader against a display; rejects with what it wrote to stderr. */
function readPictureOf(env: Record<string, string>, args: readonly string[]): Promise<string> {
  return new Promise((resolveRead, rejectRead) => {
    execFile(
      "python3",
      ["-I", "-c", X_CAPTURE_PYTHON_SCRIPT, ...args],
      { env, timeout: 8000, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) rejectRead(new Error(stderr.trim() || error.message));
        else resolveRead(stdout);
      },
    );
  });
}

/** Every entry called `name` anywhere under `dir`. */
async function entriesNamed(dir: string, name: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.name === name) found.push(path);
    if (entry.isDirectory()) found.push(...(await entriesNamed(path, name)));
  }
  return found;
}

interface WorkspaceResult {
  id: string;
  backend: string;
  state: string;
  control: string;
  display?: string;
  waylandDisplay?: string;
  socketDir?: string;
  profileDir?: string;
  width: number;
  height: number;
  env: Record<string, string>;
}

const TITLE = "astra-real-workspace-test-window";
const ORANGE = "255,136,0";

async function startDaemon(
  root: string,
): Promise<{ daemon: AstraDaemon; client: DaemonIpcClient }> {
  const socketPath = join(root, "daemon.sock");
  const tokenFile = join(root, "daemon.token");
  const daemon = new AstraDaemon({
    socketPath,
    tokenFile,
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    startIpcServer: true,
    skipBackgroundTimers: true,
  });
  // Nothing is registered by hand: the workspace manager is the one the daemon builds itself.
  await daemon.start();
  cleanups.push(() => daemon.stop());
  const client = new DaemonIpcClient({ socketPath, tokenFile });
  cleanups.push(() => client.close());
  return { daemon, client };
}

describe("isolated workspace on a real display, through AstraDaemon", () => {
  it("shows a program's window in the picture, sends it input only under the right control, and leaves nothing behind", async (ctx) => {
    const availability = await requireRealWorkspace(ctx);
    await requireBwrap(ctx);
    const root = await makeTempDir("astra-ws-real-");
    const programDir = join(root, "program");
    const outDir = join(root, "out");
    await mkdir(join(root, "workspace"), { recursive: true });
    await mkdir(programDir, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(join(programDir, "window.py"), X_TEST_CLIENT_PYTHON, "utf8");
    const eventsLog = join(outDir, "events.log");
    const { client } = await startDaemon(root);
    // The daemon runs in this process, so what the workspace starts are children of it.
    const childrenBefore = new Set(await childrenOf(process.pid));
    const hostDisplay = process.env["DISPLAY"];
    const hostReachable = await xDisplayReachable(hostDisplay);
    const xBefore = await xFilesNow();

    const reported = (await client.call("workspace.availability")) as { backend?: string };
    expect(reported.backend).toBe(availability.backend);

    // --- start the workspace with a trivial program in it
    const ws = (await client.call("workspace.create", {
      name: "real-display",
      width: 800,
      height: 600,
      mounts: [
        { hostPath: programDir, containerPath: "/mounts/program", readOnly: true },
        { hostPath: outDir, containerPath: "/mounts/out", readOnly: false },
      ],
      appCommand: "python3",
      appArgs: [
        "-I",
        "/mounts/program/window.py",
        TITLE,
        "/mounts/out/events.log",
        "100",
        "120",
        "300",
        "200",
        "ff8800",
      ],
    })) as WorkspaceResult;
    expect(["xvfb", "kwin-xwayland"]).toContain(ws.backend);
    expect(ws.backend).toBe(availability.backend);
    expect(ws.display).toMatch(/^:\d+$/);
    const display = ws.display ?? "";
    const socketDir = ws.socketDir ?? "";
    const profileDir = ws.profileDir ?? "";
    expect(socketDir).not.toBe("");
    // Its working folder is in the user's cache folder, never under her data folder.
    expect(profileDir.startsWith(userCacheDir())).toBe(true);
    expect(profileDir.startsWith(join(root, "data"))).toBe(false);

    // It is another display than the one this test runs on, and its environment names no
    // Wayland display at all: a program started with it cannot land on the host's. (A host
    // display this test cannot reach, as in a sandbox without the host's network, is not one
    // a program could land on, and may share the number.)
    if (hostReachable) expect(display).not.toBe(hostDisplay);
    expect(ws.env["DISPLAY"]).toBe(display);
    expect(ws.env["WAYLAND_DISPLAY"]).toBeUndefined();
    expect(ws.env["XDG_RUNTIME_DIR"]).toBe(socketDir);
    expect(ws.env["XAUTHORITY"]).toBe(join(socketDir, "Xauthority"));

    const readEvents = async (): Promise<string[]> =>
      existsSync(eventsLog) ? (await readFile(eventsLog, "utf8")).split("\n").filter(Boolean) : [];
    const ready = await waitFor("the program's window", async () => {
      const lines = await readEvents();
      return lines.find((line) => line.startsWith("ready ")) ?? null;
    });
    // The program runs in a sandbox that holds the workspace's display socket and no other:
    // not the host's X sockets, and no runtime folder a Wayland socket could be found in.
    expect(ready).toBe(
      `ready display=${display} wayland= runtime= sockets=X${display.slice(1)} home=/work`,
    );

    // Recorded now, by PID, to be checked after the stop: what this process started for the
    // workspace (the display server, the sandbox holding the program, the watchdog), and
    // whatever else runs with the workspace's runtime folder.
    const startedPids = (await childrenOf(process.pid)).filter((pid) => !childrenBefore.has(pid));
    expect(startedPids.length).toBeGreaterThanOrEqual(3);
    const withRuntimeDir = await workspaceProcesses(socketDir);
    expect(withRuntimeDir.length).toBeGreaterThanOrEqual(2);
    const watchdogs = await watchdogProcesses(socketDir);
    expect(watchdogs).toHaveLength(1);
    expect(startedPids).toContain(watchdogs[0]);

    // --- the window list, read from inside the workspace
    expect(await listXWindowTitles(ws.env)).toContain(TITLE);

    // --- the display lets in only a holder of its cookie: with none, or with another one,
    // its windows cannot be listed and its picture cannot be read
    const noCookie = {
      PATH: ws.env["PATH"] ?? "/usr/bin:/bin",
      DISPLAY: display,
      HOME: join(root, "no-such-home"),
    };
    await expect(listXWindowTitles(noCookie)).rejects.toThrow(/cannot open display/);
    const otherCookie = join(root, "other-cookie");
    await writeFile(otherCookie, buildXauthorityFile(randomBytes(16)), { mode: 0o600 });
    const wrongCookie = { ...noCookie, XAUTHORITY: otherCookie };
    await expect(listXWindowTitles(wrongCookie)).rejects.toThrow(/cannot open display/);
    const stolen = join(root, "stolen.raw");
    await expect(readPictureOf(wrongCookie, [stolen, "480000"])).rejects.toThrow(
      /cannot open the isolated display/,
    );
    expect(existsSync(stolen)).toBe(false);

    // --- a display larger than the reader is told to expect is refused before any of it is read
    const tooBig = join(root, "too-big.raw");
    await expect(readPictureOf(ws.env, [tooBig, "479999"])).rejects.toThrow(/800x600.*larger than/);
    expect(existsSync(tooBig)).toBe(false);

    // --- the picture is the display's own: the window's colour where the window is
    expect(((await client.call("workspace.watch", { id: ws.id })) as WorkspaceResult).state).toBe(
      "user_watching",
    );
    const frame = (await client.call("workspace.frame", { id: ws.id })) as {
      mimeType: string;
      base64: string;
      width: number;
      height: number;
    };
    expect(frame).toMatchObject({ mimeType: "image/png", width: 800, height: 600 });
    const picture = decodeRgbPng(frame.base64);
    expect([picture.width, picture.height]).toEqual([800, 600]);
    expect(picture.pixel(150, 170)).toBe(ORANGE); // inside the window
    expect(picture.pixel(399, 319)).toBe(ORANGE); // its last pixel
    expect(picture.pixel(400, 320)).not.toBe(ORANGE); // just past its corner
    expect(picture.pixel(700, 500)).not.toBe(ORANGE);

    // --- input: refused until the user takes over, then it reaches the program
    const click = { kind: "pointer_click", x: 150, y: 170 };
    await expect(client.call("workspace.input", { id: ws.id, event: click })).rejects.toThrow(
      /takeover/i,
    );
    expect((await readEvents()).filter((line) => !line.startsWith("ready "))).toEqual([]);

    const taken = (await client.call("workspace.takeover", { id: ws.id })) as WorkspaceResult;
    expect(taken.control).toBe("user_control");
    await client.call("workspace.input", { id: ws.id, event: click });
    await client.call("workspace.input", { id: ws.id, event: { kind: "key", key: "a" } });
    await client.call("workspace.input", { id: ws.id, event: { kind: "type", text: "ok" } });
    const received = await waitFor("the input to arrive", async () => {
      const lines = (await readEvents()).filter((line) => !line.startsWith("ready "));
      return lines.length >= 4 ? lines : null;
    });
    expect(received).toEqual(["button 1 150 170", "key a", "key o", "key k"]);

    // A key the display's keyboard does not have is refused with the reason, and types nothing.
    await expect(
      client.call("workspace.input", { id: ws.id, event: { kind: "type", text: "a中" } }),
    ).rejects.toThrow(/no key for: U4E2D/);

    // --- hand back: the user's input is refused again
    const handed = (await client.call("workspace.handback", { id: ws.id })) as WorkspaceResult;
    expect(handed.control).toBe("agent_control");
    await expect(client.call("workspace.input", { id: ws.id, event: click })).rejects.toThrow(
      /takeover/i,
    );
    await new Promise((r) => setTimeout(r, 300));
    expect((await readEvents()).filter((line) => !line.startsWith("ready "))).toEqual(received);

    // --- the display this test itself runs on was not touched: the window is not on it
    if (hostDisplay && hostReachable) {
      const hostEnv: Record<string, string> = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
      for (const key of ["DISPLAY", "XAUTHORITY", "HOME"] as const) {
        const value = process.env[key];
        if (value) hostEnv[key] = value;
      }
      const hostTitles = await listXWindowTitles(hostEnv).catch(() => null);
      if (hostTitles === null) {
        process.stderr.write("[workspace] host X display could not be read; host check not run\n");
      } else {
        expect(hostTitles).not.toContain(TITLE);
      }
    } else {
      process.stderr.write(
        "[workspace] no host X display reachable here; host window check not run\n",
      );
    }

    // --- stop: every process it started is gone, and so is every file it made
    const stopped = (await client.call("workspace.stop", { id: ws.id })) as WorkspaceResult;
    expect(stopped.state).toBe("stopped");
    expect(await workspaceProcesses(socketDir)).toEqual([]);
    expect(await stillRunning(withRuntimeDir)).toEqual([]);
    // The watchdog is dismissed last and not waited for; it is gone a moment later.
    await waitUntilGone("everything the workspace started to end", startedPids);
    expect(await watchdogProcesses(socketDir)).toEqual([]);
    expect(existsSync(socketDir)).toBe(false);
    expect(existsSync(profileDir)).toBe(false);
    await expectXFilesCleared(display, xBefore);
    const listed = (await client.call("workspace.list")) as { workspaces: unknown[] };
    expect(listed.workspaces).toEqual([]);
    await expect(client.call("workspace.frame", { id: ws.id })).rejects.toThrow(/stopped/i);
  }, 60_000);

  it("says it is the program that could not be started, not the system, and leaves nothing behind", async (ctx) => {
    await requireRealWorkspace(ctx);
    await requireBwrap(ctx);
    const root = await makeTempDir("astra-ws-real-badprog-");
    await mkdir(join(root, "workspace"), { recursive: true });
    const { client } = await startDaemon(root);
    const childrenBefore = new Set(await childrenOf(process.pid));
    // An id of this test's own, so that what is left of it can be told from anything else.
    const id = `zq${randomBytes(2).toString("hex")}-no-such-program`;

    const failure = (await client
      .call("workspace.create", {
        id,
        width: 640,
        height: 480,
        appCommand: "astra-no-such-program-anywhere",
      })
      .catch((err: unknown) => err)) as Error;
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/astra-no-such-program-anywhere/);
    expect(failure.message).toMatch(/could not be started in the workspace/);
    expect(failure.message).not.toMatch(/not available on this system/);
    expect(failure.message).not.toMatch(/did not start/);

    const listed = (await client.call("workspace.list")) as { workspaces: unknown[] };
    expect(listed.workspaces).toEqual([]);
    // The display that was started for it is gone again, with its watchdog and its folders.
    await waitFor("everything started for it to end", async () => {
      const left = (await childrenOf(process.pid)).filter((pid) => !childrenBefore.has(pid));
      return (await stillRunning(left)).length === 0 ? true : null;
    });
    expect(await entriesNamed(root, id)).toEqual([]);
    for (const base of new Set([process.env["XDG_RUNTIME_DIR"] ?? "/tmp", "/tmp"])) {
      const left = (await readdir(base).catch(() => [])).filter((name) =>
        name.startsWith(`anws-${id.slice(0, 6)}-`),
      );
      expect(left).toEqual([]);
    }
  }, 60_000);

  it("ends an open workspace when the daemon stops", async (ctx) => {
    await requireRealWorkspace(ctx);
    const root = await makeTempDir("astra-ws-real-stop-");
    await mkdir(join(root, "workspace"), { recursive: true });
    const { daemon, client } = await startDaemon(root);
    const childrenBefore = new Set(await childrenOf(process.pid));
    const xBefore = await xFilesNow();
    const ws = (await client.call("workspace.create", {
      name: "left-open",
      width: 640,
      height: 480,
    })) as WorkspaceResult;
    const socketDir = ws.socketDir ?? "";
    const display = ws.display ?? "";
    const startedPids = (await childrenOf(process.pid)).filter((pid) => !childrenBefore.has(pid));
    // The display server and the watchdog, at the least.
    expect(startedPids.length).toBeGreaterThanOrEqual(2);

    await client.close();
    await daemon.stop();

    expect(await workspaceProcesses(socketDir)).toEqual([]);
    await waitUntilGone("everything the workspace started to end", startedPids);
    expect(await watchdogProcesses(socketDir)).toEqual([]);
    expect(existsSync(socketDir)).toBe(false);
    expect(existsSync(ws.profileDir ?? "")).toBe(false);
    await expectXFilesCleared(display, xBefore);
  }, 60_000);

  it("is cleaned up by its watchdog when the process that owns it is killed outright", async (ctx) => {
    await requireRealWorkspace(ctx);
    const root = await makeTempDir("astra-ws-real-kill-");
    const xBefore = await xFilesNow();
    const host = spawn(
      process.execPath,
      [join(import.meta.dirname, "..", "..", "helpers", "workspaceCrashHost.ts"), join(root, "rt")],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    ownChildren.push(host);
    let stdout = "";
    let stderr = "";
    host.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    host.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const info = await waitFor(
      "the workspace host to report",
      async () => {
        if (host.exitCode !== null) throw new Error(`Workspace host exited early: ${stderr}`);
        const line = stdout.split("\n").find((l) => l.startsWith("{"));
        return line
          ? (JSON.parse(line) as {
              pid: number;
              display: string;
              socketDir: string;
              profileDir: string;
            })
          : null;
      },
      30_000,
    );
    // Everything the host process started for its workspace, by PID.
    const startedPids = await childrenOf(info.pid);
    expect(startedPids.length).toBeGreaterThanOrEqual(2);
    expect(existsSync(info.socketDir)).toBe(true);

    // No chance to clean up: this is the kernel ending the process.
    host.kill("SIGKILL");

    // The watchdog ends them and then itself: it is one of the recorded processes.
    await waitUntilGone("the watchdog to end everything the host started", startedPids, 10_000);
    expect(await workspaceProcesses(info.socketDir)).toEqual([]);
    expect(await watchdogProcesses(info.socketDir)).toEqual([]);
    expect(existsSync(info.socketDir)).toBe(false);
    expect(existsSync(info.profileDir)).toBe(false);
    await expectXFilesCleared(info.display, xBefore);
  }, 60_000);
});
