/**
 * The parts of a real isolated X display that can be checked without a display server: the
 * scripts it runs, the access cookie, the picture encoding, the sandbox a program is put in,
 * and the watchdog that cleans up when the app is killed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildIsolatedInputPythonScript,
  buildWorkspaceSandboxArgs,
} from "../src/core/isolatedWorkspace.ts";
import {
  buildXauthorityFile,
  encodeXImageAsPng,
  endProcessesByEnvEntry,
  findProcessesByEnvEntry,
  processStartTime,
  readDisplayNumber,
  removeStaleXDisplayFiles,
  WORKSPACE_WATCHDOG_SCRIPT,
  workspaceProcessMarker,
  X_CAPTURE_PYTHON_SCRIPT,
  MAX_X_IMAGE_PIXELS,
  XImageHeaderSchema,
} from "../src/core/workspaceXDisplay.ts";
import { decodeRgbPng } from "./helpers/workspaceRealDisplay.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
/** Processes this file started, ended by PID afterwards whatever the test did. */
const started: ChildProcess[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const child = started.pop();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A process of this test's own that does nothing, with the given runtime folder in its environment. */
function sleeper(runtimeDir: string): ChildProcess {
  const child = spawn("sleep", ["60"], {
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", XDG_RUNTIME_DIR: runtimeDir },
    stdio: "ignore",
    detached: true,
  });
  started.push(child);
  return child;
}

function exited(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit(true);
    });
  });
}

/** Every `x11.Xname(` and `xtst.Xname(` the script calls, and those it declared `argtypes` for. */
function xCalls(script: string): { called: string[]; declared: Set<string> } {
  const called = new Set<string>();
  const declared = new Set<string>();
  for (const match of script.matchAll(/\b(x11|xtst)\.(X\w+)\.argtypes\s*=/g)) {
    declared.add(`${match[1]}.${match[2]}`);
  }
  for (const match of script.matchAll(/\b(x11|xtst)\.(X\w+)\(/g)) {
    called.add(`${match[1]}.${match[2]}`);
  }
  return { called: [...called].sort(), declared };
}

const onLinux = process.platform === "linux";

describe("the scripts an isolated X display is driven with", () => {
  it("declare the argument types of every X call they make, so the display pointer is never cut to 32 bits", () => {
    const scripts = [
      X_CAPTURE_PYTHON_SCRIPT,
      buildIsolatedInputPythonScript({ kind: "pointer_click", x: 5, y: 5 }, 800, 600),
      buildIsolatedInputPythonScript({ kind: "key", keys: ["Control", "c"] }, 800, 600),
      buildIsolatedInputPythonScript({ kind: "type", text: "Hi!" }, 800, 600),
      buildIsolatedInputPythonScript({ kind: "scroll", deltaY: -3 }, 800, 600),
    ];
    for (const script of scripts) {
      const { called, declared } = xCalls(script);
      expect(called.length).toBeGreaterThan(3);
      expect(called.filter((name) => !declared.has(name))).toEqual([]);
    }
    // The two calls the earlier script made untyped, and crashed in.
    const input = xCalls(scripts[1] ?? "");
    expect(input.called).toContain("x11.XCloseDisplay");
    expect(input.called).toContain("x11.XSync");
  });

  it("resolve every key before pressing any, and refuse with a reason when the display has no key for one", () => {
    const script = buildIsolatedInputPythonScript({ kind: "type", text: "a中" }, 800, 600);
    const check = script.indexOf("the isolated display has no key for");
    const firstPress = script.indexOf("xtst.XTestFakeKeyEvent(dpy");
    expect(check).toBeGreaterThan(0);
    expect(firstPress).toBeGreaterThan(check);
    expect(script).toContain("U4E2D");
    expect(script.slice(check, firstPress)).toContain("sys.exit(5)");
  });

  it("count a missing Shift key as a missing key, so a capital is never typed as its small letter", () => {
    const script = buildIsolatedInputPythonScript({ kind: "type", text: "A" }, 800, 600);
    const check = script.indexOf("the isolated display has no key for");
    const beforeCheck = script.slice(0, check);
    // Shift is looked up with the keys that need it, before the refusal is decided.
    expect(beforeCheck).toMatch(/needed\.add\('Shift_L'\)/);
    expect(beforeCheck).toMatch(/missing = sorted\(k for k in needed if not resolve_kc\(k\)\)/);
  });

  it("refuse to read a display larger than they are told to expect, before reading any of it", () => {
    const sizeCheck = X_CAPTURE_PYTHON_SCRIPT.indexOf("larger than");
    const read = X_CAPTURE_PYTHON_SCRIPT.indexOf("x11.XGetImage(dpy");
    expect(sizeCheck).toBeGreaterThan(0);
    expect(read).toBeGreaterThan(sizeCheck);
    expect(X_CAPTURE_PYTHON_SCRIPT.slice(sizeCheck, read)).toContain("sys.exit(6)");
    expect(X_CAPTURE_PYTHON_SCRIPT).toContain("max_pixels = int(sys.argv[2])");
  });

  it("clamp pointer positions to the display and carry no text of the caller's outside the JSON payload", () => {
    const script = buildIsolatedInputPythonScript(
      { kind: "type", text: "'); import os; os.system('true') #", x: 99999, y: -5 },
      800,
      600,
    );
    const payloadLine = script.split("\n")[1] ?? "";
    expect(payloadLine.startsWith("ev = json.loads(")).toBe(true);
    // The text is turned into key names before it reaches the script; none of it is code.
    expect(script).not.toContain("os.system");
    const move = buildIsolatedInputPythonScript(
      { kind: "pointer_move", x: 99999, y: -5 },
      800,
      600,
    );
    expect(move.split("\n")[1]).toContain('\\"x\\":799');
    expect(move.split("\n")[1]).toContain('\\"y\\":0');
  });
});

describe("the access cookie of an isolated X display", () => {
  it("is one Xauthority entry that any host name and display number accept", () => {
    const cookie = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
    const file = buildXauthorityFile(cookie);
    const name = Buffer.from("MIT-MAGIC-COOKIE-1", "ascii");
    expect(file).toEqual(
      Buffer.concat([
        Buffer.from([0xff, 0xff]), // FamilyWild
        Buffer.from([0x00, 0x00]), // no address
        Buffer.from([0x00, 0x00]), // no display number
        Buffer.from([0x00, name.length]),
        name,
        Buffer.from([0x00, 0x10]),
        cookie,
      ]),
    );
    expect(() => buildXauthorityFile(Buffer.alloc(8))).toThrow(/16 bytes/);
  });
});

describe("the picture of an isolated X display", () => {
  it("turns the usual 32-bit little-endian pixels into an RGB PNG, ignoring row padding", async () => {
    // 2x2, each row padded to 12 bytes: red, green / blue, white. Stored as B, G, R, unused.
    const data = Buffer.from([
      0, 0, 255, 0, 0, 255, 0, 0, 9, 9, 9, 9, 255, 0, 0, 0, 255, 255, 255, 0, 9, 9, 9, 9,
    ]);
    const header = XImageHeaderSchema.parse({
      width: 2,
      height: 2,
      bytesPerLine: 12,
      bitsPerPixel: 32,
      lsbFirst: true,
      redMask: 0xff0000,
      greenMask: 0xff00,
      blueMask: 0xff,
    });
    const png = decodeRgbPng((await encodeXImageAsPng(header, data)).toString("base64"));
    expect([png.width, png.height]).toEqual([2, 2]);
    expect(png.pixel(0, 0)).toBe("255,0,0");
    expect(png.pixel(1, 0)).toBe("0,255,0");
    expect(png.pixel(0, 1)).toBe("0,0,255");
    expect(png.pixel(1, 1)).toBe("255,255,255");
  });

  it("reads other byte orders, 24-bit pixels and channel masks narrower than a byte", async () => {
    // One 24-bit big-endian pixel with the channels swapped: blue in the high byte.
    const swapped = await encodeXImageAsPng(
      {
        width: 1,
        height: 1,
        bytesPerLine: 4,
        bitsPerPixel: 24,
        lsbFirst: false,
        redMask: 0xff,
        greenMask: 0xff00,
        blueMask: 0xff0000,
      },
      Buffer.from([0x10, 0x20, 0x30, 0]),
    );
    expect(decodeRgbPng(swapped.toString("base64")).pixel(0, 0)).toBe("48,32,16");

    // 5-bit channels in a 32-bit pixel scale up to the full 0-255 range.
    const narrow = await encodeXImageAsPng(
      {
        width: 1,
        height: 1,
        bytesPerLine: 4,
        bitsPerPixel: 32,
        lsbFirst: true,
        redMask: 0x7c00,
        greenMask: 0x03e0,
        blueMask: 0x001f,
      },
      Buffer.from([0x1f, 0x7c, 0, 0]), // red 31, green 0, blue 31
    );
    expect(decodeRgbPng(narrow.toString("base64")).pixel(0, 0)).toBe("255,0,255");
  });

  it("refuses a picture with fewer pixels than it announces, and a header that is not one", async () => {
    const header = {
      width: 4,
      height: 4,
      bytesPerLine: 16,
      bitsPerPixel: 32 as const,
      lsbFirst: true,
      redMask: 0xff0000,
      greenMask: 0xff00,
      blueMask: 0xff,
    };
    await expect(encodeXImageAsPng(header, Buffer.alloc(63))).rejects.toThrow(/fewer pixels/);
    await expect(
      encodeXImageAsPng({ ...header, bytesPerLine: 8 }, Buffer.alloc(64)),
    ).rejects.toThrow(/fewer pixels/);
    expect(XImageHeaderSchema.safeParse({ ...header, bitsPerPixel: 16 }).success).toBe(false);
    expect(XImageHeaderSchema.safeParse({ ...header, width: 0 }).success).toBe(false);
    expect(XImageHeaderSchema.safeParse({ ...header, redMask: 0 }).success).toBe(false);
    // No picture is larger than twice the largest workspace: nothing near a gigabyte is read.
    expect(MAX_X_IMAGE_PIXELS).toBe(2 * 3840 * 2160);
    expect(XImageHeaderSchema.safeParse({ ...header, width: 7680, height: 2160 }).success).toBe(
      true,
    );
    expect(XImageHeaderSchema.safeParse({ ...header, width: 7681, height: 2160 }).success).toBe(
      false,
    );
    expect(XImageHeaderSchema.safeParse({ ...header, width: 16384, height: 16384 }).success).toBe(
      false,
    );
  });
});

describe("waiting for an isolated X display to be ready", () => {
  function fakeServer(): { child: ChildProcess; pipe: PassThrough } {
    return { child: new EventEmitter() as unknown as ChildProcess, pipe: new PassThrough() };
  }

  it("takes the display number the server reports, also when it arrives in pieces", async () => {
    const { child, pipe } = fakeServer();
    const number = readDisplayNumber(pipe, child, 2000);
    pipe.write("10");
    pipe.write("7\n");
    await expect(number).resolves.toBe(107);
  });

  it("fails when the server exits first, when it reports nothing in time, and on anything but a number", async () => {
    const dead = fakeServer();
    const gone = readDisplayNumber(dead.pipe, dead.child, 2000);
    dead.child.emit("exit", 1, null);
    await expect(gone).rejects.toThrow(/exited before it was ready \(code 1\)/);

    const silent = fakeServer();
    await expect(readDisplayNumber(silent.pipe, silent.child, 60)).rejects.toThrow(/in time/);

    const garbage = fakeServer();
    const bad = readDisplayNumber(garbage.pipe, garbage.child, 80);
    garbage.pipe.write("not a number\n");
    await expect(bad).rejects.toThrow(/in time/);
  });
});

describe("the sandbox a program in the workspace runs in", () => {
  const mounts = [{ hostPath: "/srv/project", containerPath: "/mounts/project", readOnly: true }];

  it("gets the socket and cookie of its own display and of no other", () => {
    const args = buildWorkspaceSandboxArgs({
      workDir: "/run/ws/work",
      mounts,
      xDisplay: { number: 107, xauthorityPath: "/run/ws/Xauthority" },
    });
    const text = args.join(" ");
    expect(text).toContain("--ro-bind /tmp/.X11-unix/X107 /tmp/.X11-unix/X107");
    expect(text).toContain("--ro-bind /run/ws/Xauthority /tmp/.astra-workspace-xauthority");
    expect(text).toContain("--setenv DISPLAY :107");
    expect(text).toContain("--setenv XAUTHORITY /tmp/.astra-workspace-xauthority");
    // Not the whole socket folder, where the user's own display also lives.
    expect(args).not.toContain("/tmp/.X11-unix");
    // No network, a clean environment, and nothing from /run or the user's home.
    expect(args).toContain("--unshare-all");
    expect(args).toContain("--unshare-net");
    expect(args).toContain("--clearenv");
    expect(args.some((arg) => arg.startsWith("/run/user"))).toBe(false);
    expect(text).not.toContain("WAYLAND_DISPLAY");
    expect(text).toContain("--ro-bind /srv/project /mounts/project");
    expect(text).toContain("--bind /run/ws/work /work");
  });

  it("gets no display at all without one, and still refuses a mount outside /work and /mounts", () => {
    const args = buildWorkspaceSandboxArgs({ workDir: "/run/ws/work", mounts });
    const text = args.join(" ");
    expect(text).not.toContain("DISPLAY");
    expect(text).not.toContain(".X11-unix");
    expect(text).not.toContain("XAUTHORITY");
    expect(() =>
      buildWorkspaceSandboxArgs({
        workDir: "/run/ws/work",
        mounts: [{ hostPath: "/srv/project", containerPath: "/etc/passwd", readOnly: true }],
      }),
    ).toThrow(/container mount path/i);
  });
});

describe.skipIf(!onLinux)("finding and ending the processes of one workspace", () => {
  it("finds a process by its runtime folder exactly, not by a folder whose name merely starts the same", async () => {
    const dir = await makeTempDir("astra-ws-find-");
    const mine = sleeper(join(dir, "ws-one"));
    const other = sleeper(join(dir, "ws-one-more"));
    await new Promise((r) => setTimeout(r, 150));
    const found = await findProcessesByEnvEntry(workspaceProcessMarker(join(dir, "ws-one")));
    expect(found).toEqual([mine.pid]);
    expect(found).not.toContain(other.pid);
    expect(await findProcessesByEnvEntry(workspaceProcessMarker(join(dir, "ws-o")))).toEqual([]);
  });

  it("ends those processes and leaves a neighbour alone", async () => {
    const dir = await makeTempDir("astra-ws-end-");
    const mine = sleeper(join(dir, "a"));
    const neighbour = sleeper(join(dir, "b"));
    await new Promise((r) => setTimeout(r, 150));
    expect(await endProcessesByEnvEntry(workspaceProcessMarker(join(dir, "a")), 1000)).toBe(1);
    expect(await exited(mine, 2000)).toBe(true);
    expect(neighbour.exitCode).toBeNull();
    expect(neighbour.signalCode).toBeNull();
    expect(await endProcessesByEnvEntry(workspaceProcessMarker(join(dir, "nobody")))).toBe(0);
  });

  it("names a process by PID and start time, and has no start time for one that is gone", async () => {
    const dir = await makeTempDir("astra-ws-start-");
    const child = sleeper(dir);
    await new Promise((r) => setTimeout(r, 100));
    const pid = child.pid ?? 0;
    const startTime = processStartTime(pid);
    expect(startTime).toMatch(/^\d+$/);
    expect(processStartTime(pid)).toBe(startTime);
    child.kill("SIGKILL");
    expect(await exited(child, 2000)).toBe(true);
    expect(processStartTime(pid)).toBeNull();
  });

  it("removes the files a killed X server leaves, but not those of a display a live server owns", async () => {
    const root = await makeTempDir("astra-ws-xfiles-");
    await mkdir(join(root, ".X11-unix"));
    const files = (n: number): [string, string] => [
      join(root, `.X${n}-lock`),
      join(root, ".X11-unix", `X${n}`),
    ];
    // Display 7: its lock names a process that is gone.
    const dead = sleeper(root);
    const deadPid = dead.pid ?? 0;
    dead.kill("SIGKILL");
    expect(await exited(dead, 2000)).toBe(true);
    await writeFile(files(7)[0], `${String(deadPid).padStart(10, " ")}\n`);
    await writeFile(files(7)[1], "");
    // Display 8: its lock names a running process (this one).
    await writeFile(files(8)[0], `${String(process.pid).padStart(10, " ")}\n`);
    await writeFile(files(8)[1], "");

    await removeStaleXDisplayFiles(7, root);
    await removeStaleXDisplayFiles(8, root);
    await removeStaleXDisplayFiles(-1, root);
    expect(files(7).map((f) => existsSync(f))).toEqual([false, false]);
    expect(files(8).map((f) => existsSync(f))).toEqual([true, true]);
  });
});

describe.skipIf(!onLinux)("the watchdog of a workspace", () => {
  function startWatchdog(args: string[]): ChildProcess {
    const child = spawn(
      "/bin/sh",
      ["-c", WORKSPACE_WATCHDOG_SCRIPT, "astra-workspace-watchdog", ...args],
      {
        env: { PATH: "/usr/bin:/bin" },
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    started.push(child);
    return child;
  }

  it("does nothing while the app is there, and when its input closes ends the workspace's processes and removes its two folders", async () => {
    const root = await makeTempDir("astra-ws-dog-");
    const socketDir = join(root, "run");
    const profileDir = join(root, "profile");
    const keep = join(root, "keep");
    for (const dir of [socketDir, profileDir, keep]) await mkdir(dir);
    await writeFile(join(profileDir, "file"), "x");
    await writeFile(join(keep, "file"), "x");

    // One process found by its runtime folder, one only by the PID it is named with (as a
    // display server whose environment cannot be read would be), and a neighbour.
    const byFolder = sleeper(socketDir);
    const byName = sleeper(join(root, "unrelated-a"));
    const neighbour = sleeper(join(root, "unrelated-b"));
    await new Promise((r) => setTimeout(r, 150));

    const watchdog = startWatchdog([socketDir, profileDir]);
    watchdog.stdin?.write(`pid=${byName.pid}:${processStartTime(byName.pid ?? 0)}\n`);
    await new Promise((r) => setTimeout(r, 400));
    expect(watchdog.exitCode).toBeNull();
    expect(byFolder.exitCode).toBeNull();
    expect(existsSync(socketDir)).toBe(true);

    watchdog.stdin?.end(); // the app is gone
    expect(await exited(watchdog, 6000)).toBe(true);
    expect(watchdog.exitCode).toBe(0);
    expect(await exited(byFolder, 1000)).toBe(true);
    expect(await exited(byName, 1000)).toBe(true);
    expect(neighbour.exitCode).toBeNull();
    expect(neighbour.signalCode).toBeNull();
    expect(existsSync(socketDir)).toBe(false);
    expect(existsSync(profileDir)).toBe(false);
    expect(existsSync(join(keep, "file"))).toBe(true);
  }, testLimit(20_000));

  it("leaves a named PID alone when its start time no longer matches, as after the PID was reused", async () => {
    const root = await makeTempDir("astra-ws-dog-reuse-");
    const socketDir = join(root, "run");
    const profileDir = join(root, "profile");
    await mkdir(socketDir);
    await mkdir(profileDir);
    const bystander = sleeper(join(root, "unrelated"));
    await new Promise((r) => setTimeout(r, 100));

    const watchdog = startWatchdog([socketDir, profileDir]);
    const realStart = processStartTime(bystander.pid ?? 0) ?? "0";
    // The same PID with another start time, a start time that is not a number, and no PID.
    watchdog.stdin?.write(`pid=${bystander.pid}:${String(Number(realStart) + 1)}\n`);
    watchdog.stdin?.write(`pid=${bystander.pid}:abc\n`);
    watchdog.stdin?.write(`pid=${bystander.pid}\n`);
    watchdog.stdin?.write("pid=:5\n");
    watchdog.stdin?.end();
    expect(await exited(watchdog, 6000)).toBe(true);
    expect(bystander.exitCode).toBeNull();
    expect(bystander.signalCode).toBeNull();
    expect(existsSync(socketDir)).toBe(false);
  }, testLimit(20_000));

  it("refuses to run on anything but two absolute folders", async () => {
    const root = await makeTempDir("astra-ws-dog-args-");
    await mkdir(join(root, "real"));
    for (const args of [
      [],
      ["relative", join(root, "real")],
      [join(root, "real"), ""],
      ["/", "x"],
    ]) {
      const watchdog = startWatchdog(args);
      watchdog.stdin?.end();
      expect(await exited(watchdog, 4000)).toBe(true);
      expect(watchdog.exitCode).toBe(64);
    }
    expect(existsSync(join(root, "real"))).toBe(true);
  }, testLimit(20_000));
});
