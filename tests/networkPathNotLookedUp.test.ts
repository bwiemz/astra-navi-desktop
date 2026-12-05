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
  };
});

const { canonical, classifyCommand, runsOwnCli } = await import("../src/core/riskRules.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

/** Every path the file system was asked about. */
function pathsLookedUp(): string[] {
  return [fsPromises.realpath, fsPromises.lstat, fsPromises.readlink].flatMap((fn) =>
    vi.mocked(fn).mock.calls.map((call) => String(call[0])),
  );
}

const isNetwork = (path: string): boolean => /^[\\/]{2}/.test(path);

beforeEach(() => {
  vi.mocked(fsPromises.realpath).mockClear();
  vi.mocked(fsPromises.lstat).mockClear();
  vi.mocked(fsPromises.readlink).mockClear();
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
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
    expect(pathsLookedUp().filter(isNetwork)).toEqual([]);
  });
});
