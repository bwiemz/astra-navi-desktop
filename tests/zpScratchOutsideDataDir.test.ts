import { existsSync, readdirSync, type Dirent } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listWindows, type DesktopLayout, type WindowDetail } from "../src/core/desktop.ts";
import { FastOcr } from "../src/core/ocr.ts";
import { defaultDomBridgeSocketPath } from "../src/core/semanticBridge.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { helperScript } from "../src/main/kwin.ts";
import { startKwinStandIn } from "./helpers/kwinStandIn.ts";
import { shouldRunPrivateBus, startPrivateBus } from "./helpers/privateBus.ts";

/**
 * "Zero plaintext under the data folder", the part about files of the moment: a picture of
 * the screen while it is read, a script handed to the window manager, the socket the browser
 * bridge listens on. None may sit under the data folder on any platform. They go to the RAM-
 * backed runtime folder where the session has one, and otherwise to the user's cache folder,
 * and are deleted as soon as they are used; what a crash left is cleared at the next start.
 */

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const savedEnv = new Map<string, string | undefined>();

/** Sets or unsets an environment variable for one test; `afterEach` puts it back. */
function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (daemons.length > 0) await daemons.pop()?.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

async function tempDir(prefix: string, parent = tmpdir()): Promise<string> {
  const dir = await mkdtemp(join(parent, prefix));
  tempDirs.push(dir);
  return dir;
}

async function boot(dataDir: string): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(dataDir, "..", "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "zp-scratch-outside-data-dir",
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

/** The `.js` files under `dir`, found without waiting (for a check made while KWin is called). */
function jsFilesUnderSync(dir: string): string[] {
  const found: string[] = [];
  const walk = (at: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".js")) found.push(relative(dir, path));
    }
  };
  walk(dir);
  return found;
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

/**
 * Has the daemon's own screen watch look once at a stand-in window (nothing on the real
 * screen is captured) and reports where the picture was put and what was under the data
 * folder at the moment its text was read.
 */
async function watchOnce(
  daemon: AstraDaemon,
  dataDir: string,
): Promise<{ file: string; presentWhileRead: boolean; underDataDirWhileRead: string[] }> {
  const adapter = daemon.getPlatformAdapter();
  const reach = daemon.getReach();
  if (!adapter || !reach) throw new Error("Expected the daemon's platform adapter and Reach");
  const layout: DesktopLayout = { windows: [FRONT], width: 1920, height: 1080 };
  vi.spyOn(adapter.windowManager, "layout").mockResolvedValue(layout);
  vi.spyOn(adapter.screenCapture, "captureWindow").mockImplementation(async (_window, file) => {
    await sharp({
      create: { width: 420, height: 160, channels: 3, background: { r: 250, g: 250, b: 250 } },
    })
      .png()
      .toFile(file);
  });
  const read: { file: string; presentWhileRead: boolean; underDataDirWhileRead: string[] }[] = [];
  vi.spyOn(FastOcr.prototype, "recognize").mockImplementation(async (input) => {
    const file = String(input);
    read.push({
      file,
      presentWhileRead: existsSync(file),
      underDataDirWhileRead: (await filesUnder(dataDir)).filter((name) =>
        /\.(png|jpe?g|webp|bmp)$/i.test(name),
      ),
    });
    return { text: "Save changes before closing?", boxes: [], engine: "tesseract", ms: 1 };
  });
  await reach.setWatching(true);
  await vi.waitFor(() => expect(read).toHaveLength(1), { timeout: 20_000, interval: 100 });
  await reach.setWatching(false);
  const glance = read[0];
  if (!glance) throw new Error("Expected one look");
  await vi.waitFor(() => expect(existsSync(glance.file)).toBe(false), { timeout: 5_000 });
  return glance;
}

describe("files of the moment, through a running AstraDaemon", () => {
  it("puts a screen picture in the user's cache folder, never under the data folder, where the session has no RAM-backed runtime folder; deletes it once read; clears a crash's leftovers at the next start", async () => {
    const root = await tempDir("astra-zp-scratch-");
    const dataDir = join(root, "data");
    const cacheDir = join(root, "cache");
    // As on Windows, macOS, or a Linux session without a runtime folder.
    setEnv("XDG_RUNTIME_DIR", undefined);
    setEnv("ASTRA_NAVI_RUNTIME_DIR", undefined);
    setEnv("ASTRA_NAVI_CACHE_DIR", cacheDir);

    const daemon = await boot(dataDir);
    const glance = await watchOnce(daemon, dataDir);

    expect(glance.presentWhileRead).toBe(true);
    expect(glance.underDataDirWhileRead).toEqual([]);
    expect(glance.file.startsWith(`${dataDir}${sep}`)).toBe(false);
    expect(glance.file.startsWith(`${cacheDir}${sep}`)).toBe(true);
    expect(existsSync(join(dataDir, "scratch"))).toBe(false);
    expect(daemon.isScratchInMemory()).toBe(false);
    // Closed to every other account while it holds a picture.
    if (process.platform !== "win32") {
      expect((await stat(join(glance.file, ".."))).mode & 0o077).toBe(0);
    }
    // Deleted once read: nothing is left in the cache folder either.
    expect(await filesUnder(cacheDir)).toEqual([]);

    // A crash: this process's folder is still there with a picture in it, as is one from a
    // process that is gone. One that belongs to another process still running is not touched.
    const instanceRoot = join(glance.file, "..", "..", "..", "..");
    const crashed = join(glance.file, "..", "front-0123456789ab.png");
    const dead = join(instanceRoot, "i-2147483646-0badc0de", "scratch", "sight", "screen.png");
    const alive = join(
      instanceRoot,
      `i-${process.ppid}-0badc0de`,
      "scratch",
      "sight",
      "screen.png",
    );
    await shutDown(daemon);
    for (const file of [crashed, dead, alive]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "left by a crash", "utf8");
      // An instance that is gone has not touched its folder since (a live one does, each
      // minute): an hour ago, here.
      const anHourAgo = new Date(Date.now() - 60 * 60_000);
      await utimes(join(file, "..", "..", ".."), anHourAgo, anHourAgo);
    }
    // Cleared once the next instance has run a little (it beats each 25 ms here).
    const next = await boot(dataDir);
    await vi.waitFor(
      () => {
        expect(existsSync(crashed)).toBe(false);
        expect(existsSync(dead)).toBe(false);
      },
      { timeout: 10_000, interval: 25 },
    );
    expect(existsSync(alive)).toBe(true);
    await shutDown(next);
  }, 150_000);

  it("holds a screen picture in the RAM-backed runtime folder where there is one, and removes its folders there when it stops", async () => {
    if (process.platform !== "linux" || !existsSync("/dev/shm")) return;
    const root = await tempDir("astra-zp-scratch-");
    const dataDir = join(root, "data");
    // A per-user tmpfs folder, as systemd sets XDG_RUNTIME_DIR up (0700, owned by the user).
    const runtimeDir = await tempDir("astra-zp-runtime-", "/dev/shm");
    setEnv("XDG_RUNTIME_DIR", runtimeDir);
    setEnv("ASTRA_NAVI_RUNTIME_DIR", undefined);
    setEnv("ASTRA_NAVI_CACHE_DIR", join(root, "cache"));

    const daemon = await boot(dataDir);
    const glance = await watchOnce(daemon, dataDir);
    expect(glance.underDataDirWhileRead).toEqual([]);
    expect(glance.file.startsWith(`${runtimeDir}${sep}`)).toBe(true);

    await shutDown(daemon);
    // Nothing of hers is left in the runtime folder: not the picture, not her folders.
    expect(await readdir(join(runtimeDir, "astra-navi")).catch(() => [])).toEqual([]);
    expect(await filesUnder(join(root, "cache"))).toEqual([]);

    // And she says herself that the folder is in memory.
    const again = await boot(dataDir);
    expect(again.isScratchInMemory()).toBe(true);
    expect(again.getScratchDir().startsWith(`${runtimeDir}/astra-navi/`)).toBe(true);
  }, 150_000);

  it.runIf(shouldRunPrivateBus())(
    "hands window-manager scripts to KWin from outside the data folder and deletes each once it ran",
    async () => {
      const root = await tempDir("astra-zp-scratch-");
      const dataDir = join(root, "data");
      setEnv("XDG_RUNTIME_DIR", undefined);
      setEnv("ASTRA_NAVI_RUNTIME_DIR", undefined);
      setEnv("ASTRA_NAVI_CACHE_DIR", join(root, "cache"));
      const daemon = await boot(dataDir);

      // The folder the daemon gave her hands for those scripts.
      const scriptDir = daemon.getReach()?.handsServices.scriptDir;
      if (!scriptDir) throw new Error("Expected the daemon's Reach to carry a script folder");
      expect(scriptDir.startsWith(`${dataDir}${sep}`)).toBe(false);
      expect(scriptDir.startsWith(`${join(root, "cache")}${sep}`)).toBe(true);

      // The real code that writes a script and hands it to KWin, with KWin stood in for on a
      // session bus of the test's own.
      const bus = await startPrivateBus();
      const loaded: { file: string; existed: boolean; underDataDir: string[] }[] = [];
      const kwin = await startKwinStandIn(
        bus.address,
        [{ internalId: "1", caption: "T", resourceClass: "a" }],
        {
          onLoad: (file) => {
            loaded.push({
              file,
              existed: existsSync(file),
              underDataDir: jsFilesUnderSync(dataDir),
            });
          },
        },
      );
      try {
        const windows = await listWindows(scriptDir, {
          env: {
            XDG_CURRENT_DESKTOP: "KDE",
            XDG_SESSION_TYPE: "wayland",
            DBUS_SESSION_BUS_ADDRESS: bus.address,
          },
        });
        expect(windows).toHaveLength(1);
      } finally {
        kwin.stop();
        await bus.stop();
      }
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.existed).toBe(true);
      expect(loaded[0]?.underDataDir).toEqual([]);
      expect(loaded[0]?.file.startsWith(`${scriptDir}${sep}`)).toBe(true);
      expect(existsSync(loaded[0]?.file ?? "")).toBe(false);
      expect(await filesUnder(join(root, "cache"))).toEqual([]);
      expect(existsSync(join(dataDir, "scratch"))).toBe(false);
    },
    150_000,
  );

  it("removes what an older version left under the data folder: scratch/ with a picture, workspaces/, and the window-manager helper script", async () => {
    const root = await tempDir("astra-zp-scratch-");
    const dataDir = join(root, "data");
    setEnv("ASTRA_NAVI_CACHE_DIR", join(root, "cache"));
    await mkdir(join(dataDir, "scratch", "sight"), { recursive: true });
    await writeFile(join(dataDir, "scratch", "sight", "screen-0123456789ab.png"), "a picture");
    // Each under the name, and with the content, her program gave it.
    await writeFile(
      join(dataDir, "scratch", "ai-chan-task-aichan0123456789abcdef.js"),
      "workspace.windowList();",
    );
    await mkdir(join(dataDir, "workspaces", "ws-old", "config"), { recursive: true });
    await writeFile(join(dataDir, "workspaces", "ws-old", "config", "app.conf"), "name=CanaryLeft");
    await writeFile(
      join(dataDir, "kwin-helper.js"),
      helperScript("astra-navi", "Astra Navi", { right: 16, bottom: 16 }),
    );

    const daemon = await boot(dataDir);
    for (const name of ["scratch", "workspaces", "kwin-helper.js"]) {
      expect(existsSync(join(dataDir, name)), name).toBe(false);
    }
    expect((await filesUnder(dataDir)).filter((name) => /\.(png|js|conf)$/.test(name))).toEqual([]);
    // The workspace held something written in it: moved out whole, not deleted.
    expect(
      await readFile(
        join(root, "cache", "legacy-workspaces", "ws-old", "config", "app.conf"),
        "utf8",
      ),
    ).toBe("name=CanaryLeft");
    await shutDown(daemon);
  }, 150_000);
});

describe("the browser bridge's socket", () => {
  it("is in the runtime folder or the user's cache folder, never under the data folder, and the native host agrees", async () => {
    const host = (await import(
      pathToFileURL(join(import.meta.dirname, "..", "browser-bridge", "native-host.mjs")).href
    )) as { defaultDomSocketPath(platform?: NodeJS.Platform): string };
    const root = await tempDir("astra-zp-socket-");
    setEnv("ASTRA_NAVI_DOM_SOCKET", undefined);
    setEnv("XDG_DATA_HOME", join(root, "share"));
    setEnv("XDG_CACHE_HOME", join(root, "cache"));

    setEnv("XDG_RUNTIME_DIR", join(root, "run"));
    expect(defaultDomBridgeSocketPath("linux")).toBe(
      join(root, "run", "astra-navi", "dom-bridge.sock"),
    );
    expect(host.defaultDomSocketPath("linux")).toBe(defaultDomBridgeSocketPath("linux"));

    setEnv("XDG_RUNTIME_DIR", undefined);
    expect(defaultDomBridgeSocketPath("linux")).toBe(
      join(root, "cache", "astra-navi", "dom-bridge.sock"),
    );
    expect(host.defaultDomSocketPath("linux")).toBe(defaultDomBridgeSocketPath("linux"));
    expect(defaultDomBridgeSocketPath("darwin")).toBe(
      join(homedir(), "Library", "Caches", "astra-navi", "dom-bridge.sock"),
    );
    expect(host.defaultDomSocketPath("darwin")).toBe(defaultDomBridgeSocketPath("darwin"));
    for (const platform of ["linux", "darwin"] as const) {
      expect(defaultDomBridgeSocketPath(platform).startsWith(join(root, "share"))).toBe(false);
    }
    expect(host.defaultDomSocketPath("win32")).toBe(defaultDomBridgeSocketPath("win32"));
    expect(defaultDomBridgeSocketPath("win32")).toMatch(/^\\\\\.\\pipe\\/);
  });
});
