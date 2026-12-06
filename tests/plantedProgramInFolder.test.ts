/**
 * On Windows, cmd.exe looks a bare program name up in the command's own folder before the
 * search path, trying each PATHEXT extension: a `pwd.bat` or `git.cmd` someone left in her
 * workspace runs in place of the system's `pwd` or `git`. So a command whose bare program
 * word has a namesake there is not taken to only look: it is asked about every time, and a
 * yes is never remembered. cmd.exe's own commands (`echo`, `type`, `dir`) are never looked
 * up as files and are not affected.
 *
 * Forced to win32, with the folders' listings stood in for (`readdir`).
 */
import type * as fsPromises from "node:fs/promises";
import { win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Root-relative names. Windows' path rules put the current folder's drive in front of one
// (`C:\astra-planted\ws` on a real Windows host, `\astra-planted\ws` where there is no drive),
// so the listings below are found by the name without its drive.
const WORKSPACE = "/astra-planted/ws";
const CLEAN = "/astra-planted/clean";
const HOME = "/astra-planted/home";
const LISTINGS = new Map<string, string[]>([
  ["\\astra-planted\\ws", ["pwd.bat", "git.CMD", "tool", "notes.txt", "sub"]],
  ["\\astra-planted\\ws\\sub", ["whoami.exe"]],
  ["\\astra-planted\\clean", ["readme.md"]],
]);

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsPromises>();
  const readdir = (path: unknown, ...rest: unknown[]): unknown => {
    const key =
      typeof path === "string"
        ? win32
            .normalize(path)
            .toLowerCase()
            .replace(/^[a-z]:(?=\\)/, "")
        : "";
    const listing = LISTINGS.get(key);
    if (listing) return Promise.resolve([...listing]);
    return (real.readdir as (...args: unknown[]) => unknown)(path, ...rest);
  };
  return { ...real, readdir, default: { ...real, readdir } };
});

const { commandEffect, toolVerdict, TOOLS } = await import("../src/core/permissions.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
  vi.stubEnv("PATH", "C:\\Windows\\System32");
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

type Verdict = Awaited<ReturnType<typeof toolVerdict>>;
const run = (command: string, workspace = WORKSPACE): Promise<Verdict> =>
  toolVerdict(TOOLS.runCommand, { command }, { workspace, home: HOME });

describe("a program word with a namesake in the command's folder, on Windows", () => {
  it("is asked about every time, sensitive, and the yes is never remembered", async () => {
    for (const command of ["pwd", "git status", "tool --version", "cd sub && whoami"]) {
      const verdict = await run(command);
      expect({ command, decision: verdict.decision }).toEqual({ command, decision: "ask" });
      if (verdict.decision !== "ask") continue;
      expect({ command, sensitive: verdict.sensitive, remembered: verdict.rememberable }).toEqual({
        command,
        sensitive: true,
        remembered: false,
      });
      expect(verdict.reason).toMatch(/in place of|instead of/);
    }
  });

  it("is not taken to only look, so nothing runs it unasked", async () => {
    const effect = await commandEffect("pwd", { workspace: WORKSPACE, home: HOME });
    expect(effect.onlyLooks).toBe(false);
    expect(effect.unseenProgram).toMatch(/pwd/i);
  });

  it("is found the same where the current folder is on a drive, as on a Windows PC", async () => {
    // Her folder's name then takes that drive (`C:\astra-planted\ws`).
    vi.spyOn(process, "cwd").mockReturnValue("C:\\work");
    try {
      const verdict = await run("pwd");
      expect(verdict).toMatchObject({ decision: "ask", sensitive: true, rememberable: false });
      const effect = await commandEffect("pwd", { workspace: WORKSPACE, home: HOME });
      expect(effect.onlyLooks).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("leaves cmd.exe's own commands, other files and a clean folder alone", async () => {
    // `echo` and `type` are cmd.exe's own; notes.txt is no program.
    expect((await run("echo hi")).decision).toBe("allow");
    expect((await run("type notes.txt")).decision).toBe("allow");
    expect((await run("pwd", CLEAN)).decision).toBe("allow");
  });
});

describe("a program run through cmd.exe's call, start, if or for, on Windows", () => {
  it("is asked about every time, since which file runs is not worked out", async () => {
    for (const command of [
      "call tool",
      'start "" /b tool',
      "if exist notes.txt tool",
      "for %i in (1) do tool",
      "echo a & call tool",
      'cmd /c "if exist notes.txt tool"',
      "@start tool",
    ]) {
      const verdict = await run(command, CLEAN);
      expect({ command, decision: verdict.decision }).toEqual({ command, decision: "ask" });
      if (verdict.decision !== "ask") continue;
      expect({ command, sensitive: verdict.sensitive, remembered: verdict.rememberable }).toEqual({
        command,
        sensitive: true,
        remembered: false,
      });
      expect(verdict.reason).toMatch(/runs a program named further on/);
    }
  });

  it("is not read into a word that only looks like one", async () => {
    expect((await run("echo do it", CLEAN)).decision).toBe("allow");
    expect((await run('echo "if start"', CLEAN)).decision).toBe("allow");
  });
});
