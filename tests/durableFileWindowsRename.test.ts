import type * as NodeFs from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * On Windows, a rename over a file that another program has open (antivirus, the search
 * indexer, another of her programs reading it) fails for a moment with EPERM, EACCES or EBUSY.
 * Her durable writes retry that rename a few times, briefly, and then give up with the last
 * error, leaving the old file whole: never a copy over it, which a crash could leave half done.
 *
 * This machine runs Linux, so the platform is forced to "win32" and those error codes are
 * injected into the very rename calls the product makes. What NTFS itself does (which handles
 * really block a rename, and for how long) is not exercised here.
 *
 * Windows has no folder flush either (src/core/durableFile.ts): there a durable write is "the
 * new file flushed, then placed", and the folder is not opened. The order is watched in the same
 * calls (keyFilesDurable.test.ts and profileRestoreDurable.test.ts expect it on a real Windows).
 */

const inject = vi.hoisted(() => ({
  /** The file whose renames fail; each call takes the next code (none left: it succeeds). */
  target: null as string | null,
  codes: [] as string[],
  calls: 0,
  /** When each of those renames was tried (`performance.now()`). */
  triedAt: [] as number[],
  /** Every path opened for writing, and every path copied to. */
  writtenTo: [] as string[],
  /** In order: each path opened, flushed, and each file placed by a rename. */
  steps: [] as string[],
  fdPaths: new Map<number, string>(),
}));

function failRename(to: unknown): void {
  if (inject.target === null || resolve(String(to)) !== inject.target) return;
  inject.calls += 1;
  inject.triedAt.push(performance.now());
  const code = inject.codes.shift();
  if (code) {
    throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
  }
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      failRename(to);
      actual.renameSync(from, to);
      inject.steps.push(`place ${resolve(from)} -> ${resolve(to)}`);
    },
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      const flags = args[1];
      if (typeof flags === "number" && (flags & actual.constants.O_WRONLY) !== 0) {
        inject.writtenTo.push(resolve(String(args[0])));
      }
      const fd = actual.openSync(...args);
      inject.fdPaths.set(fd, resolve(String(args[0])));
      inject.steps.push(`open ${resolve(String(args[0]))}`);
      return fd;
    },
    fsyncSync: (fd: number): void => {
      actual.fsyncSync(fd);
      inject.steps.push(`flush ${inject.fdPaths.get(fd) ?? "?"}`);
    },
    closeSync: (fd: number): void => {
      inject.fdPaths.delete(fd);
      actual.closeSync(fd);
    },
    copyFileSync: (...args: Parameters<typeof actual.copyFileSync>): void => {
      inject.writtenTo.push(resolve(String(args[1])));
      actual.copyFileSync(...args);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      failRename(to);
      await actual.rename(from, to);
      inject.steps.push(`place ${resolve(from)} -> ${resolve(to)}`);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const flags = args[1];
      const path = resolve(String(args[0]));
      if (typeof flags === "number" && (flags & actual.constants.O_WRONLY) !== 0) {
        inject.writtenTo.push(path);
      }
      const handle = await actual.open(...args);
      inject.steps.push(`open ${path}`);
      const sync = handle.sync.bind(handle);
      handle.sync = async (): Promise<void> => {
        await sync();
        inject.steps.push(`flush ${path}`);
      };
      return handle;
    },
    copyFile: async (...args: Parameters<typeof actual.copyFile>): Promise<void> => {
      inject.writtenTo.push(resolve(String(args[1])));
      return actual.copyFile(...args);
    },
  };
});

import {
  WINDOWS_RENAME_RETRY_DELAYS_MS,
  writeFileDurably,
  writeFileDurablySync,
} from "../src/core/durableFile.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const dirs: string[] = [];

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  inject.target = null;
  inject.codes = [];
  inject.calls = 0;
  inject.triedAt = [];
  inject.writtenTo = [];
  inject.steps = [];
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The time from each try of the target's rename to the next: the writer's waits alone. The
 * write around them is not timed, since its flush to the disk can take seconds on a busy runner.
 */
function waitsBetweenTries(): { count: number; total: number } {
  const waits = inject.triedAt.slice(1).map((at, index) => at - (inject.triedAt[index] ?? at));
  return { count: waits.length, total: waits.reduce((sum, wait) => sum + wait, 0) };
}

function onPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

/** A folder with `key-slots.json` holding "old", and its renames set to fail with `codes`. */
function folderWithTarget(codes: string[]): { dir: string; target: string } {
  const dir = mkdtempSync(join(tmpdir(), "astra-win-rename-"));
  dirs.push(dir);
  const target = join(dir, "key-slots.json");
  writeFileSync(target, "old", { mode: 0o600 });
  inject.target = resolve(target);
  inject.codes = [...codes];
  inject.calls = 0;
  inject.triedAt = [];
  inject.writtenTo = [];
  inject.steps = [];
  return { dir, target };
}

const writers = {
  // Async, so a throw becomes a rejection, as the async writer's does.
  sync: async (target: string, bytes: Buffer): Promise<void> => {
    writeFileDurablySync(target, bytes);
  },
  async: (target: string, bytes: Buffer): Promise<void> => writeFileDurably(target, bytes),
} as const;

describe.each(Object.entries(writers))("a durable write (%s) on Windows", (_name, write) => {
  it("retries a rename refused while the file is held, and the new bytes land whole", async () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      const { dir, target } = folderWithTarget([code, code]);
      onPlatform("win32");
      await write(target, Buffer.from(`new after ${code}`));
      expect(readFileSync(target, "utf8")).toBe(`new after ${code}`);
      expect(inject.calls).toBe(3);
      // Two waits (10 and 20 ms) between the three tries.
      const waited = waitsBetweenTries();
      expect(waited.count).toBe(2);
      expect(waited.total).toBeLessThan(1000);
      expect(readdirSync(dir)).toEqual(["key-slots.json"]);
    }
  });

  it("gives up after a bounded backoff with the last error, leaving the old file whole and no copy", async () => {
    const { dir, target } = folderWithTarget(Array.from({ length: 50 }, () => "EBUSY"));
    onPlatform("win32");
    const failed = await write(target, Buffer.from("new")).then(
      () => null,
      (error: unknown) => error as NodeJS.ErrnoException,
    );
    expect(failed?.code).toBe("EBUSY");
    // Six tries: the first, and one after each wait (10, 20, 40, 80, 160 ms: 310 ms in all).
    expect(WINDOWS_RENAME_RETRY_DELAYS_MS).toEqual([10, 20, 40, 80, 160]);
    expect(inject.calls).toBe(WINDOWS_RENAME_RETRY_DELAYS_MS.length + 1);
    const waited = waitsBetweenTries();
    expect(waited.count).toBe(WINDOWS_RENAME_RETRY_DELAYS_MS.length);
    expect(waited.total).toBeGreaterThanOrEqual(300);
    expect(waited.total).toBeLessThan(1000);
    expect(readFileSync(target, "utf8")).toBe("old");
    // Only ever the temporary file beside it was written; it is gone again.
    expect(inject.writtenTo.filter((path) => path === resolve(target))).toEqual([]);
    expect(readdirSync(dir)).toEqual(["key-slots.json"]);
  });

  it("does not retry other errors, nor on other platforms", async () => {
    const other = folderWithTarget(["ENOENT"]);
    onPlatform("win32");
    await expect(write(other.target, Buffer.from("new"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(inject.calls).toBe(1);

    // Each other platform by name: on a Windows PC the real platform is win32 itself, where
    // this EPERM is rightly tried again (and then succeeds, the one injected error spent).
    for (const platform of ["linux", "darwin"] as const) {
      const elsewhere = folderWithTarget(["EPERM"]);
      onPlatform(platform);
      await expect(write(elsewhere.target, Buffer.from("new")), platform).rejects.toMatchObject({
        code: "EPERM",
      });
      expect(inject.calls, platform).toBe(1);
      expect(readFileSync(elsewhere.target, "utf8"), platform).toBe("old");
    }
  });

  it("flushes the new file before it is placed, and leaves the folder alone (no flush there)", async () => {
    // Elsewhere the folder is flushed after: asked of the real filesystem, so not on a real
    // Windows, which refuses a folder's flush (the very reason the product leaves it out there).
    const platforms: NodeJS.Platform[] =
      realPlatform?.value === "win32" ? ["win32"] : ["win32", "linux"];
    for (const platform of platforms) {
      const { dir, target } = folderWithTarget([]);
      onPlatform(platform);
      await write(target, Buffer.from(`new on ${platform}`));
      // With Windows stood in, the new file is opened under a name of its own and given its
      // temporary name by a hard link (src/core/noFollowOpen.ts): the same file by either name.
      const steps = inject.steps.map((step) =>
        step
          .replaceAll(resolve(dir), "<folder>")
          .replaceAll("\\", "/")
          .replace(/key-slots\.json\.[0-9a-f]{16}\.tmp/g, "<new file>")
          .replace(/\.astra-new-[0-9a-f]{24}/g, "<new file>"),
      );
      const flushedThenPlaced = [
        "open <folder>/<new file>",
        "flush <folder>/<new file>",
        "place <folder>/<new file> -> <folder>/key-slots.json",
      ];
      expect(steps, platform).toEqual(
        platform === "win32"
          ? flushedThenPlaced
          : [...flushedThenPlaced, "open <folder>", "flush <folder>"],
      );
      expect(readFileSync(target, "utf8")).toBe(`new on ${platform}`);
    }
  });
});
