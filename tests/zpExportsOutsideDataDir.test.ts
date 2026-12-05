import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * "Zero plaintext under the data folder", the part about what the user asks her to write
 * out: her self-check, the record of what she did, what she has learned, reports on her
 * replies, support bundles, exported notes and workflows. They are readable on purpose, so
 * none is written under the data folder: they go to `exports/` in her own folder in the
 * user's Documents (or wherever the user said), a target inside the data folder is refused,
 * and what an older version left in the data folder is moved out at the next start.
 */

const { opened } = vi.hoisted(() => ({ opened: [] as string[] }));

vi.mock("electron", () => ({
  app: { getAppMetrics: () => [] },
  shell: {
    openPath: (file: string) => {
      opened.push(file);
      return Promise.resolve("");
    },
  },
}));

// Her self-check asks whether the web can be reached: never from a test.
vi.mock("../src/core/web.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchJson: () => Promise.reject(new Error("no network in tests")),
}));

import { runCli } from "../src/cli/index.ts";
import { validateLocalSourcePath } from "../src/core/memoryConnectors/types.ts";
import { toolVerdict } from "../src/core/permissions.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createReports, type ReportsDeps } from "../src/main/reports.ts";

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const savedEnv = new Map<string, string | undefined>();

/** Sets an environment variable for one test; `afterEach` puts it back. */
function setEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

afterEach(async () => {
  opened.length = 0;
  while (daemons.length > 0) await daemons.pop()?.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  savedEnv.clear();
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
}

/** A data folder and her own folder, side by side in a temporary place, as the app sees them. */
async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-exports-"));
  tempDirs.push(root);
  const rig = {
    root,
    dataDir: join(root, "data"),
    workspace: join(root, "Documents", "Astra-Navi"),
    exports: join(root, "Documents", "Astra-Navi", "exports"),
  };
  // The Electron side reads both from the environment (`paths.ts`), as the app does.
  setEnv("ASTRA_NAVI_DATA_DIR", rig.dataDir);
  setEnv("ASTRA_NAVI_WORKSPACE", rig.workspace);
  setEnv("ASTRA_NAVI_CACHE_DIR", join(root, "cache"));
  return rig;
}

async function boot(rig: Rig, extra: { socket?: boolean } = {}): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    skipBackgroundTimers: true,
    encryptionPassphrase: "zp-exports-outside-data-dir",
    ...(extra.socket
      ? { socketPath: join(rig.root, "astra.sock"), tokenFile: join(rig.root, "astra.token") }
      : { startIpcServer: false }),
  });
  daemons.push(daemon);
  await daemon.start();
  return daemon;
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

/** The files under `dir` whose bytes hold `needle`. */
async function filesHolding(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await filesUnder(dir)) {
    const bytes = await readFile(join(dir, name)).catch(() => Buffer.alloc(0));
    if (bytes.includes(Buffer.from(needle, "utf8"))) hits.push(name);
  }
  return hits;
}

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

describe("readable exports, with a running AstraDaemon", () => {
  it("writes her self-check, what she has done and what she has learned to exports/ in her own folder, never under the data folder", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const memory = daemon.getMemoryStore();
    const actions = daemon.getActionLog();
    if (!memory || !actions) throw new Error("Expected the daemon's memory and action log");
    await memory.save({ kind: "fact", text: "CanaryLearnedPangolin lives in the attic" });
    actions.add({
      at: new Date().toISOString(),
      tool: "read_file",
      detail: "CanaryDoneAxolotl.txt",
      outcome: "done",
      asked: false,
      by: "her",
    });

    // The pages as the app's main process writes them, over the daemon's own stores.
    const reports = createReports({
      config: daemon.getConfigStore(),
      engine: () => null,
      memoryStore: () => memory,
      archive: () => daemon.getArchive(),
      actions: () => actions,
      learner: () => null,
      noticeWatch: () => null,
      agenda: () => null,
      gameWatch: () => null,
      initiative: () => null,
      reach: () => null,
      voiceBackend: () => null,
      speaker: () => null,
      listening: () => false,
      brainAsleepFor: () => null,
      describeBraveUse: () => "",
    } satisfies ReportsDeps);
    await reports.showLearned();
    await reports.showActions();
    await reports.showSelfCheck();

    expect(opened).toHaveLength(3);
    for (const file of opened) expect(file.startsWith(`${rig.dataDir}/`), file).toBe(false);
    expect((await filesUnder(rig.dataDir)).filter((name) => name.endsWith(".md"))).toEqual([]);
    expect(await filesHolding(rig.dataDir, "CanaryLearnedPangolin")).toEqual([]);
    expect(await filesHolding(rig.dataDir, "CanaryDoneAxolotl")).toEqual([]);

    expect([...opened].sort()).toEqual([
      join(rig.exports, "self-check.md"),
      join(rig.exports, "what-she-has-done.md"),
      join(rig.exports, "what-she-has-learned.md"),
    ]);
    // Readable on purpose, by this user only.
    expect(await readFile(join(rig.exports, "what-she-has-learned.md"), "utf8")).toContain(
      "CanaryLearnedPangolin",
    );
    expect(await readFile(join(rig.exports, "what-she-has-done.md"), "utf8")).toContain(
      "CanaryDoneAxolotl",
    );
    if (process.platform !== "win32") {
      for (const file of opened) expect(await modeOf(file), file).toBe(0o600);
      expect(await modeOf(rig.exports)).toBe(0o700);
    }
  }, 90_000);

  it("moves what an older version left in the data folder to exports/ at the next start, once, without writing over anything", async () => {
    const rig = await makeRig();
    // Each as her program writes it: its heading, its name, its format.
    const left: Record<string, string> = {
      "self-check.md": "# Astra Navi's self-check\n\nCanaryOldSelfCheck",
      "what-she-has-done.md": "# What AI-chan has done\n\nCanaryOldDone",
      "what-she-has-learned.md": "# What Astra Navi has learned\n\nCanaryOldLearned",
      "ai-reports/ai-report-2026-11-01T10-00-00-000Z.json": '{"note":"CanaryOldReport"}',
      "support-bundles/astra-navi-support-2026-11-02T10-00-00-000Z.json": '{"e":"CanaryOldBundle"}',
    };
    for (const [name, text] of Object.entries(left)) {
      await mkdir(join(rig.dataDir, name, ".."), { recursive: true });
      await writeFile(join(rig.dataDir, name), text, { mode: 0o644 });
    }
    const replay = gzipSync(
      Buffer.from(JSON.stringify({ version: 1, snapshots: [], note: "CanaryOldReplay" })),
    );
    await mkdir(join(rig.dataDir, "replays", "kept"), { recursive: true });
    await writeFile(join(rig.dataDir, "replays", "kept", "session.json.gz"), replay);
    // The user already has a page of that name in her folder: it is not written over.
    await mkdir(rig.exports, { recursive: true });
    await writeFile(join(rig.exports, "what-she-has-learned.md"), "the user's own copy");

    const daemon = await boot(rig);

    const stillThere = new Set(await filesUnder(rig.dataDir));
    expect(Object.keys(left).filter((name) => stillThere.has(name))).toEqual([]);
    expect([...stillThere].filter((name) => /\.(md|gz)$/.test(name))).toEqual([]);
    for (const name of ["ai-reports", "support-bundles", "replays"]) {
      expect(existsSync(join(rig.dataDir, name)), name).toBe(false);
    }
    for (const canary of Object.values(left).map((text) => /Canary\w+/.exec(text)?.[0] ?? "")) {
      expect(await filesHolding(rig.dataDir, canary), canary).toEqual([]);
    }
    for (const [name, text] of Object.entries(left)) {
      const moved =
        name === "what-she-has-learned.md" ? "what-she-has-learned.from-data-folder.md" : name;
      expect(await readFile(join(rig.exports, moved), "utf8"), name).toBe(text);
      if (process.platform !== "win32") expect(await modeOf(join(rig.exports, moved))).toBe(0o600);
    }
    expect(await readFile(join(rig.exports, "replays", "kept", "session.json.gz"))).toEqual(replay);
    expect(await readFile(join(rig.exports, "what-she-has-learned.md"), "utf8")).toBe(
      "the user's own copy",
    );

    // Once: the next start finds nothing to move and changes nothing in her folder.
    const before = await filesUnder(rig.exports);
    daemons.splice(daemons.indexOf(daemon), 1);
    await daemon.stop();
    await boot(rig);
    expect(await filesUnder(rig.exports)).toEqual(before);
  }, 90_000);

  it("clears an older version's readable files from the data folder on a start that stays locked too", async () => {
    const rig = await makeRig();
    // Her data is sealed with one passphrase.
    const first = await boot(rig);
    daemons.splice(daemons.indexOf(first), 1);
    await first.stop();

    const learned = "# What Astra Navi has learned\n\nCanaryOldLearned";
    await writeFile(join(rig.dataDir, "what-she-has-learned.md"), learned);
    await mkdir(join(rig.dataDir, "scratch", "sight"), { recursive: true });
    await writeFile(join(rig.dataDir, "scratch", "sight", "front-0123456789ab.png"), "CanaryPng");
    await mkdir(join(rig.dataDir, "workspaces", "ws-old", "config"), { recursive: true });
    await writeFile(
      join(rig.dataDir, "workspaces", "ws-old", "config", "app.conf"),
      "CanaryProfile",
    );

    // The next start cannot unlock it: it fails, and the readable files are gone all the same.
    const locked = new AstraDaemon({
      dataDirOverride: rig.dataDir,
      workspaceDirOverride: rig.workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "not-the-passphrase-it-was-sealed-with",
    });
    daemons.push(locked);
    await expect(locked.start()).rejects.toThrow();

    for (const name of ["what-she-has-learned.md", "scratch", "workspaces"]) {
      expect(existsSync(join(rig.dataDir, name)), name).toBe(false);
    }
    for (const canary of ["CanaryOldLearned", "CanaryPng", "CanaryProfile"]) {
      expect(await filesHolding(rig.dataDir, canary), canary).toEqual([]);
    }
    expect(await readFile(join(rig.exports, "what-she-has-learned.md"), "utf8")).toBe(learned);
    // A workspace's working folder that holds something is moved out whole, not deleted.
    expect(
      await readFile(
        join(rig.root, "cache", "legacy-workspaces", "ws-old", "config", "app.conf"),
        "utf8",
      ),
    ).toBe("CanaryProfile");
  }, 90_000);

  it("has her ask before her own tools read or write the exports, as for her data folder", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const brain = daemon.getBrain();
    if (!brain) throw new Error("Expected the daemon's Brain");
    await mkdir(rig.exports, { recursive: true });
    await writeFile(join(rig.exports, "what-she-has-learned.md"), "CanaryLearnedPangolin");
    await writeFile(join(rig.workspace, "notes.md"), "an ordinary file of hers");

    const policy = brain.standingPolicy();
    const read = await toolVerdict(
      "read_file",
      { path: join(rig.exports, "what-she-has-learned.md") },
      policy,
    );
    expect(read.decision).toBe("ask");
    expect(read.decision === "ask" && read.sensitive).toBe(true);
    const write = await toolVerdict(
      "write_file",
      { path: join(rig.exports, "support-bundles", "x.json"), content: "{}" },
      policy,
    );
    expect(write.decision).toBe("ask");
    // The rest of her folder is hers to read as before.
    expect(
      (await toolVerdict("read_file", { path: join(rig.workspace, "notes.md") }, policy)).decision,
    ).toBe("allow");
  }, 90_000);

  it("has her ask before her own tools read the files of the moment, now that they are outside the data folder", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const brain = daemon.getBrain();
    if (!brain) throw new Error("Expected the daemon's Brain");
    const policy = brain.standingPolicy();
    // A screen picture waiting to be read, and a workspace's working folder.
    const picture = join(daemon.getScratchDir(), "sight", "screen.png");
    const working = join(daemon.getWorkspacesRuntimeDir(), "w-1", "notes.md");
    for (const path of [picture, working]) {
      const verdict = await toolVerdict("read_file", { path }, policy);
      expect(verdict.decision, path).toBe("ask");
      expect(verdict.decision === "ask" && verdict.sensitive, path).toBe(true);
    }
    expect(daemon.getPrivateDirs()).toEqual(
      expect.arrayContaining([
        rig.dataDir,
        rig.exports,
        daemon.getScratchDir(),
        daemon.getWorkspacesRuntimeDir(),
      ]),
    );
  }, 90_000);

  it("does not let a folder she is given to read take in the exports written for the user", async () => {
    const rig = await makeRig();
    await mkdir(rig.exports, { recursive: true });
    await writeFile(join(rig.exports, "what-she-has-learned.md"), "CanaryLearnedPangolin");
    await writeFile(join(rig.workspace, "notes.md"), "an ordinary file of hers");
    const context = { workspaceDir: rig.workspace };
    expect(validateLocalSourcePath(join(rig.exports, "what-she-has-learned.md"), context)).toEqual({
      ok: false,
      reason: expect.stringContaining("Refused private path") as string,
    });
    expect(validateLocalSourcePath(rig.exports, context).ok).toBe(false);
    expect(validateLocalSourcePath(join(rig.workspace, "notes.md"), context).ok).toBe(true);
  });

  it("refuses `astra memory export --out` and `workflow.export` into the data folder, and writes both outside it", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig, { socket: true });
    const memory = daemon.getMemoryStore();
    const recorder = daemon.getWorkflowRecorder();
    if (!memory || !recorder) throw new Error("Expected the daemon's memory and recorder");
    await memory.save({ kind: "fact", text: "CanaryExportedTamarin likes figs" });

    const cli = async (...args: string[]): Promise<{ code: number; stderr: string }> => {
      let stderr = "";
      const code = await runCli(args, {
        stdout: { write: () => true },
        stderr: { write: (text: string) => ((stderr += text), true) },
        createClient: () =>
          new DaemonIpcClient({
            socketPath: join(rig.root, "astra.sock"),
            tokenFile: join(rig.root, "astra.token"),
          }),
      });
      return { code, stderr };
    };

    // Straight into the data folder, by a path that climbs back into it, and through a link.
    await symlink(rig.dataDir, join(rig.root, "link-to-data"));
    for (const target of [
      join(rig.dataDir, "notes.json"),
      join(rig.root, "elsewhere", "..", "data", "sub", "notes.json"),
      join(rig.root, "link-to-data", "notes.json"),
    ]) {
      const refused = await cli("memory", "export", "--out", target);
      expect(refused.code, target).not.toBe(0);
      expect(refused.stderr, target).toMatch(/inside Astra Navi's data folder/);
    }
    expect(await filesHolding(rig.dataDir, "CanaryExportedTamarin")).toEqual([]);
    expect(existsSync(join(rig.dataDir, "sub"))).toBe(false);

    const out = join(rig.exports, "notes.json");
    expect((await cli("memory", "export", "--out", out)).code).toBe(0);
    expect(await readFile(out, "utf8")).toContain("CanaryExportedTamarin");
    if (process.platform !== "win32") expect(await modeOf(out)).toBe(0o600);

    await recorder.startRecording({ id: "wf-zp-export", name: "CanaryWorkflowOcelot" });
    await recorder.recordStep({
      id: "read-note",
      tool: "read_file",
      args: { path: "README.md" },
      capability: "fs.read",
    });
    await recorder.save(await recorder.stopRecording());
    const exportRpc = daemon.getRegisteredRpcHandler("workflow.export");
    if (!exportRpc) throw new Error("workflow.export is not registered");
    const ctx = { emitEvent: () => undefined };
    await expect(
      Promise.resolve(
        exportRpc(
          { workflowId: "wf-zp-export", outputPath: join(rig.dataDir, "shared.json") },
          ctx,
        ),
      ),
    ).rejects.toThrow(/inside Astra Navi's data folder/);
    expect(existsSync(join(rig.dataDir, "shared.json"))).toBe(false);
    await exportRpc({ workflowId: "wf-zp-export", outputPath: "shared.json" }, ctx);
    expect(await readFile(join(rig.workspace, "shared.json"), "utf8")).toContain(
      "CanaryWorkflowOcelot",
    );
  }, 90_000);
});
