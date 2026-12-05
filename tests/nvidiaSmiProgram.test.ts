/**
 * Every reading of the graphics card goes through the NVIDIA driver's `nvidia-smi`. On Windows
 * a bare "nvidia-smi" is looked for in the current folder first, so a planted nvidia-smi.exe
 * in the folder she was started from would run each time she looks at the card. There it is
 * started by its full path only: `%SystemRoot%\System32\nvidia-smi.exe` (current drivers),
 * else `%ProgramFiles%\NVIDIA Corporation\NVSMI\nvidia-smi.exe` (older ones), else not at all,
 * and the card's readings are simply not there. Elsewhere the plain name, from PATH alone.
 *
 * Forced to win32, with program starts recorded rather than run.
 */
import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { started, present } = vi.hoisted(() => ({
  started: [] as string[],
  present: new Set<string>(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcess>();
  const execFile = (file: string, ...rest: unknown[]): unknown => {
    started.push(file);
    const callback = rest.find((arg) => typeof arg === "function") as
      ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
    queueMicrotask(() => callback?.(new Error("not run in this test"), "", ""));
    return { on: () => undefined, kill: () => true };
  };
  return { ...real, execFile, default: { ...real, execFile } };
});

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const existsSync = (path: Fs.PathLike): boolean =>
    present.has(String(path)) || real.existsSync(path);
  return { ...real, existsSync, default: { ...real, existsSync } };
});

const { nvidiaSmiProgram } = await import("../src/core/windowsPrograms.ts");
const { cardHolders, gpuUtilization } = await import("../src/core/cardWatch.ts");
const { readShipStatus } = await import("../src/core/status.ts");
const { TelemetryCollector } = await import("../src/core/telemetry.ts");
const { probeLocalHardware } = await import("../src/core/hardwareTuner.ts");
const { checkWorkspaceBackend, createWorkspaceHostProbe } =
  await import("../src/core/workspaceBackendSelect.ts");

const MODERN = "C:\\Windows\\System32\\nvidia-smi.exe";
const OLDER = "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe";
const ENV = { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" };
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

beforeEach(() => {
  started.length = 0;
  present.clear();
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.stubEnv("SystemRoot", ENV.SystemRoot);
  vi.stubEnv("ProgramFiles", ENV.ProgramFiles);
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

describe("nvidia-smi on Windows", () => {
  const asked: string[] = [];
  const there =
    (...paths: string[]) =>
    (path: string): boolean => {
      asked.push(path);
      return paths.includes(path);
    };

  it("is System32's, else the older driver's NVSMI one, else none", () => {
    expect(nvidiaSmiProgram({ env: ENV, exists: there(MODERN, OLDER) })).toBe(MODERN);
    expect(nvidiaSmiProgram({ env: ENV, exists: there(OLDER) })).toBe(OLDER);
    expect(nvidiaSmiProgram({ env: ENV, exists: there() })).toBeNull();
  });

  it("is never looked for under a SystemRoot or ProgramFiles that is not a local folder", () => {
    for (const bad of [
      "\\\\198.51.100.7\\share\\Windows",
      "//198.51.100.7/x",
      "\\\\?\\UNC\\198.51.100.7\\x",
      "Program Files",
      "\\Program Files",
      "C:\\Program Files\\..\\..\\x",
      "",
    ]) {
      asked.length = 0;
      expect(
        nvidiaSmiProgram({ env: { SystemRoot: bad, ProgramFiles: bad }, exists: there(OLDER) }),
      ).toBeNull();
      expect({ bad, asked }).toEqual({ bad, asked: [] });
    }
    // A bad SystemRoot leaves a good ProgramFiles to be tried, and the other way round.
    const badRoot = { SystemRoot: "\\\\198.51.100.7\\Windows", ProgramFiles: ENV.ProgramFiles };
    expect(nvidiaSmiProgram({ env: badRoot, exists: there(OLDER) })).toBe(OLDER);
    const badFiles = { SystemRoot: ENV.SystemRoot, ProgramFiles: "\\\\198.51.100.7\\pf" };
    expect(nvidiaSmiProgram({ env: badFiles, exists: there(MODERN) })).toBe(MODERN);
  });

  it("is the plain name elsewhere, found on PATH alone", () => {
    expect(nvidiaSmiProgram({ platform: "linux", exists: there() })).toBe("nvidia-smi");
    expect(nvidiaSmiProgram({ platform: "darwin", exists: there() })).toBe("nvidia-smi");
  });
});

describe("every reading of the card, on Windows", () => {
  const readAll = async (): Promise<void> => {
    await cardHolders();
    await gpuUtilization(undefined, { drmRoot: "/astra-no-drm" });
    await readShipStatus();
    await new TelemetryCollector().collect();
    await probeLocalHardware({ platform: "win32" });
  };

  it("starts nvidia-smi by its full path only", async () => {
    present.add(MODERN);
    await readAll();
    const smi = started.filter((file) => /nvidia-smi/i.test(file));
    expect(smi.length).toBeGreaterThanOrEqual(4);
    expect([...new Set(smi)]).toEqual([MODERN]);
  });

  it("starts nothing, and has no reading, when there is none to start", async () => {
    await readAll();
    expect(started.filter((file) => /nvidia-smi/i.test(file))).toEqual([]);
    expect(await cardHolders()).toBeNull();
    expect((await readShipStatus()).gpu).toBeNull();
  });
});

describe("the Windows desktop workspace", () => {
  it("is usable by Windows' own PowerShell at its full path, never one found on PATH", async () => {
    const full = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const pathDir = "C:\\Tools";
    const runnable =
      (...paths: string[]) =>
      (path: string): Promise<boolean> =>
        Promise.resolve(paths.includes(path));
    const onPathOnly = createWorkspaceHostProbe({
      platform: "win32",
      pathEnv: pathDir,
      env: ENV,
      runnable: runnable(`${pathDir}\\powershell.exe`),
    });
    expect(await checkWorkspaceBackend("win-desktop", onPathOnly)).toMatchObject({
      usable: false,
    });
    const withOwn = createWorkspaceHostProbe({
      platform: "win32",
      env: ENV,
      runnable: runnable(full),
    });
    expect(await checkWorkspaceBackend("win-desktop", withOwn)).toMatchObject({ usable: true });
    const badRoot = createWorkspaceHostProbe({
      platform: "win32",
      env: { SystemRoot: "\\\\198.51.100.7\\Windows" },
      runnable: () => Promise.resolve(true),
    });
    expect(await checkWorkspaceBackend("win-desktop", badRoot)).toMatchObject({ usable: false });
  });
});
