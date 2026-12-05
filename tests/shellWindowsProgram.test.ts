/**
 * Which program her commands run in on Windows, and with what: forced to win32 on any machine,
 * with `spawn` recorded rather than run.
 *
 * Her commands are judged as cmd.exe reads them, so they must run in Windows' own cmd.exe, named
 * by its full path. A bare "cmd.exe" (what was run when ComSpec was not set) is looked up in the
 * command's folder (her workspace) and then on PATH; whatever ComSpec named was run as it was,
 * be it another shell or a program on another machine.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, windowsShellPrograms } from "../src/core/shell.ts";

interface Spawned {
  file: string;
  args: readonly string[];
  options: {
    cwd?: string;
    windowsVerbatimArguments?: boolean;
    detached?: boolean;
    env?: NodeJS.ProcessEnv;
  };
}

const { spawned } = vi.hoisted(() => ({ spawned: [] as Spawned[] }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  spawn: (file: string, args: readonly string[], options: Spawned["options"]) => {
    spawned.push({ file, args, options });
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
      unref: () => undefined,
    });
    // The shell "runs" for a moment, long enough to be stopped, prints, then closes.
    setTimeout(() => {
      child.stdout.once("end", () => child.emit("close", 0));
      child.stderr.end();
      child.stdout.end("done");
    }, 30);
    return child;
  },
}));

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
// The run's own environment may already carry the variable under test; it is taken away.
const SAVED = [
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "NoDefaultCurrentDirectoryInExePath",
] as const;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  spawned.length = 0;
  for (const name of SAVED) {
    savedEnv.set(name, process.env[name]);
    Reflect.deleteProperty(process.env, name);
  }
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  for (const name of SAVED) {
    const value = savedEnv.get(name);
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
});

const WORKSPACE = "D:\\Work\\ws";

describe("her commands on Windows", () => {
  it("run in Windows' own cmd.exe by its full path, with the command handed over verbatim", async () => {
    process.env["SystemRoot"] = "C:\\Windows";
    process.env["ComSpec"] = "C:\\Windows\\System32\\cmd.exe";

    const result = await runCommand("echo hi", { cwd: WORKSPACE, timeoutMs: 5000 });

    expect(result).toMatchObject({ exitCode: 0, timedOut: false, output: "done" });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(spawned[0]?.args).toEqual(["/d", "/s", "/c", '"echo hi"']);
    expect(spawned[0]?.options).toMatchObject({
      cwd: WORKSPACE,
      windowsVerbatimArguments: true,
      detached: false,
    });
  });

  it("are told not to look in their own folder for a program before the search path", async () => {
    // cmd.exe, and every program it starts through CreateProcess, look a bare name up in the
    // current folder (her workspace) before PATH unless this is set.
    process.env["SystemRoot"] = "C:\\Windows";
    process.env["ComSpec"] = "C:\\Windows\\System32\\cmd.exe";

    await runCommand("pwd", { cwd: WORKSPACE, timeoutMs: 5000 });

    expect(spawned[0]?.options.env?.["NoDefaultCurrentDirectoryInExePath"]).toBe("1");
  });

  it("are stopped with Windows' own taskkill by its full path, the whole tree", async () => {
    process.env["SystemRoot"] = "C:\\Windows";
    process.env["ComSpec"] = "C:\\Windows\\System32\\cmd.exe";
    const controller = new AbortController();

    const running = runCommand("ping -n 30 127.0.0.1", {
      cwd: WORKSPACE,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    controller.abort();
    await running;

    expect(spawned.map((s) => s.file)).toEqual([
      "C:\\Windows\\System32\\cmd.exe",
      "C:\\Windows\\System32\\taskkill.exe",
    ]);
    expect(spawned[1]?.args).toEqual(["/pid", "4242", "/T", "/F"]);
  });

  it("read the variables in any case, and ComSpec in any spelling of the same file, as Windows does", async () => {
    expect(
      windowsShellPrograms({ SYSTEMROOT: "E:\\Windows", COMSPEC: "e:/windows/system32/CMD.EXE" }),
    ).toEqual({
      cmd: "E:\\Windows\\System32\\cmd.exe",
      taskkill: "E:\\Windows\\System32\\taskkill.exe",
    });
    process.env["SystemRoot"] = "C:\\Windows";
    process.env["ComSpec"] = "C:\\WINDOWS\\system32\\cmd.exe";
    await runCommand("echo hi", { cwd: WORKSPACE, timeoutMs: 5000 });
    expect(spawned.map((s) => s.file)).toEqual(["C:\\Windows\\System32\\cmd.exe"]);
  });

  it.each([
    ["ComSpec is not set", { SystemRoot: "C:\\Windows" }, /ComSpec \(not set\)/],
    [
      "ComSpec names another shell (Git's sh)",
      { SystemRoot: "C:\\Windows", ComSpec: "C:\\Program Files\\Git\\usr\\bin\\sh.exe" },
      /does not name Windows' own/,
    ],
    [
      "ComSpec names a bare cmd.exe, looked up by name",
      { SystemRoot: "C:\\Windows", ComSpec: "cmd.exe" },
      /does not name Windows' own/,
    ],
    [
      "ComSpec names a cmd.exe on another machine",
      { SystemRoot: "C:\\Windows", ComSpec: "\\\\198.51.100.7\\share\\cmd.exe" },
      /does not name Windows' own/,
    ],
    [
      "SystemRoot is not set",
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      /SystemRoot \(not set\)/,
    ],
    [
      "SystemRoot is on another machine",
      {
        SystemRoot: "\\\\198.51.100.7\\Windows",
        ComSpec: "\\\\198.51.100.7\\Windows\\System32\\cmd.exe",
      },
      /not a local Windows folder/,
    ],
    [
      "SystemRoot is a device name",
      { SystemRoot: "\\\\?\\C:\\Windows", ComSpec: "\\\\?\\C:\\Windows\\System32\\cmd.exe" },
      /not a local Windows folder/,
    ],
    [
      "SystemRoot is relative",
      { SystemRoot: "Windows", ComSpec: "Windows\\System32\\cmd.exe" },
      /not a local Windows folder/,
    ],
    [
      "SystemRoot climbs out with ..",
      { SystemRoot: "C:\\Users\\Public\\..\\..\\Temp", ComSpec: "C:\\Temp\\System32\\cmd.exe" },
      /not a local Windows folder/,
    ],
  ])("run nothing when %s", async (_what, env, reason) => {
    for (const [name, value] of Object.entries(env)) process.env[name] = value;

    await expect(runCommand("echo hi", { cwd: WORKSPACE, timeoutMs: 5000 })).rejects.toThrow(
      reason,
    );
    expect(spawned).toEqual([]);
  });
});
