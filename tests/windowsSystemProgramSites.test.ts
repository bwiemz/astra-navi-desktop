/**
 * Every place that starts one of Windows' own programs starts it by its full path under a
 * checked `SystemRoot`, and starts nothing (saying why) when SystemRoot is not a local folder.
 * Each of these started a bare "powershell.exe" (or "fsutil.exe", "schtasks.exe"), which
 * Windows looks up in the current folder and then on PATH, where any file of that name
 * answers in its place.
 *
 * Windows is stood in for: the platform is forced, and `node:child_process` records what would
 * be started instead of starting it (or the module's own runner is handed a recorder). Nothing
 * is run.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli/index.ts";
import { buildCore0PinningPlan, Core0AffinityController } from "../src/core/antiCheatGuard.ts";
import { runBootstrapTask, type BootstrapProgress } from "../src/core/bootstrap.ts";
import { isOnAcPower } from "../src/core/dreamingProbe.ts";
import { WindowsWorkspaceDriver } from "../src/core/isolatedWorkspace.ts";
import { WindowsPlatformAdapter } from "../src/core/platform/windows.ts";
import {
  buildRefsCloneContract,
  buildVssShadowCreateContract,
  detectWindowsRefsVolume,
  stageWindowsSandboxDirectory,
  type WinSandboxExecFn,
} from "../src/core/platform/winSandbox.ts";
import { installServiceUnit, uninstallServiceUnit } from "../src/daemon/serviceUnits.ts";

interface Started {
  how: string;
  file: string;
  args: readonly string[];
}

const { started } = vi.hoisted(() => ({ started: [] as Started[] }));

/** A started program that answers each JSON request line with `{ ok: true, data: "true" }`. */
function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let pending = "";
  stdin.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
      const { id } = JSON.parse(pending.slice(0, nl)) as { id: string };
      pending = pending.slice(nl + 1);
      stdout.write(`${JSON.stringify({ id, ok: true, data: "true" })}\n`);
    }
  });
  return Object.assign(new EventEmitter(), {
    pid: 4242,
    stdin,
    stdout,
    stderr,
    killed: false,
    exitCode: null,
    kill: () => true,
    unref: () => undefined,
  });
}

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const { promisify } = await import("node:util");
  const record = (how: string, file: string, args: unknown): void => {
    started.push({ how, file, args: Array.isArray(args) ? [...(args as string[])] : [] });
  };
  const execFile = Object.assign(
    (file: string, args: unknown, ...rest: unknown[]) => {
      record("execFile", file, args);
      const done = rest.find((r) => typeof r === "function") as
        ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
      queueMicrotask(() => done?.(null, "", ""));
      return fakeChild();
    },
    {
      [promisify.custom]: (file: string, args: unknown) => {
        record("execFile", file, args);
        return Promise.resolve({ stdout: "", stderr: "" });
      },
    },
  );
  return {
    ...real,
    execFile,
    execFileSync: (file: string, args: unknown) => {
      record("execFileSync", file, args);
      return "";
    },
    spawn: (file: string, args: unknown) => {
      record("spawn", file, args);
      return fakeChild();
    },
    spawnSync: (file: string, args: unknown) => {
      record("spawnSync", file, args);
      return { status: 0, stdout: "", stderr: "" };
    },
  };
});

const SYSTEM32 = "C:\\Windows\\System32";
const POWERSHELL = `${SYSTEM32}\\WindowsPowerShell\\v1.0\\powershell.exe`;
const GOOD_ENV: NodeJS.ProcessEnv = { SystemRoot: "C:\\Windows", PATH: "C:\\Tools" };

/** SystemRoot values that are refused: no program of Windows' own is started from them. */
const REFUSED_ROOTS: readonly (readonly [string, string | undefined])[] = [
  ["on another machine", "\\\\198.51.100.7\\share\\Windows"],
  ["on another machine, written with forward slashes", "//198.51.100.7/x"],
  ["a UNC device name", "\\\\?\\UNC\\198.51.100.7\\share\\Windows"],
  ["relative", "Windows"],
  ["not set", undefined],
];

function refusedEnv(root: string | undefined): NodeJS.ProcessEnv {
  return root === undefined ? { PATH: "C:\\Tools" } : { SystemRoot: root, PATH: "C:\\Tools" };
}

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let dir = "";

beforeEach(() => {
  started.length = 0;
  dir = mkdtempSync(join(tmpdir(), "astra-win-programs-"));
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  rmSync(dir, { recursive: true, force: true });
});

describe("pinning her helpers to one core (antiCheatGuard)", () => {
  const controller = (env: NodeJS.ProcessEnv): Core0AffinityController =>
    new Core0AffinityController({
      enabled: true,
      platform: "win32",
      selfPid: 4242,
      env,
      getPriorityFn: () => 0,
      setPriorityFn: () => undefined,
    });

  it("pins and restores with Windows' own PowerShell, by its full path", async () => {
    expect(buildCore0PinningPlan(4321, "win32", { env: GOOD_ENV }).command?.bin).toBe(POWERSHELL);

    const pinning = controller(GOOD_ENV);
    const pinned = await pinning.pinHelperProcess(4242);
    expect(pinned.affinityApplied).toBe(true);
    await pinning.restoreAll();
    expect(started.map((s) => s.file)).toEqual([POWERSHELL, POWERSHELL]);
    expect(started[0]?.args.join(" ")).toContain("Get-Process -Id 4242");
  });

  it.each(REFUSED_ROOTS)(
    "starts nothing, and says why, when SystemRoot is %s",
    async (_w, root) => {
      expect(buildCore0PinningPlan(4321, "win32", { env: refusedEnv(root) }).command).toBeNull();

      const pinning = controller(refusedEnv(root));
      const pinned = await pinning.pinHelperProcess(4242);
      expect(pinned.affinityApplied).toBe(false);
      expect(pinned.reason).toMatch(/SystemRoot/);
      await pinning.restoreAll();
      expect(started).toEqual([]);
    },
  );
});

describe("the desktop helper, PC-audio capture and notices monitor (platform/windows.ts)", () => {
  const adapter = (env: NodeJS.ProcessEnv): WindowsPlatformAdapter => {
    const scriptPath = join(dir, "win_hands.ps1");
    writeFileSync(scriptPath, "");
    return new WindowsPlatformAdapter({ scriptPath, env, requestTimeoutMs: 5000 });
  };

  it("start Windows' own PowerShell, by its full path", async () => {
    const win = adapter(GOOD_ENV);
    try {
      expect(win.activeWorkerKind()).toBe("powershell");
      expect(await win.audioLoopback.isAvailable()).toBe(true);
      win.audioLoopback.spawnCapture?.("default");
      win.systemNotices.spawnMonitor?.().kill();
      expect(started.map((s) => [s.how, s.file])).toEqual([
        ["spawn", POWERSHELL],
        ["spawn", POWERSHELL],
        ["spawn", POWERSHELL],
      ]);
    } finally {
      win.dispose();
    }
  });

  it.each(REFUSED_ROOTS)("start nothing, and say why, when SystemRoot is %s", async (_w, root) => {
    const win = adapter(refusedEnv(root));
    try {
      await expect(win.audioLoopback.isAvailable()).rejects.toThrow(/SystemRoot/);
      expect(() => win.audioLoopback.spawnCapture?.("default")).toThrow(/SystemRoot/);
      expect(() => win.systemNotices.spawnMonitor?.()).toThrow(/SystemRoot/);
      expect(await win.abilities()).toMatchObject({ controls: false });
      expect(started).toEqual([]);
    } finally {
      win.dispose();
    }
  });
});

describe("the Start Menu shortcut (bootstrap)", () => {
  const launcher = async (env: NodeJS.ProcessEnv) => {
    const progress: BootstrapProgress[] = [];
    const runCommand = vi.fn(async (program: string, args: readonly string[]) => {
      started.push({ how: "runCommand", file: program, args });
      return { stdout: "", stderr: "" };
    });
    await runBootstrapTask("launcher", {
      platform: "win32",
      home: dir,
      appData: join(dir, "AppData", "Roaming"),
      appRoot: dir,
      runCommand,
      onProgress: (p) => progress.push(p),
      env,
    });
    return progress;
  };

  it("is made with Windows' own PowerShell, by its full path", async () => {
    await launcher(GOOD_ENV);
    expect(started.map((s) => s.file)).toEqual([POWERSHELL]);
  });

  it.each(REFUSED_ROOTS)(
    "is a .cmd launcher, with nothing started, when SystemRoot is %s",
    async (_w, root) => {
      const progress = await launcher(refusedEnv(root));
      expect(started).toEqual([]);
      const programs = join(
        dir,
        "AppData",
        "Roaming",
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      );
      expect(existsSync(join(programs, "Astra Navi Desktop.cmd"))).toBe(true);
      expect(progress.map((p) => p.detail).join("\n")).toMatch(/SystemRoot/);
    },
  );
});

describe("the mains-power check before dreaming (dreamingProbe)", () => {
  const ask = async (env: NodeJS.ProcessEnv): Promise<boolean> =>
    isOnAcPower({
      platform: "win32",
      env,
      runCommand: async (program, args) => {
        started.push({ how: "runCommand", file: program, args });
        return "1";
      },
    });

  it("asks Windows' own PowerShell, by its full path", async () => {
    expect(await ask(GOOD_ENV)).toBe(false);
    expect(started.map((s) => s.file)).toEqual([POWERSHELL]);
  });

  it.each(REFUSED_ROOTS)("asks nothing when SystemRoot is %s", async (_w, root) => {
    // Unknown, as on a desktop with no battery: taken to be on mains power.
    expect(await ask(refusedEnv(root))).toBe(true);
    expect(started).toEqual([]);
  });
});

describe("the second-desktop workspace (isolatedWorkspace)", () => {
  const start = (env: NodeJS.ProcessEnv) =>
    new WindowsWorkspaceDriver({
      backend: "win-desktop",
      env,
      execRunner: async (program, args) => {
        started.push({ how: "execRunner", file: program, args });
        return { stdout: "ready", stderr: "" };
      },
    }).start({ id: "w1", name: "W", width: 800, height: 600, runtimeDir: dir, mounts: [] });

  it("is checked with Windows' own PowerShell, by its full path", async () => {
    await start(GOOD_ENV);
    expect(started.map((s) => s.file)).toEqual([POWERSHELL]);
  });

  it.each(REFUSED_ROOTS)(
    "is unavailable, with nothing started, when SystemRoot is %s",
    async (_w, root) => {
      await expect(start(refusedEnv(root))).rejects.toThrow(/SystemRoot/);
      expect(started).toEqual([]);
    },
  );
});

describe("ReFS block cloning and shadow copies (platform/winSandbox.ts)", () => {
  const exec: WinSandboxExecFn = async (program, args) => {
    started.push({ how: "exec", file: program, args });
    return { stdout: "File System Name : ReFS\nBytes Per Cluster : 65536\n", stderr: "" };
  };
  const volume = {
    driveLetter: "D",
    volumePath: "D:\\",
    fileSystem: "ReFS",
    isReFS: true,
    isDevDrive: true,
    supportsBlockCloning: true,
  };

  it("probe with Windows' own fsutil and clone with Windows' own PowerShell, by full paths", async () => {
    expect(await detectWindowsRefsVolume("D:\\work", exec, "win32", GOOD_ENV)).not.toBeNull();
    expect(started.map((s) => s.file)).toEqual([
      `${SYSTEM32}\\fsutil.exe`,
      `${SYSTEM32}\\fsutil.exe`,
    ]);
    expect(buildRefsCloneContract("D:\\src", "D:\\dst", volume, GOOD_ENV).program).toBe(POWERSHELL);
    expect(buildVssShadowCreateContract("D:\\work", GOOD_ENV).program).toBe(POWERSHELL);
  });

  it.each(REFUSED_ROOTS)(
    "start nothing, and copy plainly, when SystemRoot is %s",
    async (_w, root) => {
      const env = refusedEnv(root);
      expect(await detectWindowsRefsVolume("D:\\work", exec, "win32", env)).toBeNull();
      expect(() => buildRefsCloneContract("D:\\src", "D:\\dst", volume, env)).toThrow(/SystemRoot/);
      expect(() => buildVssShadowCreateContract("D:\\work", env)).toThrow(/SystemRoot/);
      const copied = vi.fn(async () => undefined);
      const staged = await stageWindowsSandboxDirectory({
        sourceDir: "D:\\repo",
        destDir: "D:\\stage",
        platform: "win32",
        exec,
        env,
        fallbackCopy: copied,
      });
      expect(staged.method).toBe("standard-copy");
      expect(copied).toHaveBeenCalledTimes(1);
      expect(started).toEqual([]);
    },
  );
});

describe("the background service's scheduled task (serviceUnits)", () => {
  const options = (env: NodeJS.ProcessEnv) => ({
    platform: "win32" as const,
    homeDir: dir,
    runSystemCommands: true,
    env,
  });

  it("is made and removed with Windows' own schtasks, by its full path", async () => {
    const installed = await installServiceUnit(options(GOOD_ENV));
    expect(installed.systemCommandRan).toBe(true);
    await uninstallServiceUnit(options(GOOD_ENV));
    expect(started.map((s) => [s.file, s.args[0]])).toEqual([
      [`${SYSTEM32}\\schtasks.exe`, "/Create"],
      [`${SYSTEM32}\\schtasks.exe`, "/Delete"],
    ]);
  });

  it.each(REFUSED_ROOTS)("is not made, and says why, when SystemRoot is %s", async (_w, root) => {
    const installed = await installServiceUnit(options(refusedEnv(root)));
    expect(installed.systemCommandRan).toBe(false);
    expect(installed.systemCommandProblem).toMatch(/SystemRoot/);
    const removed = await uninstallServiceUnit(options(refusedEnv(root)));
    expect(removed.systemCommandProblem).toMatch(/SystemRoot/);
    expect(started).toEqual([]);
  });

  it("is not reported as installed or removed by `astra daemon unit` when it was not", async () => {
    const saved = process.env["SystemRoot"];
    process.env["SystemRoot"] = "\\\\198.51.100.7\\share\\Windows";
    try {
      for (const action of ["install", "uninstall"]) {
        let out = "";
        let err = "";
        const code = await runCli(["daemon", "unit", action, "--platform", "win32"], {
          stdout: { write: (text: string) => (out += text) },
          stderr: { write: (text: string) => (err += text) },
        });
        expect(code, action).toBe(1);
        expect(out, action).not.toMatch(/^(?:Installed|Uninstalled)/);
        expect(err, action).toMatch(/scheduled task was not (?:made|removed).*SystemRoot/s);
      }
      expect(started).toEqual([]);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "SystemRoot");
      else process.env["SystemRoot"] = saved;
    }
  });
});
