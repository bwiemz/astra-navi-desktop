/**
 * The IDE bridge's canonical path (and the VS Code extension's copy of it) names a real file the
 * way the system does. It took `parse` and `isAbsolute` from `node:path`, so on Windows it walked
 * the Windows path, but it joined what it found with `/`: a PC got `C:/Users/user/…/Game.cpp`
 * back for `C:\Users\user\…\Game.cpp`, while `join`, `dirname` and VS Code all give `\`. Here
 * `node:path` is the Windows one, as it is on Windows, and the platform is Windows too.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, posix: real.posix, win32: real.win32, default: real.win32 };
});

import { posix, sep } from "node:path";
import { resolveCanonicalSync } from "../ide-bridge/vscode/src/testRunner.ts";
import { resolveCanonicalPathSync } from "../src/core/ideBridge.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const made: string[] = [];

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A real folder, its name joined by the real `posix` (the mock stands in Windows' for the code). */
function realFolder(prefix: string): string {
  const dir = realpathSync(mkdtempSync(posix.join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

/** What Windows' `node:path` makes of a path: every separator a backslash. */
function windowsNamed(path: string): string {
  return path.replace(/\//g, "\\");
}

const CANONICALIZERS = [
  ["the IDE bridge", resolveCanonicalPathSync],
  ["the VS Code extension", resolveCanonicalSync],
] as const;

describe.each(CANONICALIZERS)("%s's canonical path where node:path is Windows'", (_, canon) => {
  it("stands in Windows' node:path", () => {
    expect(sep).toBe("\\");
  });

  // A folder no system has, so that on Windows too the walk looks at nothing real (no profile, and
  // no network share: a `\\server\share` path would be looked up on the network there).
  it("names a missing file on a drive with backslashes, however it was written", () => {
    const file = "C:\\astra-canon-missing\\ws\\Source\\Game\\Game.cpp";
    expect(canon(file)).toEqual({ path: file, loop: false });
    expect(canon("C:/astra-canon-missing/ws/src/a.ts")).toEqual({
      path: "C:\\astra-canon-missing\\ws\\src\\a.ts",
      loop: false,
    });
    expect(canon("C:\\astra-canon-missing\\ws\\..\\other\\b.ts").path).toBe(
      "C:\\astra-canon-missing\\other\\b.ts",
    );
    expect(canon("C:\\").path).toBe("C:\\");
  });

  it("names a real file reached through a link with backslashes", () => {
    const dir = realFolder("astra-canon-native-");
    mkdirSync(posix.join(dir, "Source"));
    const real = posix.join(dir, "Source", "Game.cpp");
    writeFileSync(real, "// game\n", "utf8");
    const link = posix.join(dir, "link.cpp");
    symlinkSync(real, link);

    expect(canon(link)).toEqual({ path: windowsNamed(real), loop: false });
    expect(canon(windowsNamed(real))).toEqual({ path: windowsNamed(real), loop: false });
  });

  it("names the link of a loop with backslashes too", () => {
    const dir = realFolder("astra-canon-loop-");
    const a = posix.join(dir, "a");
    const b = posix.join(dir, "b");
    symlinkSync(b, a);
    symlinkSync(a, b);

    const res = canon(posix.join(a, "x.ts"));
    expect(res.loop).toBe(true);
    expect(res.path).not.toContain("/");
  });
});
