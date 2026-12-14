import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openTransientDirs,
  removeLegacyTransientFolders,
  TransientDirRefusedError,
  userCacheDir,
} from "../src/core/transientDirs.ts";
import { testLimit } from "./helpers/testLimit.ts";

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

/** Sets `dir`'s modification time `ms` into the past: as a folder nothing has touched since. */
async function untouchedFor(dir: string, ms: number): Promise<void> {
  const then = new Date(Date.now() - ms);
  await utimes(dir, then, then);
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
      expect(dirs.scratch.startsWith(`${join(root, "run")}${sep}`)).toBe(true);
      expect(dirs.workspaces.startsWith(`${join(root, "cache")}${sep}`)).toBe(true);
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
    // The second one's process is gone, and its folders have gone untouched since: the next
    // instance clears what it left, once it has been running a little.
    for (const dirs of [second.scratch, second.workspaces]) {
      await untouchedFor(join(dirs, ".."), 60 * 60_000);
    }
    const next = await openTransientDirs(dataDir, {
      ...options,
      pid: 1004,
      isProcessAlive: (pid) => pid !== 1002,
      heartbeatMs: 25,
    });
    await vi.waitFor(
      () => {
        expect(existsSync(second.scratch)).toBe(false);
        expect(existsSync(second.workspaces)).toBe(false);
      },
      { timeout: 5_000, interval: 25 },
    );
    await next.release();
  });

  it("does not clear what may be live: a folder whose process looks gone, or one of this process under another id, while either is being touched", async () => {
    const root = await tempDir("astra-zp-transient-");
    const dataDir = join(root, "data");
    const options = { runtimeDir: join(root, "run"), cacheDir: join(root, "cache") };
    // One running in another PID namespace (to this one, its process looks gone), and a second
    // instance in the process the next one opens in.
    const elsewhere = await openTransientDirs(dataDir, {
      ...options,
      pid: 3001,
      instanceId: "aaaaaaaa",
    });
    const twin = await openTransientDirs(dataDir, {
      ...options,
      pid: 3002,
      instanceId: "bbbbbbbb",
    });
    for (const dirs of [elsewhere, twin]) {
      await mkdir(dirs.scratch, { recursive: true });
      await mkdir(dirs.workspaces, { recursive: true });
      await writeFile(join(dirs.scratch, "a.png"), "x");
      await writeFile(join(dirs.workspaces, "work.txt"), "unsaved work");
    }
    const seesEveryProcessGone = { ...options, pid: 3002, isProcessAlive: () => false };

    // A third instance, in the twin's process, that takes every process for gone: it runs
    // long enough to judge other instances' folders many times over, and keeps both.
    const next = await openTransientDirs(dataDir, {
      ...seesEveryProcessGone,
      instanceId: "cccccccc",
      heartbeatMs: 25,
    });
    await new Promise((done) => setTimeout(done, 400));
    for (const dirs of [elsewhere, twin]) {
      expect(existsSync(join(dirs.scratch, "a.png"))).toBe(true);
      expect(existsSync(join(dirs.workspaces, "work.txt"))).toBe(true);
    }
    await next.release();

    // Then they go untouched for longer than a live instance ever leaves them (the machine
    // may have slept, too). An instance that starts now does not judge them as it opens:
    // their owners, if the machine just woke, have not had a beat yet.
    for (const dirs of [elsewhere, twin]) {
      await untouchedFor(join(dirs.scratch, ".."), 60 * 60_000);
      await untouchedFor(join(dirs.workspaces, ".."), 60 * 60_000);
    }
    const justWoken = await openTransientDirs(dataDir, {
      ...seesEveryProcessGone,
      instanceId: "dddddddd",
    });
    for (const dirs of [elsewhere, twin]) {
      expect(existsSync(join(dirs.workspaces, "work.txt"))).toBe(true);
    }
    await justWoken.release();

    // Once it has run a while, still untouched, they are a crash's, and cleared.
    const after = await openTransientDirs(dataDir, {
      ...seesEveryProcessGone,
      instanceId: "eeeeeeee",
      heartbeatMs: 25,
    });
    await vi.waitFor(
      () => {
        for (const dirs of [elsewhere, twin]) {
          expect(existsSync(dirs.scratch)).toBe(false);
          expect(existsSync(dirs.workspaces)).toBe(false);
        }
      },
      { timeout: 5_000, interval: 25 },
    );
    await after.release();
    elsewhere.releaseSync();
    twin.releaseSync();
  });

  it("after the machine sleeps, judges no other instance's folders until it has beaten on time twice", async () => {
    const root = await tempDir("astra-zp-transient-");
    const dataDir = join(root, "data");
    const options = { runtimeDir: join(root, "run"), cacheDir: join(root, "cache") };
    // The test beats for the instance, one beat at a time, and its clock moves one beat per
    // beat: on a real 200 ms interval a runner that stalled for two beats let them judge the
    // folders before the test had touched the live one (CI, Windows). A beat reads the clock as
    // the interval fires it, so a clock read during `beatOnce`'s tick is a beat beginning; the
    // instance begins none while its last is still running.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let clockMs = Date.now();
    let ticking = false;
    let beatsBegun = 0;
    let sleepsFor = 0;
    try {
      const running = await openTransientDirs(dataDir, {
        ...options,
        pid: 7001,
        isProcessAlive: (pid) => pid === 7001,
        heartbeatMs: 200,
        now: () => {
          if (ticking) {
            beatsBegun += 1;
            clockMs += sleepsFor + 200;
            sleepsFor = 0;
          }
          return clockMs;
        },
      });
      /** Fires the heartbeat until a beat begins, which is once the one before has ended. */
      const beatOnce = async (): Promise<void> => {
        const before = beatsBegun;
        const giveUpAt = Date.now() + 10_000;
        for (;;) {
          ticking = true;
          try {
            vi.advanceTimersByTime(200);
          } finally {
            ticking = false;
          }
          if (beatsBegun > before) return;
          if (Date.now() > giveUpAt) throw new Error("the instance's last beat never ended");
          await new Promise((done) => setTimeout(done, 5));
        }
      };
      await mkdir(running.scratch, { recursive: true });
      const home = join(running.scratch, "..");
      // Two other instances touched their folders a moment ago: one live in another PID
      // namespace, one that is about to crash. From here, both processes look gone.
      const elsewhere = join(home, "..", "i-7002-0badc0de");
      const crashing = join(home, "..", "i-7003-0badc0de");
      for (const dir of [elsewhere, crashing]) {
        await mkdir(join(dir, "scratch"), { recursive: true });
        await utimes(dir, new Date(clockMs), new Date(clockMs));
      }
      // Beaten on time twice, it judges both, and keeps them; the third beat begins only once
      // that second beat's judging has ended.
      for (let n = 0; n < 3; n += 1) await beatOnce();
      expect(existsSync(elsewhere)).toBe(true);
      expect(existsSync(crashing)).toBe(true);

      // The machine sleeps for an hour: on waking, both folders look an hour untouched, until
      // their owners' next beat. This instance's first beat after waking judges nothing, which
      // shows once the beat after it begins (judging nothing either: one beat on time).
      sleepsFor = 60 * 60_000;
      await beatOnce();
      await beatOnce();
      expect(existsSync(elsewhere)).toBe(true);
      expect(existsSync(crashing)).toBe(true);
      // The live one's owner beats; the other has none. Once this instance has beaten on time
      // twice, the crash's is cleared and the live one kept.
      await utimes(elsewhere, new Date(clockMs), new Date(clockMs));
      await beatOnce();
      await beatOnce();
      expect(existsSync(crashing)).toBe(false);
      expect(existsSync(elsewhere)).toBe(true);
      await running.release();
    } finally {
      vi.useRealTimers();
    }
  }, testLimit(30_000));

  it("clears a folder whose process id is in use again only once it has gone untouched for a day", async () => {
    const root = await tempDir("astra-zp-transient-");
    const dataDir = join(root, "data");
    const options = { runtimeDir: join(root, "run"), cacheDir: join(root, "cache") };
    const opened = await openTransientDirs(dataDir, { ...options, pid: 4001 });
    const tagRoot = join(opened.scratch, "..", "..");
    await opened.release();
    const hours = join(tagRoot, "i-4002-0badc0de");
    const days = join(tagRoot, "i-4003-0badc0de");
    for (const dir of [hours, days]) {
      await mkdir(join(dir, "scratch"), { recursive: true });
      await writeFile(join(dir, "scratch", "a.png"), "x");
    }
    await untouchedFor(hours, 60 * 60_000);
    await untouchedFor(days, 2 * 24 * 60 * 60_000);
    // Both ids belong to a running process (another program has them now, say).
    const next = await openTransientDirs(dataDir, {
      ...options,
      pid: 4004,
      isProcessAlive: () => true,
      heartbeatMs: 25,
    });
    await vi.waitFor(() => expect(existsSync(days)).toBe(false), {
      timeout: 5_000,
      interval: 25,
    });
    expect(existsSync(join(hours, "scratch", "a.png"))).toBe(true);
    await next.release();
  });

  it("while it runs, touches its own folders and clears what an instance that is gone left, and stops when released", async () => {
    const root = await tempDir("astra-zp-transient-");
    const dataDir = join(root, "data");
    const options = { runtimeDir: join(root, "run"), cacheDir: join(root, "cache") };
    const running = await openTransientDirs(dataDir, {
      ...options,
      pid: 5001,
      isProcessAlive: (pid) => pid === 5001,
      heartbeatMs: 25,
    });
    await mkdir(running.scratch, { recursive: true });
    await mkdir(running.workspaces, { recursive: true });
    await writeFile(join(running.workspaces, "work.txt"), "unsaved work");
    const home = join(running.scratch, "..");
    await untouchedFor(home, 60 * 60_000);
    // A crash's, left after this instance opened.
    const crashed = join(home, "..", "i-5002-0badc0de");
    await mkdir(join(crashed, "scratch"), { recursive: true });
    await writeFile(join(crashed, "scratch", "a.png"), "x");
    await untouchedFor(crashed, 60 * 60_000);

    await vi.waitFor(
      async () => {
        expect(existsSync(crashed)).toBe(false);
        expect(Date.now() - (await stat(home)).mtimeMs).toBeLessThan(60_000);
      },
      { timeout: 5_000, interval: 25 },
    );
    // Its own folders are never what it clears while it runs.
    expect(existsSync(join(running.workspaces, "work.txt"))).toBe(true);

    await running.release();
    const another = join(home, "..", "i-5003-0badc0de");
    await mkdir(another, { recursive: true });
    await untouchedFor(another, 60 * 60_000);
    await new Promise((done) => setTimeout(done, 150));
    expect(existsSync(another)).toBe(true);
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
    // Each system's folder by that system's path rules, whichever system asks: a Windows
    // folder from Linux and a Linux one from Windows come out as they would there.
    const winHome = "C:\\Users\\tester";
    expect(userCacheDir({ platform: "win32", env: {}, homeDir: winHome })).toBe(
      "C:\\Users\\tester\\AppData\\Local\\astra-navi\\Cache",
    );
    expect(
      userCacheDir({ platform: "win32", env: { LOCALAPPDATA: "D:\\Local" }, homeDir: winHome }),
    ).toBe("D:\\Local\\astra-navi\\Cache");
    expect(
      userCacheDir({ platform: "win32", env: { LOCALAPPDATA: "Local" }, homeDir: winHome }),
    ).toBe("C:\\Users\\tester\\AppData\\Local\\astra-navi\\Cache");
    expect(
      userCacheDir({ platform: "linux", env: { XDG_CACHE_HOME: "C:\\c" }, homeDir: home }),
    ).toBe("/home/tester/.cache/astra-navi");
    // The override names a folder on this system, by its rules.
    expect(userCacheDir({ env: { ASTRA_NAVI_CACHE_DIR: "/tmp/over" } })).toBe(resolve("/tmp/over"));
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
