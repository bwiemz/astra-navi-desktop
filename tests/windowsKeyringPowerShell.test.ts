/**
 * On Windows the OS keyring keeps her data key sealed with DPAPI, and it is PowerShell that
 * seals and opens it, so whichever program answers to that name is handed her data key. It was
 * found from `SystemRoot` taken as it stood (a `\\host\share` value had it read from, and run
 * from, another machine), from `C:\Windows` when SystemRoot was not set, and otherwise as any
 * `powershell.exe` found by name on PATH or in the current folder.
 *
 * Windows is stood in for: the platform is forced, and `node:child_process` records what would
 * be started instead of starting it. Nothing is run.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createOsKeyringBackend,
  resolveDefaultEncryptedStoreOptions,
} from "../src/core/secrets.ts";

const { started } = vi.hoisted(() => ({
  started: [] as { how: string; file: string; args: readonly string[] }[],
}));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const refuse = (how: string) => (file: string, args?: readonly string[]) => {
    started.push({ how, file, args: [...(args ?? [])] });
    throw new Error(`${how} is not used by the keyring`);
  };
  return {
    ...real,
    // What DPAPI's PowerShell prints when it opens a key: the key, in base64.
    execFileSync: (file: string, args?: readonly string[]) => {
      started.push({ how: "execFileSync", file, args: [...(args ?? [])] });
      return Buffer.alloc(32, 7).toString("base64");
    },
    execFile: refuse("execFile"),
    spawn: refuse("spawn"),
    spawnSync: refuse("spawnSync"),
  };
});

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let localAppData = "";

beforeEach(() => {
  started.length = 0;
  localAppData = mkdtempSync(join(tmpdir(), "astra-win-keyring-"));
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  rmSync(localAppData, { recursive: true, force: true });
});

describe("her data key's PowerShell on Windows", () => {
  it("is Windows' own, started by its full path under SystemRoot", () => {
    const res = createOsKeyringBackend({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", LOCALAPPDATA: localAppData },
      // Every powershell.exe is there: the one started is the one named.
      fileExists: (path) => /powershell\.exe$/i.test(path) || path.endsWith(".dpapi"),
    });
    expect(res.available).toBe(true);
    expect(res.backendName).toBe("windows-dpapi");

    expect(res.keyring?.getSecret("astranavi:seed:master-key")).toEqual(Buffer.alloc(32, 7));
    res.keyring?.setSecret("astranavi:seed:master-key", Buffer.alloc(32, 9));
    expect(started.map((s) => [s.how, s.file])).toEqual([
      ["execFileSync", POWERSHELL],
      ["execFileSync", POWERSHELL],
    ]);
  });

  it("goes by SystemRoot, read in any case, wherever Windows is", () => {
    const moved = "D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const res = createOsKeyringBackend({
      platform: "win32",
      env: { SYSTEMROOT: "D:\\WinNT", LOCALAPPDATA: localAppData },
      fileExists: (path) => path === moved || path.endsWith(".dpapi"),
    });
    expect(res.available).toBe(true);
    res.keyring?.getSecret("k");
    expect(started.map((s) => s.file)).toEqual([moved]);
  });

  it.each([
    ["on another machine", "\\\\198.51.100.7\\share\\Windows"],
    ["on another machine, written with forward slashes", "//198.51.100.7/x"],
    ["a UNC device name", "\\\\?\\UNC\\198.51.100.7\\share\\Windows"],
    ["a device name", "\\\\?\\C:\\Windows"],
    ["relative", "Windows"],
    ["relative to a drive's current folder", "C:Windows"],
    ["rooted without a drive", "\\Windows"],
    ["climbing out with ..", "C:\\Users\\..\\Temp"],
    ["empty", ""],
    ["not set", undefined],
  ])("is not started, and the OS keyring is unavailable, when SystemRoot is %s", (_what, root) => {
    const env: NodeJS.ProcessEnv = { LOCALAPPDATA: localAppData, PATH: "C:\\Tools" };
    if (root !== undefined) env["SystemRoot"] = root;
    const res = createOsKeyringBackend({
      platform: "win32",
      env,
      // Every file is there, and a powershell.exe is on PATH: none of it is used.
      fileExists: () => true,
      commandExists: () => true,
    });
    expect(res.available).toBe(false);
    expect(res.backendName).toBe("none");
    expect(res.keyring).toBeUndefined();
    expect(res.probe.safeStorageAvailable).toBe(false);
    expect(res.reason).toMatch(/OS keyring is unavailable on this computer/);
    expect(res.reason).toMatch(/SystemRoot/);
    expect(started).toEqual([]);
  });

  it("is never looked up by name when Windows' own is not there", () => {
    const res = createOsKeyringBackend({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", LOCALAPPDATA: localAppData, PATH: "C:\\Tools" },
      // Windows' own PowerShell is missing; one of that name is on PATH.
      fileExists: (path) => !/powershell\.exe$/i.test(path),
      commandExists: (cmd) => cmd.toLowerCase() === "powershell.exe",
    });
    expect(res.available).toBe(false);
    expect(res.keyring).toBeUndefined();
    expect(res.reason).toMatch(/OS keyring is unavailable on this computer/);
    expect(res.reason).toContain(POWERSHELL);
    expect(started).toEqual([]);
  });

  it("being refused is said once in the log when her data is opened", () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const env = { SystemRoot: "\\\\198.51.100.7\\share\\Windows", LOCALAPPDATA: localAppData };
      const refused = createOsKeyringBackend({ platform: "win32", env, fileExists: () => true });
      for (let i = 0; i < 2; i += 1) {
        const options = resolveDefaultEncryptedStoreOptions({
          dataDir: join(localAppData, "data"),
          env: {},
          osKeyringFactory: () => refused,
        });
        expect("keyring" in options && options.keyring !== undefined).toBe(false);
      }
      expect(warned.mock.calls.map((call) => String(call[0]))).toEqual([
        `[encrypted-store] ${refused.reason ?? "(no reason)"}`,
      ]);
      expect(started).toEqual([]);
    } finally {
      warned.mockRestore();
    }
  });
});
