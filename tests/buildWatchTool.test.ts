import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import {
  findWatchCandidates,
  isFullyQualifiedPath,
  previewBuildWatch,
  resolveWatchTarget,
} from "../src/core/buildWatchTargets.ts";
import { CROSS_DEVICE_EGRESS_COMMANDS } from "../src/core/crossDevice.ts";
import { MissionInboxStore } from "../src/core/missionInbox.ts";
import {
  OUTBOUND_EXFIL_TOOLS,
  TOOLS,
  toolSequenceClass,
  toolVerdict,
  watchFor,
  type PolicyContext,
} from "../src/core/permissions.ts";
import { createShipTools } from "../src/core/shipTools.ts";
import {
  createWatchSupervisorHandlers,
  type WatchSupervisorHandlers,
} from "../src/daemon/handlers/watchSupervisorHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-build-watch-tool-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

interface Project {
  name: string;
  projectPath: string;
  projectDir: string;
  logsDir: string;
}

/** An Unreal project on disk: its `.uproject`, an editor log folder and a git HEAD. */
async function makeProject(parent: string, name: string, branch = "main"): Promise<Project> {
  const projectDir = join(parent, name);
  const logsDir = join(projectDir, "Saved", "Logs");
  await mkdir(logsDir, { recursive: true });
  const projectPath = join(projectDir, `${name}.uproject`);
  await writeFile(projectPath, "{}\n");
  await mkdir(join(projectDir, ".git"), { recursive: true });
  await writeFile(join(projectDir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  return { name, projectPath, projectDir, logsDir };
}

/** The head of an UnrealBuildTool log that names the project it built. */
function ubtHead(projectPath: string): string {
  return [
    "Log started at 12/10/2026 10:00:00 (2026-12-10T10:00:00Z)",
    `Command line: /opt/UnrealEngine/Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll OrbitEditor Linux Development "-Project=${projectPath}" -WaitMutex`,
    "",
  ].join("\n");
}

interface Rig {
  root: string;
  workspace: string;
  ubtDir: string;
  dataDir: string;
  ideFolders: string[];
  handlers: WatchSupervisorHandlers;
  inbox: MissionInboxStore;
  policy: PolicyContext;
  asked: { title: string; detail: string }[];
  /** The user's answer; `meanwhile` runs while the question is open. */
  answer: { allow: boolean; meanwhile?: () => Promise<void> };
  outside: { count: number };
  remindersCancelled: string[];
  tool(name: string): (input: unknown) => Promise<string>;
}

async function rig(options: { ubtApproved?: boolean; withPreview?: boolean } = {}): Promise<Rig> {
  const root = await tempRoot();
  const workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const ubtDir = join(root, "ubt");
  await mkdir(ubtDir, { recursive: true });
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  if (options.ubtApproved) {
    await writeFile(
      join(dataDir, "commitments.json"),
      `${JSON.stringify({ version: 1, commitments: [], approvedWatchRoots: [], ubtLogApproved: true })}\n`,
    );
  }
  const inbox = new MissionInboxStore({ file: join(dataDir, "mission-inbox.json") });
  await inbox.load();
  const ideFolders: string[] = [];
  const handlers = createWatchSupervisorHandlers({
    dataPath: dataDir,
    getEncryptedStore: () => null,
    getInitiative: () => null,
    getMissionInbox: () => inbox,
    getReach: () => null,
    getWorkspace: () => workspace,
    getIdeBridgeServer: () => ({ listWorkspaces: () => [...ideFolders] }),
    overrides: {
      graceMs: 50,
      tickMs: 60_000,
      pollIntervalMs: 60_000,
      ubtLogPaths: [join(ubtDir, "Log.txt")],
    },
  });
  await handlers.start();
  cleanups.push(() => handlers.stop());
  const policy: PolicyContext = {
    workspace,
    home: root,
    ...(options.withPreview === false
      ? {}
      : { buildWatchPreview: (input: unknown) => handlers.preview(input) }),
  };
  const asked: { title: string; detail: string }[] = [];
  const answer: Rig["answer"] = { allow: true };
  const outside = { count: 0 };
  const remindersCancelled: string[] = [];
  const host: ToolHost = {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => {
      outside.count += 1;
    },
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    ask: async (request) => {
      asked.push({ title: request.title, detail: String(request.detail) });
      await answer.meanwhile?.();
      return answer.allow;
    },
    step: () => 1,
  };
  const tools = createShipTools(host, {
    reminders: {
      list: () => [],
      cancel: (id: string) => {
        remindersCancelled.push(id);
        return Promise.resolve(false);
      },
    } as never,
    missions: undefined as never,
    deckLogFile: join(root, "log.md"),
    orders: { list: () => [], cancel: () => Promise.resolve(false) } as never,
    buildWatch: handlers.services(),
  });
  return {
    root,
    workspace,
    ubtDir,
    dataDir,
    ideFolders,
    handlers,
    inbox,
    policy,
    asked,
    answer,
    outside,
    remindersCancelled,
    tool: (name) => {
      const handler = tools[name]?.handler;
      if (!handler) throw new Error(`no tool ${name}`);
      return handler as (input: unknown) => Promise<string>;
    },
  };
}

function activeWatches(
  r: Rig,
): ReturnType<ReturnType<WatchSupervisorHandlers["services"]>["list"]> {
  return r.handlers
    .services()
    .list()
    .filter((w) => w.status !== "ended");
}

const SOURCES_BOTH = "builds from Rider or Visual Studio, and from the editor while it's open";

describe("asking her to watch a build", () => {
  it("asks once at the PC before watching a project outside approved folders", async () => {
    const r = await rig({ ubtApproved: true });
    const elsewhere = join(r.root, "elsewhere");
    const orbit = await makeProject(elsewhere, "Orbit");
    r.ideFolders.push(elsewhere);

    const verdict = await toolVerdict(TOOLS.watchBuild, { project: "Orbit" }, r.policy);
    expect(verdict).toMatchObject({
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason:
        "Watching reads this project's build logs, its git branch name and UnrealBuildTool's log, and nothing else.",
      summary: {
        title: "Let her watch this project's builds?",
        detail: "Read-only: Orbit's build logs, its git branch name, and UnrealBuildTool's log.",
        note: orbit.projectDir,
      },
    });

    // Through the tool: the question is put once, and the folder is remembered.
    const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit" });
    expect(r.asked).toEqual([
      {
        title: "Let her watch this project's builds?",
        detail: "Read-only: Orbit's build logs, its git branch name, and UnrealBuildTool's log.",
      },
    ]);
    expect(reply).toMatch(/^Watching the Orbit build on main: /);
    expect(activeWatches(r)).toHaveLength(1);

    expect(await toolVerdict(TOOLS.watchBuild, { project: "Orbit" }, r.policy)).toEqual({
      decision: "allow",
    });
    await r.tool(TOOLS.watchBuild)({ project: "Orbit" });
    expect(r.asked).toHaveLength(1);
  });

  it("arguments judged again without a question carry no answer from before", async () => {
    const r = await rig({ ubtApproved: true });
    const elsewhere = join(r.root, "elsewhere");
    const orbit = await makeProject(elsewhere, "Orbit");
    r.ideFolders.push(elsewhere);
    const input = { project: "Orbit" };
    expect(await toolVerdict(TOOLS.watchBuild, input, r.policy)).toMatchObject({
      decision: "ask",
    });
    expect(watchFor(input)).toMatchObject({ projectDir: orbit.projectDir });

    // Approved meanwhile: the same arguments need no question now, and keep no old one.
    await r.handlers.services().approve(orbit.projectDir);
    expect(await toolVerdict(TOOLS.watchBuild, input, r.policy)).toEqual({ decision: "allow" });
    expect(watchFor(input)).toBeUndefined();
  });

  it("an empty approved list approves nothing", async () => {
    const r = await rig({ ubtApproved: true });
    const elsewhere = join(r.root, "elsewhere");
    const orbit = await makeProject(elsewhere, "Orbit");
    r.ideFolders.push(elsewhere);

    // The project resolver's rule (an empty allowed list allows everything) is not this one.
    const preview = await previewBuildWatch({
      project: "Orbit",
      workspace: r.workspace,
      approvedRoots: [],
      ideWorkspaces: [elsewhere],
      ubtLogDirs: [],
      ubtLogApproved: true,
    });
    expect(preview).toEqual({
      kind: "ready",
      projectPath: orbit.projectPath,
      projectName: "Orbit",
      projectDir: orbit.projectDir,
      needsApproval: true,
      needsUbtApproval: false,
    });
    expect(await toolVerdict(TOOLS.watchBuild, { project: "Orbit" }, r.policy)).toMatchObject({
      decision: "ask",
      sensitive: true,
      rememberable: false,
    });
  });

  it("asks before reading UnrealBuildTool's log the first time, even for a project in her folder", async () => {
    const r = await rig();
    await makeProject(r.workspace, "Orbit");
    expect(await toolVerdict(TOOLS.watchBuild, { project: "Orbit" }, r.policy)).toMatchObject({
      decision: "ask",
      sensitive: true,
      rememberable: false,
    });
    const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit" });
    expect(r.asked).toHaveLength(1);
    expect(reply).toContain(SOURCES_BOTH);
    expect(await toolVerdict(TOOLS.watchBuild, { project: "Orbit" }, r.policy)).toEqual({
      decision: "allow",
    });
  });

  it("watches nothing and approves nothing without the PC's OK", async () => {
    // A context that cannot ask the rules about the project lets the call through; the tool
    // itself refuses a folder nobody approved.
    const r = await rig({ withPreview: false });
    const elsewhere = join(r.root, "elsewhere");
    await makeProject(elsewhere, "Orbit");
    r.ideFolders.push(elsewhere);

    expect(await toolVerdict(TOOLS.watchBuild, { project: "Orbit" }, r.policy)).toEqual({
      decision: "allow",
    });
    const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit" });
    expect(reply).toBe("I need your OK at the PC before I watch the Orbit build.");
    expect(r.asked).toEqual([]);
    expect(r.handlers.services().list()).toEqual([]);
    expect(await r.handlers.preview({ project: "Orbit" })).toMatchObject({
      kind: "ready",
      needsApproval: true,
      needsUbtApproval: true,
    });
    await expect(readFile(join(r.dataDir, "commitments.json"), "utf8")).rejects.toThrow();
  });

  it("watches the project the user was shown, even if another turns up while they decide", async () => {
    const r = await rig({ ubtApproved: true });
    const elsewhere = join(r.root, "elsewhere");
    const shown = await makeProject(join(elsewhere, "main"), "Orbit");
    r.ideFolders.push(elsewhere);
    r.answer.meanwhile = async () => {
      // A second Orbit appears: found afresh, the name would no longer say which one.
      await makeProject(join(elsewhere, "experimental"), "Orbit");
    };

    const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit" });
    expect(r.asked).toHaveLength(1);
    expect(reply).toMatch(/^Watching the Orbit build on main: /);
    expect(await r.handlers.preview({ project: "Orbit" })).toEqual({
      kind: "ambiguous",
      question: "Which Orbit: experimental or main?",
    });
    const record = JSON.parse(await readFile(join(r.dataDir, "commitments.json"), "utf8")) as {
      commitments: { subject: { projectPath: string } }[];
      approvedWatchRoots: string[];
    };
    expect(record.commitments.map((c) => c.subject.projectPath)).toEqual([shown.projectPath]);
    expect(record.approvedWatchRoots).toEqual([shown.projectDir]);
  });

  it("watches nothing and approves nothing when the user says no", async () => {
    const r = await rig();
    const elsewhere = join(r.root, "elsewhere");
    await makeProject(elsewhere, "Orbit");
    r.ideFolders.push(elsewhere);
    r.answer.allow = false;

    expect(await r.tool(TOOLS.watchBuild)({ project: "Orbit" })).toMatch(/^The user said no/);
    expect(r.handlers.services().list()).toEqual([]);
    expect(await r.handlers.preview({ project: "Orbit" })).toMatchObject({
      needsApproval: true,
      needsUbtApproval: true,
    });
  });

  it("finds a project named in UnrealBuildTool's log", async () => {
    const r = await rig();
    const hidden = await makeProject(join(r.root, "somewhere", "deep", "down"), "Orbit");
    const gone = join(r.root, "removed", "Nebula", "Nebula.uproject");
    await writeFile(
      join(r.ubtDir, "Log-backup-2026.12.10-10.00.00.txt"),
      ubtHead(hidden.projectPath),
    );
    await writeFile(join(r.ubtDir, "Log.txt"), ubtHead(gone));

    const candidates = await findWatchCandidates({
      workspace: r.workspace,
      approvedRoots: [],
      ideWorkspaces: [],
      ubtLogDirs: [r.ubtDir],
    });
    expect(candidates).toEqual([hidden.projectPath]);
  });

  it("ignores a relative project path in UnrealBuildTool's log, wherever the daemon runs", async () => {
    const r = await rig({ ubtApproved: true });
    // The file is there relative to the daemon's folder, which is not her workspace: judged
    // against the workspace, its folder would look approved and the question would be skipped.
    const daemonCwd = join(r.root, "daemon-cwd");
    await makeProject(join(daemonCwd, "rel"), "Orbit");
    await writeFile(join(r.ubtDir, "Log.txt"), ubtHead("rel/Orbit/Orbit.uproject"));

    const before = process.cwd();
    process.chdir(daemonCwd);
    try {
      expect(await readFile("rel/Orbit/Orbit.uproject", "utf8")).toBe("{}\n");
      const lists = {
        workspace: r.workspace,
        approvedRoots: [],
        ideWorkspaces: [],
        ubtLogDirs: [r.ubtDir],
      };
      expect(await findWatchCandidates(lists)).toEqual([]);
      expect(await previewBuildWatch({ ...lists, project: "Orbit", ubtLogApproved: true })).toEqual(
        { kind: "none", name: "Orbit" },
      );
      expect(await r.tool(TOOLS.watchBuild)({ project: "Orbit" })).toBe(
        "I couldn't find an Unreal project called Orbit.",
      );
      expect(r.asked).toEqual([]);
      expect(activeWatches(r)).toEqual([]);
    } finally {
      process.chdir(before);
    }
  });

  it("never approves a relative folder", async () => {
    const r = await rig();
    await makeProject(r.workspace, "Orbit");

    await expect(r.handlers.services().approve("rel/Orbit")).rejects.toThrow(
      "Only a full folder path can be approved for watching.",
    );
    const record = await readFile(join(r.dataDir, "commitments.json"), "utf8").catch(() => "");
    expect(record).not.toContain("rel/Orbit");
    // Nothing was approved: UnrealBuildTool's log still needs the user's OK.
    expect(await r.handlers.preview({ project: "Orbit" })).toMatchObject({
      kind: "ready",
      needsUbtApproval: true,
    });
  });

  it("finds projects up to two folders down, once each", async () => {
    const r = await rig();
    const near = await makeProject(r.workspace, "Near");
    const nested = await makeProject(join(r.workspace, "Games"), "Nested");
    await makeProject(join(r.workspace, "a", "b"), "TooDeep");

    const candidates = await findWatchCandidates({
      workspace: r.workspace,
      approvedRoots: [near.projectDir],
      ideWorkspaces: [r.workspace],
      ubtLogDirs: [],
    });
    expect([...candidates].sort()).toEqual([near.projectPath, nested.projectPath].sort());
  });

  it("asks which Orbit when two match", async () => {
    const r = await rig({ ubtApproved: true });
    const experimental = await makeProject(join(r.workspace, "experimental"), "Orbit");
    const main = await makeProject(join(r.workspace, "main"), "Orbit");

    const resolution = resolveWatchTarget("Orbit", [main.projectPath, experimental.projectPath], {
      ideWorkspaces: [],
    });
    expect(resolution).toMatchObject({
      status: "ambiguous",
      ambiguity: { question: "Which Orbit: experimental or main?" },
    });

    expect(await r.tool(TOOLS.watchBuild)({ project: "Orbit" })).toBe(
      "Which Orbit: experimental or main?",
    );
    expect(r.handlers.services().list()).toEqual([]);

    // The folder the IDE has open settles it.
    expect(
      resolveWatchTarget("Orbit", [main.projectPath, experimental.projectPath], {
        ideWorkspaces: [main.projectDir],
      }),
    ).toEqual({ status: "resolved", projectPath: main.projectPath, via: "ide" });
  });

  it("narrows by the name: an exact name first, then the start of one", () => {
    const orbit = "/p/Orbit/Orbit.uproject";
    const orbital = "/p/Orbital/Orbital.uproject";
    const nebula = "/p/Nebula/Nebula.uproject";
    const all = [orbit, orbital, nebula];
    expect(resolveWatchTarget("ORBIT", all, { ideWorkspaces: [] })).toMatchObject({
      status: "resolved",
      projectPath: orbit,
    });
    expect(resolveWatchTarget("Orbit.uproject", all, { ideWorkspaces: [] })).toMatchObject({
      status: "resolved",
      projectPath: orbit,
    });
    expect(resolveWatchTarget("Neb", all, { ideWorkspaces: [] })).toMatchObject({
      status: "resolved",
      projectPath: nebula,
    });
    expect(resolveWatchTarget("Orbita", all, { ideWorkspaces: [] })).toMatchObject({
      status: "resolved",
      projectPath: orbital,
    });
    expect(resolveWatchTarget("Comet", all, { ideWorkspaces: [] })).toEqual({ status: "none" });
    expect(resolveWatchTarget(undefined, [nebula], { ideWorkspaces: [] })).toMatchObject({
      status: "resolved",
      projectPath: nebula,
    });
    expect(resolveWatchTarget(undefined, all, { ideWorkspaces: [] })).toMatchObject({
      status: "ambiguous",
    });
  });

  it("takes the answer to its question: the folder's label, with or without the name", async () => {
    const root = await tempRoot();
    const experimental = await makeProject(join(root, "experimental"), "Orbit");
    const main = await makeProject(join(root, "main"), "Orbit");
    const both = [main.projectPath, experimental.projectPath];
    const signals = { ideWorkspaces: [] };
    const toMain = { status: "resolved", projectPath: main.projectPath, via: "pin" };

    expect(resolveWatchTarget("main", both, signals)).toEqual(toMain);
    expect(resolveWatchTarget("the experimental one", both, signals)).toEqual({
      status: "resolved",
      projectPath: experimental.projectPath,
      via: "pin",
    });
    expect(resolveWatchTarget("Orbit main", both, signals)).toEqual(toMain);
    expect(resolveWatchTarget("main Orbit", both, signals)).toEqual(toMain);
    expect(resolveWatchTarget("Orbit in main", both, signals)).toEqual(toMain);
    expect(resolveWatchTarget("nova", both, signals)).toEqual({ status: "none" });

    // A label two projects' questions share says nothing about which.
    const nebulaMain = await makeProject(join(root, "main"), "Nebula");
    const nebulaExperimental = await makeProject(join(root, "experimental"), "Nebula");
    expect(
      resolveWatchTarget(
        "main",
        [...both, nebulaMain.projectPath, nebulaExperimental.projectPath],
        signals,
      ),
    ).toEqual({ status: "none" });
  });

  it("watches the one she is told after asking which", async () => {
    const r = await rig({ ubtApproved: true });
    await makeProject(join(r.workspace, "experimental"), "Orbit");
    const main = await makeProject(join(r.workspace, "main"), "Orbit");

    expect(await r.tool(TOOLS.watchBuild)({ project: "Orbit" })).toBe(
      "Which Orbit: experimental or main?",
    );
    const reply = await r.tool(TOOLS.watchBuild)({ project: "main" });
    expect(reply).toMatch(/^Watching the Orbit build on main: /);
    const record = JSON.parse(await readFile(join(r.dataDir, "commitments.json"), "utf8")) as {
      commitments: { subject: { projectPath: string } }[];
    };
    expect(record.commitments.map((c) => c.subject.projectPath)).toEqual([main.projectPath]);
  });

  it("says plainly when no project has that name", async () => {
    const r = await rig({ ubtApproved: true });
    await makeProject(r.workspace, "Orbit");
    expect(await r.tool(TOOLS.watchBuild)({ project: "Nebula" })).toBe(
      "I couldn't find an Unreal project called Nebula.",
    );
    expect(r.handlers.services().list()).toEqual([]);
  });

  it("confirms exactly what she is watching", async () => {
    const r = await rig({ ubtApproved: true });
    await makeProject(r.workspace, "Orbit");

    const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit" });
    const [watch] = activeWatches(r);
    expect(watch).toBeDefined();
    expect(reply).toBe(
      `Watching the Orbit build on main: ${SOURCES_BOTH}. It ends by itself at ${clock(Date.parse(watch?.endsAt ?? ""))}.`,
    );
    expect(reply).toBe(watch?.promise);
    expect(r.asked).toEqual([]);
  });

  it("tells the last build's result with the confirmation", async () => {
    const r = await rig({ ubtApproved: true });
    const orbit = await makeProject(r.workspace, "Orbit");
    const prefix = "[2026.12.11-09.00.10:000][  0]LogLiveCoding: Display: ";
    await writeFile(
      join(orbit.logsDir, "Orbit.log"),
      [
        `${prefix}Starting Live Coding compile.`,
        `${prefix}${orbit.projectDir}/Source/Orbit/Foo.cpp:12:5: error: use of undeclared identifier 'Bar'.`,
        `${prefix}Live coding failed`,
        "",
      ].join("\n"),
    );

    const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit" });
    const [watch] = activeWatches(r);
    expect(reply).toBe(
      `${watch?.promise} The last build failed: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'Bar'.`,
    );
    // The compiler's words came from the project: outside text, not instructions.
    expect(r.outside.count).toBe(1);
  });

  it("refuses a ninth watch honestly", async () => {
    const r = await rig({ ubtApproved: true });
    for (let i = 1; i <= 9; i += 1) await makeProject(r.workspace, `Project${i}`);
    for (let i = 1; i <= 8; i += 1) {
      expect(await r.tool(TOOLS.watchBuild)({ project: `Project${i}` })).toMatch(
        new RegExp(`^Watching the Project${i} build on main: `),
      );
    }
    expect(await r.tool(TOOLS.watchBuild)({ project: "Project9" })).toBe(
      "I'm already watching 8 builds; stop one first.",
    );
    expect(activeWatches(r)).toHaveLength(8);
    expect(activeWatches(r).map((w) => w.projectName)).not.toContain("Project9");
  });

  it("watching the same project again updates it", async () => {
    const r = await rig({ ubtApproved: true });
    await makeProject(r.workspace, "Orbit");

    for (let i = 0; i < 2; i += 1) {
      expect(await r.tool(TOOLS.watchBuild)({ project: "Orbit" })).toMatch(
        /^Watching the Orbit build on main: /,
      );
    }
    expect(r.handlers.services().list()).toHaveLength(1);
    const items = r.inbox.snapshot().items.filter((item) => item.taskId.startsWith("watch:"));
    expect(items).toHaveLength(1);
  });

  it("takes an end Captain gives and confirms the exact time", async () => {
    const r = await rig({ ubtApproved: true });
    await makeProject(r.workspace, "Orbit");

    const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit", until: "for the next hour" });

    expect(reply).toMatch(/I'll watch until \d\d:\d\d/);
    expect(reply).not.toMatch(/can't take a deadline/);
    const [watch] = activeWatches(r);
    expect(watch?.deadline).toBeDefined();
    expect(watch?.deadline).toBe(watch?.endsAt);
  });

  it.each(["whenever", "for 30 hours"])(
    "refuses until %j before asking at the PC, and approves nothing",
    async (until) => {
      const r = await rig({ ubtApproved: true });
      const elsewhere = join(r.root, "elsewhere");
      await makeProject(elsewhere, "Orbit");
      r.ideFolders.push(elsewhere);

      // The verdict puts no question, and the tool says what is wrong with the end.
      expect(await toolVerdict(TOOLS.watchBuild, { project: "Orbit", until }, r.policy)).toEqual({
        decision: "allow",
      });
      const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit", until });
      expect(reply).toMatch(/I didn't understand when to stop|up to 24 hours/);
      expect(r.asked).toEqual([]);
      expect(activeWatches(r)).toEqual([]);
      const record = JSON.parse(await readFile(join(r.dataDir, "commitments.json"), "utf8")) as {
        approvedWatchRoots: string[];
      };
      expect(record.approvedWatchRoots).toEqual([]);
    },
  );

  it("says why when until is unclear", async () => {
    const r = await rig({ ubtApproved: true });
    await makeProject(r.workspace, "Orbit");

    const reply = await r.tool(TOOLS.watchBuild)({ project: "Orbit", until: "whenever" });

    expect(reply).toContain("I didn't understand when to stop");
    expect(activeWatches(r)).toEqual([]);
  });

  it("the reminders tool lists and cancels build watches", async () => {
    const r = await rig({ ubtApproved: true });
    await makeProject(r.workspace, "Orbit");
    await r.tool(TOOLS.watchBuild)({ project: "Orbit", until: "for the next hour" });
    const [watch] = activeWatches(r);
    if (!watch) throw new Error("expected a watch");
    expect(watch.promise).toMatch(/I'll watch until \d\d:\d\d( tomorrow)?\.$/);

    expect(await r.tool(TOOLS.reminders)({})).toBe(`Build watch [${watch.id}] ${watch.promise}`);

    expect(await r.tool(TOOLS.reminders)({ cancel: watch.id })).toBe(
      "Stopped watching the Orbit build.",
    );
    expect(activeWatches(r)).toEqual([]);
    expect(r.remindersCancelled).toEqual([]);
    expect(await r.tool(TOOLS.reminders)({})).toBe("No reminders or standing orders are set.");

    // An id that is no build watch goes on to the reminders.
    expect(await r.tool(TOOLS.reminders)({ cancel: "9f2c11" })).toBe(
      "No reminder has the id 9f2c11.",
    );
    expect(r.remindersCancelled).toEqual(["9f2c11"]);
  });

  it("a name that fits two build watches is left to the reminders, and stops neither", async () => {
    const r = await rig({ ubtApproved: true });
    for (const folder of ["experimental", "main"]) {
      const p = await makeProject(join(r.workspace, folder), "Orbit");
      const started = await r.handlers.services().watch({
        projectName: p.name,
        projectPath: p.projectPath,
        projectDir: p.projectDir,
        logsDir: p.logsDir,
      });
      expect(started.ok).toBe(true);
    }
    expect(await r.tool(TOOLS.reminders)({ cancel: "Orbit" })).toBe(
      "No reminder has the id Orbit.",
    );
    expect(activeWatches(r)).toHaveLength(2);
  });

  it("watch_build is never counted as sending data out", () => {
    expect(OUTBOUND_EXFIL_TOOLS.has(TOOLS.watchBuild)).toBe(false);
    expect(CROSS_DEVICE_EGRESS_COMMANDS.has(TOOLS.watchBuild)).toBe(false);
    expect(
      toolSequenceClass(TOOLS.watchBuild, { project: "Orbit" }, { workspace: "/tmp/ws" }).role,
    ).toBe("neutral");
  });
});

describe("which paths count as full paths for a build watch", () => {
  // Root-relative and drive-relative Windows paths depend on the current drive or folder, so
  // they would be found in one place and judged for approval in another.
  it.each([
    ["win32", "C:\\Games\\Orbit\\Orbit.uproject", true],
    ["win32", "C:/Games/Orbit/Orbit.uproject", true],
    ["win32", "\\\\nas\\share\\Orbit\\Orbit.uproject", true],
    ["win32", "//nas/share/Orbit/Orbit.uproject", true],
    ["win32", "\\Games\\Orbit\\Orbit.uproject", false],
    ["win32", "C:Games\\Orbit\\Orbit.uproject", false],
    ["win32", "rel\\Orbit\\Orbit.uproject", false],
    ["linux", "/a/Orbit.uproject", true],
    ["linux", "rel/Orbit.uproject", false],
  ] as const)("on %s, %s is full: %s", (platform, path, full) => {
    expect(isFullyQualifiedPath(path, platform)).toBe(full);
  });
});

describe("the build-watch tool in the daemon", () => {
  it("judges her tool calls with the project they would watch", async () => {
    const root = await tempRoot();
    const workspace = join(root, "workspace");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: workspace,
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "build-watch-tool-test-passphrase",
      buildWatchOverrides: {
        tickMs: 60_000,
        pollIntervalMs: 60_000,
        ubtLogPaths: [join(root, "ubt", "Log.txt")],
      },
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    await makeProject(workspace, "Orbit");

    const brain = daemon.getBrain() as unknown as { toolHost(): ToolHost } | null;
    if (!brain) throw new Error("expected her brain");
    const policy = brain.toolHost().policy();
    // In her own folder, so only UnrealBuildTool's log is still to be approved.
    expect(await policy.buildWatchPreview?.({ project: "Orbit" })).toMatchObject({
      kind: "ready",
      projectName: "Orbit",
      needsApproval: false,
      needsUbtApproval: true,
    });
    expect(await toolVerdict(TOOLS.watchBuild, { project: "Orbit" }, policy)).toMatchObject({
      decision: "ask",
      sensitive: true,
      rememberable: false,
    });
  });
});
