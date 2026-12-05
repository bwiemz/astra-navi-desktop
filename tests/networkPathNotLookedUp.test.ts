/**
 * On Windows, looking up a network path (`\\host\share\...`) on disk makes the system reach
 * out to that machine and offer it the account's sign-in. A command she proposes is judged
 * before anyone is asked about it, so judging it must never look such a path up: that would
 * hand the user's sign-in to whatever machine the command names, unasked.
 */
import * as fsPromises from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsPromises>();
  return {
    ...real,
    realpath: vi.fn(real.realpath),
    lstat: vi.fn(real.lstat),
    readlink: vi.fn(real.readlink),
    stat: vi.fn(real.stat),
    readdir: vi.fn(real.readdir),
    readFile: vi.fn(real.readFile),
  };
});

const { canonical, classifyCommand, runsOwnCli, touchesGitControl } =
  await import("../src/core/riskRules.ts");
const { gitRunsProgramIn } = await import("../src/core/shell.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

/** Every path the file system was asked about. */
function pathsLookedUp(): string[] {
  return [
    fsPromises.realpath,
    fsPromises.lstat,
    fsPromises.readlink,
    fsPromises.stat,
    fsPromises.readdir,
    fsPromises.readFile,
  ].flatMap((fn) => vi.mocked(fn).mock.calls.map((call) => String(call[0])));
}

const isNetwork = (path: string): boolean => /^[\\/]{2}/.test(path);

beforeEach(() => {
  vi.mocked(fsPromises.realpath).mockClear();
  vi.mocked(fsPromises.lstat).mockClear();
  vi.mocked(fsPromises.readlink).mockClear();
  vi.mocked(fsPromises.stat).mockClear();
  vi.mocked(fsPromises.readdir).mockClear();
  vi.mocked(fsPromises.readFile).mockClear();
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

describe("judging a command on Windows", () => {
  it("never looks up a network path it names", async () => {
    // 198.51.100.0/24 is set aside for documentation; nothing is reached either way.
    const paths = [
      "\\\\198.51.100.7\\share\\notes.txt",
      "//198.51.100.7/share/notes.txt",
      "\\\\?\\UNC\\198.51.100.7\\share\\notes.txt",
    ];
    for (const path of paths) await canonical(path);
    const ctx = {
      workspace: "C:\\Users\\someone\\Documents\\Astra-Navi",
      home: "C:\\Users\\someone",
    };
    await classifyCommand("type \\\\198.51.100.7\\share\\notes.txt", ctx);
    await classifyCommand('copy "//198.51.100.7/share/a.ps1" .', ctx);
    await runsOwnCli("node \\\\198.51.100.7\\share\\run.js", ctx.workspace);
    // The program itself on a share, a folder on a share, and a share on the search path.
    vi.stubEnv("PATH", "\\\\198.51.100.7\\tools;C:\\Windows\\System32");
    // (Asked about either way; on this test's POSIX paths a relative name resolves into the
    // checkout, so it may also read as her code.)
    const askedAbout = ["unknown", "code"];
    expect(askedAbout).toContain(
      await runsOwnCli("\\\\198.51.100.7\\share\\tool.cmd run", ctx.workspace),
    );
    expect(askedAbout).toContain(
      await runsOwnCli("cd \\\\198.51.100.7\\share && .\\tool.cmd run", ctx.workspace),
    );
    expect(askedAbout).toContain(await runsOwnCli("navi skills own", ctx.workspace));
    // A git command on a share is not read for its settings, and is not taken to only look.
    expect(await gitRunsProgramIn("git -C \\\\198.51.100.7\\share status", ctx.workspace)).not.toBe(
      null,
    );
    // A write to a share cannot be told apart from a write to git's files there: asked.
    expect(
      await touchesGitControl("copy hook.cmd \\\\198.51.100.7\\share\\r\\hooks\\pre-commit", ctx),
    ).toBe(true);
    expect(pathsLookedUp().filter(isNetwork)).toEqual([]);
  });
});
