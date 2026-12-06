/**
 * On Windows her commands run in cmd.exe, which keeps a backslash as written and does not take
 * `'` for a quote. The dry run read a line by a POSIX shell's rules there, so
 * `git log -L 1,2:C:\secret.txt` came out as `1,2:C:secret.txt`: a name in her folder, judged
 * safe, while git is handed `C:\secret.txt`. Here `node:path` is Windows' and so is the
 * platform, as on a Windows PC; the words checked must be the ones the program is handed.
 */
import type * as NodePath from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const realPlatform = vi.hoisted(() => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  return descriptor;
});

vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, default: real.win32 };
});

import { sep } from "node:path";
import { assessDryRunCommandSafety } from "../src/core/dryRun.ts";

afterAll(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

/** Nothing here exists: the checks name these paths without finding them. */
const WORKSPACE = "C:\\Users\\tester\\ws";
const HOME = "C:\\Users\\tester";

const judge = (command: string): Promise<{ safe: boolean; reason?: string }> =>
  assessDryRunCommandSafety(command, WORKSPACE, HOME);

describe("the dry run on Windows reads a line as cmd.exe hands it on", () => {
  it("stands in Windows' node:path and platform", () => {
    expect(sep).toBe("\\");
    expect(process.platform).toBe("win32");
  });

  it("checks a git -L range's file as cmd.exe hands it on: C:\\secret.txt", async () => {
    const verdict = await judge("git log -L 1,2:C:\\secret.txt");
    expect(verdict.safe).toBe(false);
    expect(verdict.reason).toContain('"C:\\secret.txt"');
  });

  it("keeps a backslash in every word, so a folder in her own one is still hers", async () => {
    expect(await judge("cat sub\\notes.txt")).toEqual({ safe: true });
    expect(await judge("git log -L 1,2:sub\\notes.txt")).toEqual({ safe: true });
    expect((await judge("cat ..\\..\\secret.txt")).safe).toBe(false);
    expect((await judge("cat C:\\Users\\tester\\.ssh\\id_rsa")).safe).toBe(false);
  });

  it("takes a one-letter name before a colon for a drive, as Windows and git do", async () => {
    // `a:b.txt` is b.txt in drive A:'s current folder; `c:notes.txt` is in C:'s, which is
    // whatever folder C: was last left in, not hers.
    for (const command of [
      "git log -L :fn:a:b.txt",
      "git log -L 1,2:c:notes.txt",
      "cat c:notes.txt",
      "type c:notes.txt",
    ]) {
      expect((await judge(command)).safe, command).toBe(false);
    }
    expect(await judge("git log -L :fn:notes.txt")).toEqual({ safe: true });
  });

  it("refuses a single quote, which cmd.exe hands on and a program may or may not take off", async () => {
    for (const command of [
      "git log -L '1,2:C:\\secret.txt'",
      "git log -L ':fn:C:\\secret.txt'",
      "cat '..'\\..\\secret.txt",
      "echo 'hi'",
    ]) {
      const verdict = await judge(command);
      expect(verdict.safe, command).toBe(false);
    }
    expect(await judge('echo "it\'s"')).toEqual({ safe: true });
  });

  it("throws output away only into NUL: /dev/null is a file at the top of the drive", async () => {
    expect(await judge("ls > NUL")).toEqual({ safe: true });
    expect(await judge("ls 2>nul")).toEqual({ safe: true });
    for (const command of [
      "ls > /dev/null",
      "ls 2>/dev/null",
      "ls > out.txt",
      "sort < notes.txt",
    ]) {
      expect((await judge(command)).safe, command).toBe(false);
    }
  });

  it("runs no program by a path, and not cmd.exe's own date, which sets the clock", async () => {
    for (const command of ["/bin/ls", "/usr/bin/cat notes.txt", "date", "echo 01-01-30 | date"]) {
      expect((await judge(command)).safe, command).toBe(false);
    }
  });

  it("refuses a line cmd.exe splits into other commands than a POSIX shell does", async () => {
    // To cmd.exe `;` is part of a word: one echo here, two commands to a POSIX shell.
    expect((await judge("echo a; del x")).safe).toBe(false);
    expect(await judge('echo "a & b"')).toEqual({ safe: true });
    expect(await judge("git status && git log -n 5")).toEqual({ safe: true });
  });
});
