import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  openTransientDirs,
  removeLegacyTransientFolders,
  TransientDirRefusedError,
  userCacheDir,
} from "../src/core/transientDirs.ts";

/**
 * The folders for files of the moment (`src/core/transientDirs.ts`): never inside the data
 * folder, one per running instance, cleared of what instances that are gone left behind.
 * `tests/zpScratchOutsideDataDir.test.ts` and `tests/zpWorkspacesOutsideDataDir.test.ts` show
 * the same through a running daemon.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Every entry under `dir` that is not a folder, as paths relative to it. */
async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) await walk(path);
      else found.push(relative(dir, path));
    }
  };
  await walk(dir);
  return found.sort();
}

describe("openTransientDirs", () => {
  it("refuses a runtime or cache folder inside the data folder, directly or through a link, instead of writing there", async () => {
    const root = await tempDir("astra-zp-transient-");
    const dataDir = join(root, "data");
    await mkdir(join(dataDir, "inner"), { recursive: true });
    const outside = join(root, "outside");
    await mkdir(outside);

    await expect(
      openTransientDirs(dataDir, { runtimeDir: join(dataDir, "inner"), cacheDir: outside }),
    ).rejects.toBeInstanceOf(TransientDirRefusedError);
    await expect(
      openTransientDirs(dataDir, { runtimeDir: outside, cacheDir: dataDir }),
    ).rejects.toBeInstanceOf(TransientDirRefusedError);
    // A link that leads back into the data folder is followed before it is decided.
    await symlink(join(dataDir, "inner"), join(root, "link"));
    await expect(
      openTransientDirs(dataDir, { runtimeDir: outside, cacheDir: join(root, "link") }),
    ).rejects.toBeInstanceOf(TransientDirRefusedError);
    await expect(
      openTransientDirs(dataDir, { runtimeDir: "relative/run", cacheDir: outside }),
    ).rejects.toBeInstanceOf(TransientDirRefusedError);
    expect(await filesUnder(dataDir)).toEqual([]);
    expect(await readdir(join(dataDir, "inner"))).toEqual([]);
  });

  it("gives each instance its own folders, creates nothing until something is written, and releases only its own", async () => {
    const root = await tempDir("astra-zp-transient-");
    const dataDir = join(root, "data");
    const options = { runtimeDir: join(root, "run"), cacheDir: join(root, "cache") };
    const first = await openTransientDirs(dataDir, {
      ...options,
      pid: 1001,
      isProcessAlive: () => true,
    });
    const second = await openTransientDirs(dataDir, {
      ...options,
      pid: 1002,
      isProcessAlive: () => true,
    });
    expect(first.scratch).not.toBe(second.scratch);
    expect(first.workspaces).not.toBe(second.workspaces);
    for (const dirs of [first, second]) {
      expect(dirs.scratch.startsWith(`${join(root, "run")}/`)).toBe(true);
      expect(dirs.workspaces.startsWith(`${join(root, "cache")}/`)).toBe(true);
    }
    expect(existsSync(join(root, "run"))).toBe(false);
    expect(existsSync(join(root, "cache"))).toBe(false);

    for (const dirs of [first, second]) {
      await mkdir(dirs.scratch, { recursive: true });
      await mkdir(dirs.workspaces, { recursive: true });
      await writeFile(join(dirs.scratch, "a.png"), "x");
      await writeFile(join(dirs.workspaces, "b.conf"), "x");
    }
    // A third instance starts while both run: it clears nothing of theirs.
    await openTransientDirs(dataDir, { ...options, pid: 1003, isProcessAlive: () => true });
    expect(existsSync(join(first.scratch, "a.png"))).toBe(true);
    expect(existsSync(join(second.workspaces, "b.conf"))).toBe(true);

    await first.release();
    expect(existsSync(first.scratch)).toBe(false);
    expect(existsSync(first.workspaces)).toBe(false);
    expect(existsSync(join(second.scratch, "a.png"))).toBe(true);
    // The second one's process is gone: the next instance clears what it left.
    await openTransientDirs(dataDir, {
      ...options,
      pid: 1004,
      isProcessAlive: (pid) => pid !== 1002,
    });
    expect(existsSync(second.scratch)).toBe(false);
    expect(existsSync(second.workspaces)).toBe(false);
  });

  it("names the user's own cache folder on each system", () => {
    const home = "/home/tester";
    expect(userCacheDir({ platform: "linux", env: {}, homeDir: home })).toBe(
      "/home/tester/.cache/astra-navi",
    );
    expect(
      userCacheDir({ platform: "linux", env: { XDG_CACHE_HOME: "/var/c" }, homeDir: home }),
    ).toBe("/var/c/astra-navi");
    expect(userCacheDir({ platform: "darwin", env: {}, homeDir: "/Users/tester" })).toBe(
      "/Users/tester/Library/Caches/astra-navi",
    );
    expect(userCacheDir({ platform: "win32", env: {}, homeDir: home }).replaceAll("\\", "/")).toBe(
      "/home/tester/AppData/Local/astra-navi/Cache",
    );
    expect(userCacheDir({ env: { ASTRA_NAVI_CACHE_DIR: "/tmp/over" } })).toBe("/tmp/over");
    expect(() => userCacheDir({ env: { ASTRA_NAVI_CACHE_DIR: "not/absolute" } })).toThrow(
      TransientDirRefusedError,
    );
  });

  it("removeLegacyTransientFolders leaves a link at an old name where it is, unfollowed, and names it", async () => {
    const root = await tempDir("astra-zp-transient-");
    const dataDir = join(root, "data");
    const elsewhere = join(root, "elsewhere");
    await mkdir(dataDir);
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "keep.txt"), "not hers to delete");
    await symlink(elsewhere, join(dataDir, "scratch"));
    // She never made a link there: it is not recognisably hers, so it is not hers to remove.
    expect(await removeLegacyTransientFolders(dataDir)).toEqual({
      removed: [],
      moved: [],
      left: [{ path: "scratch", why: "link" }],
    });
    expect(existsSync(join(dataDir, "scratch"))).toBe(true);
    expect(existsSync(join(elsewhere, "keep.txt"))).toBe(true);
  });
});
