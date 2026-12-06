import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKSPACE_BACKENDS } from "../src/core/workspaceBackendSelect.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * "Zero plaintext under the data folder", the part about isolated workspaces: their working
 * folders are ordinary files other programs open, so they cannot be sealed while in use.
 * They are kept in the user's cache folder, outside the data folder, each closed to other
 * accounts; a workspace's folder goes when it stops, all of them when the daemon stops, and
 * what a crash left at the next start.
 */

/**
 * Whether she starts a workspace here without being told which backend: only on Linux, where
 * she has backends with a real display (`DEFAULT_WORKSPACE_BACKENDS`). On Windows and macOS a
 * workspace is refused with the reason, and nothing is made for it (the last test).
 */
const WORKSPACES_HERE = DEFAULT_WORKSPACE_BACKENDS[process.platform] !== undefined;
const NO_WORKSPACES_HERE = "no workspace backend is started unasked off Linux";

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const savedCacheDir = process.env["ASTRA_NAVI_CACHE_DIR"];

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.stop();
  if (savedCacheDir === undefined) delete process.env["ASTRA_NAVI_CACHE_DIR"];
  else process.env["ASTRA_NAVI_CACHE_DIR"] = savedCacheDir;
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

async function boot(root: string): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "zp-workspaces-outside-data-dir",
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

function rpc(daemon: AstraDaemon, name: string, params: Record<string, unknown>): Promise<unknown> {
  const handler = daemon.getRegisteredRpcHandler(name);
  if (!handler) throw new Error(`${name} is not registered`);
  return Promise.resolve(handler(params, { emitEvent: () => undefined }));
}

/** Every entry under `dir`, folders included, as paths relative to it. */
async function entriesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const path = join(at, entry.name);
      found.push(relative(dir, path));
      if (entry.isDirectory()) await walk(path);
    }
  };
  await walk(dir);
  return found.sort();
}

describe("isolated workspaces, through a running AstraDaemon", () => {
  it("keeps a workspace's working folder in the user's cache folder, never under the data folder, and deletes it when the workspace stops", async (ctx) => {
    if (!WORKSPACES_HERE) ctx.skip(NO_WORKSPACES_HERE);
    const root = await tempDir("astra-zp-workspaces-");
    const dataDir = join(root, "data");
    const cacheDir = join(root, "cache");
    process.env["ASTRA_NAVI_CACHE_DIR"] = cacheDir;
    const daemon = await boot(root);

    const created = (await rpc(daemon, "workspace.create", { id: "zp-ws-one" })) as {
      profileDir?: string;
    };
    const profileDir = created.profileDir;
    if (!profileDir) throw new Error("Expected the workspace to report its working folder");
    expect(existsSync(profileDir)).toBe(true);
    expect(profileDir.startsWith(`${dataDir}/`)).toBe(false);
    expect(existsSync(join(dataDir, "workspaces"))).toBe(false);
    expect(profileDir.startsWith(`${cacheDir}/`)).toBe(true);
    expect(profileDir.startsWith(`${daemon.getWorkspacesRuntimeDir()}/`)).toBe(true);
    if (process.platform !== "win32") {
      // The folder, and the folders above it made for it, are closed to every other account.
      expect((await stat(profileDir)).mode & 0o077).toBe(0);
      expect((await stat(daemon.getWorkspacesRuntimeDir())).mode & 0o077).toBe(0);
    }
    // A program working in the workspace writes ordinary files there.
    await mkdir(join(profileDir, "config"), { recursive: true });
    await writeFile(join(profileDir, "config", "app.conf"), "name=CanaryWorkspaceProfile");

    await rpc(daemon, "workspace.stop", { id: "zp-ws-one" });
    expect(existsSync(profileDir)).toBe(false);
    expect((await entriesUnder(dataDir)).filter((name) => name.includes("zp-ws-one"))).toEqual([]);

    // One still running when the daemon stops goes with it, and so do her folders there.
    const second = (await rpc(daemon, "workspace.create", { id: "zp-ws-two" })) as {
      profileDir?: string;
    };
    await writeFile(join(second.profileDir ?? "", "left.conf"), "name=CanaryWorkspaceProfile");
    await shutDown(daemon);
    expect(existsSync(second.profileDir ?? "")).toBe(false);
    expect(await entriesUnder(cacheDir)).toEqual(["run"]);
    expect(existsSync(join(dataDir, "workspaces"))).toBe(false);
  }, 90_000);

  it("clears at the next start what a crash left: in the cache folder, and an older version's workspaces/ under the data folder", async (ctx) => {
    if (!WORKSPACES_HERE) ctx.skip(NO_WORKSPACES_HERE);
    const root = await tempDir("astra-zp-workspaces-");
    const dataDir = join(root, "data");
    const cacheDir = join(root, "cache");
    process.env["ASTRA_NAVI_CACHE_DIR"] = cacheDir;

    const first = await boot(root);
    const created = (await rpc(first, "workspace.create", { id: "zp-ws-crash" })) as {
      profileDir?: string;
    };
    const profileDir = created.profileDir ?? "";
    expect(profileDir.startsWith(`${cacheDir}/`)).toBe(true);
    await shutDown(first);

    // As a crash leaves things: the working folder still there with a file in it, one from
    // a process that is gone, and (from an older version) one under the data folder.
    const tagRoot = join(profileDir, "..", "..", "..");
    const dead = join(tagRoot, "i-2147483646-0badc0de", "workspaces", "ws-dead");
    const old = join(dataDir, "workspaces", "ws-old", "config");
    for (const dir of [profileDir, dead, old]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "app.conf"), "name=CanaryWorkspaceProfile");
    }
    // An instance that is gone has not touched its folder since (a live one does, each
    // minute): an hour ago, here.
    const anHourAgo = new Date(Date.now() - 60 * 60_000);
    for (const dir of [profileDir, dead]) await utimes(join(dir, "..", ".."), anHourAgo, anHourAgo);

    // Cleared once the next instance has run a little (it beats each 25 ms here).
    const next = await boot(root);
    await vi.waitFor(
      () => {
        expect(existsSync(profileDir)).toBe(false);
        expect(existsSync(dead)).toBe(false);
      },
      { timeout: 10_000, interval: 25 },
    );
    expect(existsSync(join(dataDir, "workspaces"))).toBe(false);
    // The older version's one held something written in it: moved out whole, not deleted.
    expect((await entriesUnder(cacheDir)).filter((name) => name.endsWith("app.conf"))).toEqual([
      join("legacy-workspaces", "ws-old", "config", "app.conf"),
    ]);
    await shutDown(next);
  }, 90_000);

  it("where no workspace backend can run, refuses one and makes nothing for it in the data folder or the cache folder", async () => {
    const root = await tempDir("astra-zp-workspaces-");
    const dataDir = join(root, "data");
    const cacheDir = join(root, "cache");
    process.env["ASTRA_NAVI_CACHE_DIR"] = cacheDir;
    const daemon = await boot(root);

    // Windows and macOS have no backend she starts unasked. On Linux a PATH with none of the
    // backends' programs on it stands in for a system without one.
    const realPath = process.env["PATH"];
    if (WORKSPACES_HERE) process.env["PATH"] = await tempDir("astra-zp-no-programs-");
    try {
      await expect(rpc(daemon, "workspace.create", { id: "zp-ws-none" })).rejects.toMatchObject({
        code: "WORKSPACE_UNAVAILABLE",
      });
    } finally {
      if (realPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = realPath;
    }
    expect(existsSync(join(dataDir, "workspaces"))).toBe(false);
    expect((await entriesUnder(dataDir)).filter((name) => name.includes("zp-ws-none"))).toEqual([]);
    expect((await entriesUnder(cacheDir)).filter((name) => name.includes("zp-ws-none"))).toEqual(
      [],
    );
  }, 90_000);
});
