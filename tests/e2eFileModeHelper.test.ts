/**
 * The e2e suites check that a file is private with `assertFileMode`. On Windows there are no
 * POSIX permission bits: Node reports every file and folder as 0o666 (0o444 when read-only),
 * whatever its ACL says, so the check failed 27 times on a Windows PC for files the product had
 * made correctly. There it now checks what Windows can show: the file is there, is a regular
 * file (a folder, for a folder's mode) and not a link, and is inside a test's own private
 * folder. These run with the platform forced; on Linux the mode is still checked exactly.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, type TestContext } from "vitest";

import { assertFileMode } from "./e2e/helpers/assertions.ts";
import { InvariantViolationError } from "./e2e/helpers/errors.ts";
import { createE2eSandbox, type E2eSandbox } from "./e2e/helpers/sandbox.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
/** The system these run on, whatever platform a test forces. */
const hostPlatform = process.platform;

function forcePlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

let sb: E2eSandbox | null = null;
let outside = "";

beforeEach(async () => {
  // Made before any platform is forced: the sandbox sets Windows' home variables on Windows.
  sb = await createE2eSandbox("file-mode-helper");
  outside = mkdtempSync(join(tmpdir(), "astra-e2e-outside-"));
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  await sb?.dispose();
  sb = null;
  rmSync(outside, { recursive: true, force: true });
});

function sandbox(): E2eSandbox {
  if (!sb) throw new Error("no sandbox");
  return sb;
}

/** A file as Windows reports every writable file: mode 0o666. */
function everyoneMode(path: string): string {
  writeFileSync(path, "x", { mode: 0o666 });
  chmodSync(path, 0o666);
  return path;
}

/** A link at `at` to `target`, or the test is skipped where this host may not make one. */
function linkOrSkip(ctx: TestContext, target: string, at: string, kind: "file" | "dir"): void {
  try {
    symlinkSync(target, at, kind);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (hostPlatform === "win32" && code === "EPERM") {
      ctx.skip("this Windows account may not make links (no Developer Mode or admin)");
    }
    throw error;
  }
}

describe("assertFileMode on Windows", () => {
  it("takes a file in a test's private folder, whatever mode Windows reports for it", async () => {
    const file = everyoneMode(join(sandbox().dataDir, "her.db"));
    forcePlatform("win32");
    await expect(assertFileMode(file, 0o600)).resolves.toBeUndefined();
  });

  it("takes a folder for a folder's mode, and the private folder itself", async () => {
    forcePlatform("win32");
    await expect(assertFileMode(sandbox().dataDir, 0o700)).resolves.toBeUndefined();
    await expect(assertFileMode(sandbox().root, 0o700)).resolves.toBeUndefined();
  });

  it("refuses a file that is not there", async () => {
    forcePlatform("win32");
    await expect(assertFileMode(join(sandbox().dataDir, "missing.db"), 0o600)).rejects.toThrow(
      /there is none/,
    );
  });

  it("refuses a folder where a file is expected, and a file where a folder is", async () => {
    const file = everyoneMode(join(sandbox().dataDir, "token"));
    forcePlatform("win32");
    await expect(assertFileMode(sandbox().dataDir, 0o600)).rejects.toThrow(/not a regular file/);
    await expect(assertFileMode(file, 0o700)).rejects.toThrow(/not a folder/);
  });

  it("refuses a file outside every test's private folder", async () => {
    const file = everyoneMode(join(outside, "her.db"));
    forcePlatform("win32");
    await expect(assertFileMode(file, 0o600)).rejects.toThrow(InvariantViolationError);
    await expect(assertFileMode(file, 0o600)).rejects.toThrow(/not inside a test's private folder/);
  });

  it("refuses a file once its test's private folder is gone", async () => {
    const file = everyoneMode(join(sandbox().dataDir, "her.db"));
    const other = await createE2eSandbox("file-mode-helper-2");
    const elsewhere = everyoneMode(join(other.dataDir, "her.db"));
    await other.dispose();
    forcePlatform("win32");
    await expect(assertFileMode(file, 0o600)).resolves.toBeUndefined();
    await expect(assertFileMode(elsewhere, 0o600)).rejects.toThrow(/there is none/);
  });

  it("refuses a link, even to a file in the private folder", async (ctx) => {
    const target = everyoneMode(join(sandbox().dataDir, "her.db"));
    const link = join(sandbox().dataDir, "her-link.db");
    linkOrSkip(ctx, target, link, "file");
    forcePlatform("win32");
    await expect(assertFileMode(link, 0o600)).rejects.toThrow(/is a link/);
  });

  it("refuses a file reached through a linked folder that leads outside", async (ctx) => {
    everyoneMode(join(outside, "her.db"));
    const linkedFolder = join(sandbox().dataDir, "linked");
    linkOrSkip(ctx, outside, linkedFolder, "dir");
    forcePlatform("win32");
    await expect(assertFileMode(join(linkedFolder, "her.db"), 0o600)).rejects.toThrow(
      /not inside a test's private folder/,
    );
  });
});

describe("assertFileMode elsewhere", () => {
  it("still refuses a file whose mode is not the one expected", async () => {
    const file = everyoneMode(join(sandbox().dataDir, "her.db"));
    forcePlatform("linux");
    await expect(assertFileMode(file, 0o600)).rejects.toThrow(/to have mode 0o600, got 0o666/);
  });

  // Only on a POSIX host: Windows reports 0o666 for every file, so 0o600 cannot be shown there.
  const onAPosixHost = it.skipIf(hostPlatform === "win32");
  onAPosixHost("takes a file with exactly that mode, wherever it is", async () => {
    mkdirSync(join(outside, "private"), { mode: 0o700 });
    const file = join(outside, "private", "her.db");
    writeFileSync(file, "x", { mode: 0o600 });
    chmodSync(file, 0o600);
    forcePlatform("linux");
    await expect(assertFileMode(file, 0o600)).resolves.toBeUndefined();
  });
});
