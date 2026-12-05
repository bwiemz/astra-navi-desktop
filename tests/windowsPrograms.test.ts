/**
 * The one place Windows' own programs are named: `%SystemRoot%\System32\…` by full path, from
 * a SystemRoot that is a local folder, and nothing at all otherwise.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { windowsSystemProgram, windowsSystemRoot } from "../src/core/windowsPrograms.ts";

const ENV_KEYS = ["HOMESHARE", "HOMEDRIVE"] as const;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  savedEnv.clear();
});

describe("Windows' own folder", () => {
  it("is SystemRoot when it is an absolute path on a local drive, read in any case", () => {
    expect(windowsSystemRoot({ SystemRoot: "C:\\Windows" })).toBe("C:\\Windows");
    expect(windowsSystemRoot({ SYSTEMROOT: "D:/WinNT" })).toBe("D:\\WinNT");
    expect(windowsSystemRoot({ systemroot: " E:\\Windows\\ " })).toBe("E:\\Windows\\");
  });

  it.each([
    ["not set", undefined, /SystemRoot \(not set\)/],
    ["empty", "", /SystemRoot \(""\)/],
    ["on another machine", "\\\\198.51.100.7\\share\\Windows", /not a local Windows folder/],
    ["on another machine, with forward slashes", "//198.51.100.7/x", /not a local Windows folder/],
    ["a UNC device name", "\\\\?\\UNC\\198.51.100.7\\share\\Windows", /not a local Windows folder/],
    ["a device name", "\\\\.\\C:\\Windows", /not a local Windows folder/],
    ["an NT name", "\\??\\UNC\\198.51.100.7\\share", /not a local Windows folder/],
    ["relative", "Windows", /not a local Windows folder/],
    ["relative to a drive's current folder", "C:Windows", /not a local Windows folder/],
    ["rooted without a drive", "\\Windows", /not a local Windows folder/],
    ["climbing out with ..", "C:\\Users\\Public\\..\\..\\Temp", /not a local Windows folder/],
    ["holding a NUL", "C:\\Windows\0\\x", /not a local Windows folder/],
  ])("is refused when SystemRoot is %s", (_what, root, reason) => {
    const env = root === undefined ? {} : { SystemRoot: root };
    expect(() => windowsSystemRoot(env)).toThrow(reason);
    expect(() => windowsSystemProgram("powershell.exe", env)).toThrow(reason);
    expect(() => windowsSystemProgram("powershell.exe", env)).toThrow(
      /powershell\.exe is not started.*no program of that name is looked up in its place/s,
    );
  });

  it("is refused on the drive the home share is mapped to", () => {
    process.env["HOMESHARE"] = "\\\\198.51.100.7\\home\\zorbly";
    process.env["HOMEDRIVE"] = "H:";
    expect(() => windowsSystemRoot({ SystemRoot: "H:\\Windows" })).toThrow(
      /not a local Windows folder/,
    );
    expect(windowsSystemRoot({ SystemRoot: "C:\\Windows" })).toBe("C:\\Windows");
  });
});

describe("Windows' own programs", () => {
  it("are named by their full paths in System32, PowerShell under WindowsPowerShell\\v1.0", () => {
    const env = { SystemRoot: "C:\\Windows" };
    expect(windowsSystemProgram("powershell.exe", env)).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    for (const name of [
      "cmd.exe",
      "fsutil.exe",
      "netsh.exe",
      "schtasks.exe",
      "taskkill.exe",
      "where.exe",
      "whoami.exe",
    ] as const) {
      expect(windowsSystemProgram(name, env)).toBe(`C:\\Windows\\System32\\${name}`);
    }
  });

  it("follow SystemRoot wherever Windows is", () => {
    expect(windowsSystemProgram("whoami.exe", { SystemRoot: "D:\\WinNT" })).toBe(
      "D:\\WinNT\\System32\\whoami.exe",
    );
  });
});
