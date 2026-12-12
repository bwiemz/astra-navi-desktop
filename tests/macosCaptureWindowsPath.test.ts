/**
 * The macOS capture plan, made on a machine that is not a Mac (as every test of it is on Windows
 * and Linux), where `node:path` is the Windows one and the disk is a Windows disk.
 *
 * - A recorder on the macOS PATH is named the POSIX way: `findExecutableOnMacOsPath` joined
 *   `/opt/homebrew/bin` and `rec` with the bare `join`, which on Windows gave
 *   `\opt\homebrew\bin\rec`.
 * - The `darwin-hands` file it is given, or finds under the app's folder, is a file on this
 *   machine's disk, so it is judged by this machine's rules. It was judged by macOS's: on Windows
 *   a path such as `C:\Users\...\darwin-hands` was "not absolute", and had it been let through,
 *   every file there reads as mode 0o666 (Windows keeps no POSIX modes), so it would have been
 *   refused as world-writable and not executable. Its refusals of a link, a relative path, a way
 *   up and a file outside the allowed folders hold there all the same.
 *
 * Here `node:path` is the Windows one, the platform is Windows, and a few files stand on a
 * Windows disk as Node reports them there.
 */
import type * as NodeFs from "node:fs";
import type * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, default: real.win32 };
});

type Kind = "file" | "folder" | "link";

/** Files standing on the Windows disk, by full path. Anything else is looked up for real. */
const windowsDisk = vi.hoisted(() => new Map<string, Kind>());

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>();
  const typeBits: Record<Kind, number> = { file: 0o100000, folder: 0o040000, link: 0o120000 };
  // What Node reports on Windows for anything that is not read-only: 0o666, no execute bits.
  const standIn = (kind: Kind): Partial<NodeFs.Stats> => ({
    mode: typeBits[kind] | 0o666,
    isFile: () => kind === "file",
    isDirectory: () => kind === "folder",
    isSymbolicLink: () => kind === "link",
  });
  const lstatSync = ((path: NodeFs.PathLike, options?: NodeFs.StatSyncOptions) => {
    const kind = typeof path === "string" ? windowsDisk.get(path) : undefined;
    return kind ? standIn(kind) : real.lstatSync(path, options);
  }) as typeof real.lstatSync;
  const realpathSync = Object.assign(
    ((path: NodeFs.PathLike, options?: NodeFs.EncodingOption) =>
      typeof path === "string" && windowsDisk.get(path) !== undefined
        ? path
        : real.realpathSync(path, options)) as typeof real.realpathSync,
    { native: real.realpathSync.native },
  );
  const existsSync = (path: NodeFs.PathLike): boolean =>
    (typeof path === "string" && windowsDisk.has(path)) || real.existsSync(path);
  const fs = { ...real, lstatSync, realpathSync, existsSync };
  return { ...fs, default: fs };
});

import { sep } from "node:path";
import {
  findExecutableOnMacOsPath,
  MacOsPlatformAdapter,
  resolveMacOsAudioCapturePlan,
} from "../src/core/platform/macos.ts";

const TEMP = "C:\\Users\\user\\AppData\\Local\\Temp";
const HANDS_DIR = `${TEMP}\\astra-darwin-hands`;
const ELSEWHERE = `${TEMP}\\elsewhere`;
const HANDS = `${HANDS_DIR}\\darwin-hands`;
const HANDS_LINK = `${HANDS_DIR}\\darwin-hands-link`;
const APP_ROOT = `${TEMP}\\astra-app`;
const APP_HANDS = `${APP_ROOT}\\hands\\darwin-hands-native\\bin\\darwin-hands`;

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  for (const folder of [
    TEMP,
    HANDS_DIR,
    ELSEWHERE,
    APP_ROOT,
    `${APP_ROOT}\\hands`,
    `${APP_ROOT}\\hands\\darwin-hands-native`,
    `${APP_ROOT}\\hands\\darwin-hands-native\\bin`,
  ]) {
    windowsDisk.set(folder, "folder");
  }
  windowsDisk.set(HANDS, "file");
  windowsDisk.set(HANDS_LINK, "link");
  windowsDisk.set(APP_HANDS, "file");
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  windowsDisk.clear();
});

/** No recorder on PATH, so a refused `darwin-hands` is what the plan's error reports. */
const noFallbacks = { env: { PATH: "" }, resolvePathExecutable: () => null };

describe("the macOS capture plan where node:path and the disk are Windows'", () => {
  it("stands in Windows' node:path, platform and disk", () => {
    expect(sep).toBe("\\");
    expect(process.platform).toBe("win32");
  });

  it("names a recorder on the macOS PATH with forward slashes", () => {
    const looked: string[] = [];
    const found = findExecutableOnMacOsPath(
      "rec",
      { PATH: ".:relative/dir:/usr/local/bin:/opt/homebrew/bin" },
      (p) => {
        looked.push(p);
        return p === "/opt/homebrew/bin/rec";
      },
    );
    expect(looked).toEqual(["/usr/local/bin/rec", "/opt/homebrew/bin/rec"]);
    expect(found).toBe("/opt/homebrew/bin/rec");
  });

  it("takes a darwin-hands file on this disk, where it reads as mode 0o666", () => {
    const plan = resolveMacOsAudioCapturePlan(
      "mic",
      { rate: 16_000, channels: 1 },
      { ...noFallbacks, darwinHandsBinaryPath: HANDS, allowedBinaryRoots: [HANDS_DIR] },
    );
    expect(plan.backend).toBe("darwin-hands");
    expect(plan.command).toBe(HANDS);
    expect(plan.args).toEqual([
      "capture-audio",
      "--rate",
      "16000",
      "--channels",
      "1",
      "--source",
      "mic",
    ]);
  });

  it("still refuses a link, a relative path, a way up and a file outside the allowed folders", () => {
    const plan = (darwinHandsBinaryPath: string, allowedBinaryRoots?: string[]) => () =>
      resolveMacOsAudioCapturePlan("mic", undefined, {
        ...noFallbacks,
        darwinHandsBinaryPath,
        ...(allowedBinaryRoots ? { allowedBinaryRoots } : {}),
      });
    expect(plan(HANDS_LINK)).toThrow(/symlink/i);
    expect(plan(".\\hands\\darwin-hands-native\\bin\\darwin-hands")).toThrow(/must be absolute/i);
    expect(plan("/Applications/Astra Navi Desktop.app/darwin-hands")).toThrow(/must be absolute/i);
    expect(plan(`${HANDS_DIR}\\..\\evil\\darwin-hands`)).toThrow(/traversal/i);
    expect(plan(HANDS, [ELSEWHERE])).toThrow(/outside allowed roots/i);
  });

  it("finds and starts the darwin-hands under the app's folder through the adapter", async () => {
    const spawned: string[] = [];
    const adapter = new MacOsPlatformAdapter({
      appRoot: APP_ROOT,
      env: { PATH: "/usr/bin:/bin" },
      resolvePathExecutable: () => null,
      runCommand: async () => ({ stdout: "{}", stderr: "" }),
      spawnCommand: (cmd) => {
        spawned.push(cmd);
        return { kill: () => true } as never;
      },
    });
    try {
      expect(await adapter.audioLoopback.isAvailable()).toBe(true);
      adapter.audioLoopback.spawnCapture("system", { rate: 16_000, channels: 1 });
      expect(spawned).toEqual([APP_HANDS]);
    } finally {
      adapter.dispose();
    }
  });
});
