/**
 * The macOS capture plan, made on a machine that is not a Mac (as every test of it is on Windows
 * and Linux), where `node:path` is the Windows one.
 *
 * A recorder on the macOS PATH is named the POSIX way: `findExecutableOnMacOsPath` joined
 * `/opt/homebrew/bin` and `rec` with the bare `join`, which on Windows gave
 * `\opt\homebrew\bin\rec`.
 */
import type * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, default: real.win32 };
});

import { sep } from "node:path";
import { findExecutableOnMacOsPath } from "../src/core/platform/macos.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

describe("the macOS capture plan where node:path is Windows'", () => {
  it("stands in Windows' node:path and platform", () => {
    expect(sep).toBe("\\");
    expect(process.platform).toBe("win32");
  });

  it("names a recorder on the macOS PATH with forward slashes", () => {
    const looked: string[] = [];
    const found = findExecutableOnMacOsPath(
      "rec",
      { PATH: ".:relative/dir:/usr/local/bin:/opt/homebrew/bin" },
      (p) => {
        looked.push(p);
        return p === "/opt/homebrew/bin/rec";
      },
    );
    expect(looked).toEqual(["/usr/local/bin/rec", "/opt/homebrew/bin/rec"]);
    expect(found).toBe("/opt/homebrew/bin/rec");
  });
});
