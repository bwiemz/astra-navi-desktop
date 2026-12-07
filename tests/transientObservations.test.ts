import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import { FastOcr } from "../src/core/ocr.ts";
import { ramBackedDir } from "../src/core/ramDir.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const realRuntimeDir = process.env["XDG_RUNTIME_DIR"];

afterEach(async () => {
  vi.restoreAllMocks();
  if (realRuntimeDir === undefined) delete process.env["XDG_RUNTIME_DIR"];
  else process.env["XDG_RUNTIME_DIR"] = realRuntimeDir;
  while (daemons.length > 0) await daemons.pop()?.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(parent: string, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(parent, prefix));
  tempDirs.push(dir);
  return dir;
}

/** As an instance's folder is once it is gone: a live one touches it each minute. */
async function untouchedForAnHour(dir: string): Promise<void> {
  const anHourAgo = new Date(Date.now() - 60 * 60_000);
  await utimes(dir, anHourAgo, anHourAgo);
}

async function boot(dataDir: string): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "screen-watch-no-disk",
    transientHeartbeatMs: 25,
  });
  daemons.push(daemon);
  await daemon.start();
  return daemon;
}

async function shutDown(daemon: AstraDaemon): Promise<void> {
  daemons.splice(daemons.indexOf(daemon), 1);
  await daemon.stop();
}

/** Every file under `dir`, as paths relative to it. */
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
  return found;
}

// A small dialog: the kind of window the watch reads by itself.
const FRONT: WindowDetail = {
  id: "win-1",
  title: "Save changes? - Writer",
  app: "libreoffice-writer",
  active: true,
  minimized: false,
  pid: 4242,
  fullScreen: false,
  dialog: true,
  x: 700,
  y: 400,
  width: 420,
  height: 160,
};

interface Glance {
  /** Where the picture of the window was put. */
  file: string;
  /** Whether it was still there while the text in it was read. */
  presentWhileRead: boolean;
}

/**
 * Starts the daemon's own screen watch (Reach's ScreenWatch, which reads the front window
 * through the daemon's Sight) on a stand-in window, and waits for its first look. The
 * window list and the picture come from the daemon's platform adapter, replaced here so
 * nothing on the real screen is captured; reading the text is replaced too.
 */
async function watchOnce(daemon: AstraDaemon): Promise<Glance> {
  const adapter = daemon.getPlatformAdapter();
  const reach = daemon.getReach();
  if (!adapter || !reach) throw new Error("Expected the daemon's platform adapter and Reach");
  const layout: DesktopLayout = { windows: [FRONT], width: 1920, height: 1080 };
  vi.spyOn(adapter.windowManager, "layout").mockResolvedValue(layout);
  const captured: string[] = [];
  vi.spyOn(adapter.screenCapture, "captureWindow").mockImplementation(async (_window, file) => {
    captured.push(file);
    await sharp({
      create: { width: 420, height: 160, channels: 3, background: { r: 250, g: 250, b: 250 } },
    })
      .png()
      .toFile(file);
  });
  const read: Glance[] = [];
  vi.spyOn(FastOcr.prototype, "recognize").mockImplementation(async (input) => {
    const file = String(input);
    read.push({ file, presentWhileRead: existsSync(file) });
    return { text: "Save changes before closing?", boxes: [], engine: "tesseract", ms: 1 };
  });

  await reach.setWatching(true);
  await vi.waitFor(() => expect(read).toHaveLength(1), { timeout: 20_000, interval: 100 });
  await reach.setWatching(false);
  expect(captured).toEqual([read[0]?.file]);
  const glance = read[0];
  if (!glance) throw new Error("Expected one look");
  // Deleted as soon as it was read.
  await vi.waitFor(() => expect(existsSync(glance.file)).toBe(false), { timeout: 5_000 });
  return glance;
}

describe("the transient observers on a default boot", () => {
  it("start none of ScreenWatch, PC audio, NoticeWatch, Screen Timeline or webcam presence on default boot", async () => {
    const daemon = await boot(await tempDir(tmpdir(), "astra-observers-data-"));
    const config = daemon.getConfigStore().value;
    expect(config.sight.watch).toBe(false);
    expect(config.hearing.pcAudio).toBe(false);
    expect(config.notices.read).toBe(false);
    expect(config.connectors.screenTimeline.enabled).toBe(false);
    expect(config.webcamPresence).toBe(false);
    expect(config.hologramMode).toBe(false);
    expect(config.windowPerching).toBe(false);
    expect(config.liveSubtitles.enabled).toBe(false);
    expect(config.liveSubtitles.includeMicInCalls).toBe(false);

    const reach = daemon.getReach();
    if (!reach) throw new Error("Expected the daemon's Reach");
    const { watch, ears } = reach.desktopExtras;
    if (!watch || !ears) throw new Error("Expected Reach to report its watch and its ears");
    expect(watch()).toBe(null);
    expect(ears()).toBe(null);
    expect(daemon.getNoticeWatch()?.running ?? false).toBe(false);
    expect(daemon.getScreenTimeline()?.isObserving ?? false).toBe(false);

    // Electron camera permissions fail closed while webcamPresence is off on default boot.
    const { evaluateMediaPermissionCheck, evaluateMediaPermissionRequest } = await import(
      "../src/main/windowSecurity.ts"
    );
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: "astranavi://app",
        permission: "media",
        requestingUrl: "astranavi://app/index.html",
        mediaTypes: ["video"],
        webcamPresenceAllowed: config.webcamPresence || config.hologramMode,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionCheck({
        isTrustedWindow: true,
        appOrigin: "astranavi://app",
        permission: "media",
        requestingOrigin: "astranavi://app/",
        mediaType: "video",
        webcamPresenceAllowed: config.webcamPresence || config.hologramMode,
      }),
    ).toBe(false);
  }, 60_000);
});

describe("ScreenWatch's pictures of the screen", () => {
  it("are held in the RAM-backed runtime folder while read, never under the data folder, and deleted at once", async (ctx) => {
    // Only Linux has a RAM-backed folder of the user's (`ramBackedDir`, src/core/ramDir.ts): on
    // Windows and macOS the pictures go to the cache folder, as the next test shows.
    if (process.platform !== "linux") ctx.skip("no RAM-backed runtime folder off Linux");
    // A per-user tmpfs folder, as systemd sets XDG_RUNTIME_DIR up (0700, owned by the user).
    const runtimeDir = await tempDir("/dev/shm", "astra-runtime-");
    process.env["XDG_RUNTIME_DIR"] = runtimeDir;
    // The tests' own runtime folder (tests/setup.ts, put back before the next test) would
    // be used first.
    delete process.env["ASTRA_NAVI_RUNTIME_DIR"];
    const dataDir = await tempDir(tmpdir(), "astra-watch-data-");

    const daemon = await boot(dataDir);
    const glance = await watchOnce(daemon);

    expect(glance.presentWhileRead).toBe(true);
    expect(glance.file.startsWith(`${runtimeDir}${sep}`)).toBe(true);
    expect(glance.file.startsWith(dataDir)).toBe(false);
    expect((await filesUnder(dataDir)).filter((name) => /\.(png|jpe?g)$/i.test(name))).toEqual([]);
    expect(await filesUnder(runtimeDir)).toEqual([]);

    // Left behind by a crash, its instance's folder untouched since: cleared once the next
    // instance has run a little (it beats each 25 ms here).
    await shutDown(daemon);
    const stale = join(glance.file, "..", "front-0123456789ab.png");
    await mkdir(join(stale, ".."), { recursive: true });
    await writeFile(stale, "left by a crash", "utf8");
    await untouchedForAnHour(join(stale, "..", "..", ".."));
    await boot(dataDir);
    await vi.waitFor(() => expect(existsSync(stale)).toBe(false), {
      timeout: 10_000,
      interval: 25,
    });
  }, 60_000);

  it("go to the user's cache folder, never the data folder, where there is no RAM-backed runtime folder, are deleted at once, and a crash's leftovers soon after the next start", async () => {
    delete process.env["XDG_RUNTIME_DIR"];
    delete process.env["ASTRA_NAVI_RUNTIME_DIR"];
    const dataDir = await tempDir(tmpdir(), "astra-watch-data-");
    const cacheDir = await tempDir(tmpdir(), "astra-watch-cache-");
    process.env["ASTRA_NAVI_CACHE_DIR"] = cacheDir;

    const daemon = await boot(dataDir);
    const glance = await watchOnce(daemon);

    expect(glance.presentWhileRead).toBe(true);
    expect(glance.file.startsWith(`${cacheDir}${sep}`)).toBe(true);
    expect(glance.file.startsWith(`${dataDir}${sep}`)).toBe(false);
    expect(existsSync(join(dataDir, "scratch"))).toBe(false);
    expect((await filesUnder(dataDir)).filter((name) => /\.(png|jpe?g)$/i.test(name))).toEqual([]);
    expect(await filesUnder(cacheDir)).toEqual([]);

    // Left behind by a crash, there (its instance's folder untouched since: cleared once the
    // next instance has run a little, beating each 25 ms here) or (by an older version) in the
    // data folder's scratch/ (cleared at the next start).
    await shutDown(daemon);
    const stale = join(glance.file, "..", "front-0123456789ab.png");
    const staleOld = join(dataDir, "scratch", "front-0123456789ab.png");
    for (const file of [stale, staleOld]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "left by a crash", "utf8");
    }
    await untouchedForAnHour(join(stale, "..", "..", ".."));
    await boot(dataDir);
    expect(existsSync(join(dataDir, "scratch"))).toBe(false);
    await vi.waitFor(() => expect(existsSync(stale)).toBe(false), {
      timeout: 10_000,
      interval: 25,
    });
  }, 60_000);
});

describe("ramBackedDir", () => {
  it("takes the runtime folder only on Linux, when it is in memory, owned by this user and closed to others", async (ctx) => {
    ctx.skip(process.platform !== "linux", "needs Linux's /dev/shm, a folder in memory");
    const shm = await tempDir("/dev/shm", "astra-ramdir-");
    const tmpfs = async (): Promise<{ type: number }> => ({ type: 0x01021994 });
    const ext4 = async (): Promise<{ type: number }> => ({ type: 0xef53 });

    const inRam = await ramBackedDir("/data/a", "sight", { runtimeDir: shm });
    expect(inRam?.startsWith(join(shm, "astra-navi"))).toBe(true);
    expect(inRam?.endsWith("/sight")).toBe(true);
    // Each data folder has its own.
    expect(await ramBackedDir("/data/b", "sight", { runtimeDir: shm })).not.toBe(inRam);

    expect(await ramBackedDir("/data/a", "sight", { runtimeDir: shm, statfsImpl: ext4 })).toBe(
      null,
    );
    expect(await ramBackedDir("/data/a", "sight", { runtimeDir: shm, platform: "darwin" })).toBe(
      null,
    );
    expect(await ramBackedDir("/data/a", "sight", { runtimeDir: undefined })).toBe(null);
    expect(await ramBackedDir("/data/a", "sight", { runtimeDir: "run/user/1000" })).toBe(null);
    expect(await ramBackedDir("/data/a", "sight", { runtimeDir: join(shm, "missing") })).toBe(null);

    const open = await tempDir("/dev/shm", "astra-ramdir-open-");
    await chmod(open, 0o755);
    expect(await ramBackedDir("/data/a", "sight", { runtimeDir: open, statfsImpl: tmpfs })).toBe(
      null,
    );
  });

  it("takes none on Windows or macOS, whatever folder it is given", async () => {
    const tmpfs = async (): Promise<{ type: number }> => ({ type: 0x01021994 });
    const folder = await tempDir(tmpdir(), "astra-ramdir-elsewhere-");
    for (const platform of ["win32", "darwin"] as const) {
      expect(
        await ramBackedDir("/data/a", "sight", { runtimeDir: folder, statfsImpl: tmpfs, platform }),
        platform,
      ).toBe(null);
    }
  });
});
