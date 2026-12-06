import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { helperScript } from "../src/main/kwin.ts";

/**
 * The data folder can be one the user also keeps other things in (`ASTRA_NAVI_DATA_DIR`
 * pointed at a shared or project folder). What an older version of hers left there under her
 * old names is cleared at start, before her key is asked for, so it goes on a start that
 * then stays locked too. Only what is recognisably her program's own is removed or moved:
 * its own file names, its own formats, a workspace's working folder as it makes one. The
 * rest stays exactly where it is, and is named once in a note at start.
 */

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface Rig {
  root: string;
  dataDir: string;
  workspace: string;
  exports: string;
  cache: string;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-shared-"));
  tempDirs.push(root);
  const workspace = join(root, "Documents", "Astra-Navi");
  return {
    root,
    dataDir: join(root, "data"),
    workspace,
    exports: join(workspace, "exports"),
    cache: join(root, "cache"),
  };
}

function daemonFor(rig: Rig, passphrase: string): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    cacheDirOverride: rig.cache,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });
  daemons.push(daemon);
  return daemon;
}

async function put(dir: string, rel: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), content, { mode: 0o600 });
}

/**
 * Every entry under `dir` that is not a folder, with its bytes, by its path relative to `dir`
 * written with `/` on every system, as `HERS` and `THEIRS` are: with the system's separator the
 * nested ones never matched on Windows, so a check that one is there failed, and a check that
 * one is gone passed whatever was left.
 */
function contentsUnder(dir: string): Map<string, string> {
  const found = new Map<string, string>();
  const key = (path: string): string => relative(dir, path).split(sep).join("/");
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.set(key(path), readFileSync(path, "utf8"));
      else found.set(key(path), "(not a plain file)");
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}

/** A replay bundle in the format her program writes (`saveReplayBundle`). */
function replayBundle(): Buffer {
  return gzipSync(Buffer.from(JSON.stringify({ version: 1, snapshots: [] }), "utf8"));
}

/** What an older version of hers left under her old names: hers to clear. */
const HERS: Record<string, string | Buffer> = {
  "scratch/ai-chan-watch.js": "(function () {})();",
  "scratch/ai-chan-task-aichan0123456789abcdef.js": "(function () {})();",
  "scratch/screen-0123456789ab.png": "png",
  "scratch/sight/front-abcdef012345.png": "png",
  "kwin-helper.js": helperScript("astra-navi", "Astra Navi", { right: 16, bottom: 16 }),
  "hardware-profile.json": JSON.stringify({
    version: 1,
    profile: { gpuName: "Some GPU", totalVramBytes: 8, systemRamBytes: 16 },
  }),
  "self-check.md": "# Astra Navi's self-check\n\nTaken today.\n",
  "what-she-has-done.md": "# What AI-chan has done\n\nNothing yet.\n",
  "ai-reports/ai-report-2026-11-01T10-00-00-000Z.json": '{"note":"CanaryOldReportEland"}',
  "support-bundles/astra-navi-support-2026-11-02T10-00-00-000Z.json": '{"e":"CanaryOldBundle"}',
  "replays/kept/session.json.gz": replayBundle(),
  // A workspace's working folder as she makes one, nothing written in it: removed.
  "workspaces/ws-0123abcd/config/.keep-dir": "",
  // One that holds work not saved anywhere else: moved out, never deleted.
  "workspaces/ws-89abcdef/work/draft.txt": "CanaryUncommittedWorkTapir",
  "workspaces/ws-89abcdef/frame-0a1b2c3d.png": "png",
};

/** The user's own things in the same folder, under the same names or in the same folders. */
const THEIRS: Record<string, string | Buffer> = {
  "scratch/my-notes.txt": "the user's scratch notes",
  "scratch/sight/holiday.png": "the user's picture",
  "scratch/projects/plan.md": "the user's plan",
  "workspaces/my-project/README.md": "the user's project",
  "workspaces/ws-old/app.conf": "a file at the top of a folder she never put one in",
  "workspaces/notes.txt": "the user's file among the workspaces",
  "ai-reports/my-own-report.json": "the user's report",
  "support-bundles/notes.txt": "the user's notes",
  "replays/game-replay.json.gz": "a game's replay, not one of hers",
};

describe("start-up clean-up in a data folder the user also uses", () => {
  it("on a locked start, clears only what is hers, moves a workspace holding work instead of deleting it, and names the rest once", async () => {
    const rig = await makeRig();
    const first = daemonFor(rig, "zp-shared-folder-passphrase");
    await first.start();
    daemons.splice(daemons.indexOf(first), 1);
    await first.stop();
    // `.keep-dir` stood in for an empty folder: what is left is the folder alone.
    for (const [rel, content] of Object.entries({ ...HERS, ...THEIRS })) {
      await put(rig.dataDir, rel, content);
    }
    await rm(join(rig.dataDir, "workspaces/ws-0123abcd/config/.keep-dir"));
    await mkdir(join(rig.dataDir, "workspaces/ws-0123abcd/work"));
    const outside = join(rig.root, "outside.txt");
    await writeFile(outside, "what the link points at");
    await symlink(outside, join(rig.dataDir, "scratch", "a-link.js"));
    // The same reading finds each of them before the start, so each one's absence after it is
    // shown by that reading, not by a name it never gives.
    const before = contentsUnder(rig.dataDir);
    for (const rel of Object.keys({ ...HERS, ...THEIRS })) {
      if (!rel.endsWith("/.keep-dir")) expect(before.has(rel), rel).toBe(true);
    }

    const locked = daemonFor(rig, "not-the-passphrase-it-was-sealed-with");
    await expect(locked.start()).rejects.toThrow();

    // None of hers is left in the data folder.
    const left = contentsUnder(rig.dataDir);
    for (const rel of Object.keys(HERS)) expect(left.has(rel), rel).toBe(false);
    expect(existsSync(join(rig.dataDir, "workspaces", "ws-0123abcd"))).toBe(false);
    expect(existsSync(join(rig.dataDir, "workspaces", "ws-89abcdef"))).toBe(false);
    expect(existsSync(join(rig.dataDir, "scratch", "sight", "front-abcdef012345.png"))).toBe(false);
    // The work in a workspace is kept, out of the data folder, as it was.
    const kept = join(rig.cache, "legacy-workspaces", "ws-89abcdef");
    expect(readFileSync(join(kept, "work", "draft.txt"), "utf8")).toBe(
      "CanaryUncommittedWorkTapir",
    );
    // Her pages and bundles are in her exports folder.
    expect(readFileSync(join(rig.exports, "self-check.md"), "utf8")).toContain("self-check");
    expect(existsSync(join(rig.exports, "replays", "kept", "session.json.gz"))).toBe(true);

    // Every one of the user's things is exactly where it was, as it was.
    for (const [rel, content] of Object.entries(THEIRS)) {
      expect(left.get(rel), rel).toBe(content.toString());
    }
    expect(readFileSync(outside, "utf8")).toBe("what the link points at");
    expect(left.get("scratch/a-link.js")).toBe("(not a plain file)");

    // And each of them is named, once, with why.
    const named = locked.getLegacyLeftBehind();
    expect([...named].sort((a, b) => a.path.localeCompare(b.path))).toEqual(
      [
        { path: "ai-reports/my-own-report.json", why: "not-recognised" },
        { path: "replays/game-replay.json.gz", why: "not-recognised" },
        { path: "scratch/a-link.js", why: "link" },
        { path: "scratch/my-notes.txt", why: "not-recognised" },
        { path: "scratch/projects", why: "not-recognised" },
        { path: "scratch/sight/holiday.png", why: "not-recognised" },
        { path: "support-bundles/notes.txt", why: "not-recognised" },
        { path: "workspaces/my-project", why: "not-recognised" },
        { path: "workspaces/notes.txt", why: "not-recognised" },
        { path: "workspaces/ws-old", why: "not-recognised" },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    );
  }, 90_000);

  it("leaves a kwin-helper.js and a hardware-profile.json that are not hers, and names them", async () => {
    const rig = await makeRig();
    await put(rig.dataDir, "kwin-helper.js", "console.log('the user's own script');\n");
    await put(rig.dataDir, "hardware-profile.json", '{"camera":"the user\'s own notes"}');
    const daemon = daemonFor(rig, "zp-shared-folder-passphrase");
    await daemon.start();
    expect(readFileSync(join(rig.dataDir, "kwin-helper.js"), "utf8")).toContain("own script");
    expect(readFileSync(join(rig.dataDir, "hardware-profile.json"), "utf8")).toContain("camera");
    expect([...daemon.getLegacyLeftBehind()].map((entry) => entry.path).sort()).toEqual([
      "hardware-profile.json",
      "kwin-helper.js",
    ]);
  }, 90_000);

  it("keeps a workspace that cannot be moved out where it is, named, rather than deleting it", async () => {
    const rig = await makeRig();
    await put(rig.dataDir, "workspaces/ws-89abcdef/work/draft.txt", "CanaryUncommittedWorkTapir");
    // The place it would go is taken by a file: no folder can be made there.
    await put(rig.cache, "legacy-workspaces", "not a folder");
    const daemon = daemonFor(rig, "zp-shared-folder-passphrase");
    await daemon.start();
    expect(readFileSync(join(rig.dataDir, "workspaces/ws-89abcdef/work/draft.txt"), "utf8")).toBe(
      "CanaryUncommittedWorkTapir",
    );
    expect(daemon.getLegacyLeftBehind()).toEqual([
      { path: "workspaces/ws-89abcdef", why: "move-failed" },
    ]);
  }, 90_000);
});
