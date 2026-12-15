/**
 * Task 9 of 8B-3b: the sources that read an error word for word hand it to the card as well.
 * What the model and every other path is told does not change.
 */
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DetailItem } from "../src/shared/ipc.ts";
import { createPluginTools, pluginExecutorKey, type ToolHost } from "../src/core/agentTools.ts";
import { BuildWatchSupervisor } from "../src/core/buildWatchSupervisor.ts";
import { CommitmentLedger, type CommitmentSubject } from "../src/core/commitments.ts";
import { createDirectHandTools, DIRECT_HAND_TOOLS } from "../src/core/directHands.ts";
import type { ShipEvent } from "../src/core/initiative.ts";
import type { PluginRegistry } from "../src/core/pluginSdk.ts";
import type { PolicyContext } from "../src/core/permissions.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { createShipTools, type BuildWatchService } from "../src/core/shipTools.ts";
import { parseUnrealBuildLog, type UnrealWatchedBuildEvent } from "../src/core/unrealBuildWatch.ts";

const roots: string[] = [];
const running: BuildWatchSupervisor[] = [];

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-detail-sources-"));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const sup of running.splice(0)) await sup.stop();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

interface HostRig {
  host: ToolHost;
  noted: DetailItem[][];
  outside: { count: number };
  localOnly: string[];
}

function hostRig(workspace: string): HostRig {
  const noted: DetailItem[][] = [];
  const outside = { count: 0 };
  const localOnly: string[] = [];
  const policy: PolicyContext = { workspace, home: workspace };
  const host: ToolHost = {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => {
      outside.count += 1;
    },
    noteLocalOnly: (sources) => {
      localOnly.push(...(sources ?? []));
    },
    noteDetail: (items) => {
      noted.push([...items]);
    },
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    ask: () => Promise.resolve(true),
    step: () => 1,
  };
  return { host, noted, outside, localOnly };
}

// ---------- ide_context ----------

function diag(
  file: string,
  severity: "error" | "warning",
  message: string,
  line = 3,
): {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: "error" | "warning";
  message: string;
} {
  return { file, line, column: 2, endLine: line, endColumn: 9, severity, message };
}

function fakeBridge(repo: string, diagnostics: ReturnType<typeof diag>[]) {
  return {
    isRunning: () => true,
    listClients: () => [
      {
        sessionId: "s1",
        clientId: "vscode-1",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: [repo],
        capabilities: ["diagnostics"],
        connectedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      },
    ],
    getAllowedWorkspaces: () => [repo],
    getCursorContext: async () => ({ ok: false as const, source: "ide" as const }),
    getDiagnostics: async () => ({
      ok: true as const,
      source: "ide" as const,
      total: diagnostics.length,
      errors: diagnostics.filter((d) => d.severity === "error").length,
      warnings: diagnostics.filter((d) => d.severity === "warning").length,
      info: 0,
      hints: 0,
      diagnostics,
    }),
  };
}

describe("ide_context notes its errors", () => {
  it("notes the two errors, not the warning, and keeps its other calls", async () => {
    const repo = await tempRoot();
    const rig = hostRig(repo);
    const bridge = fakeBridge(repo, [
      diag(join(repo, "src", "a.ts"), "error", "Cannot find name 'foo'.", 4),
      diag(join(repo, "src", "b.ts"), "warning", "Unused variable."),
      diag(join(repo, "src", "c.ts"), "error", "Type 'x' is not assignable.", 9),
    ]);
    const tools = createDirectHandTools(rig.host, {
      ide: { ideBridge: bridge as never, workspace: repo },
    });
    const tool = tools[DIRECT_HAND_TOOLS.ideContext];
    if (!tool) throw new Error("ide_context is not registered");
    const out = await tool.handler({ include_git: false });
    // The model's text is as it was: all three diagnostics, with the absolute paths.
    expect(out).toContain(`[warning] ${join(repo, "src", "b.ts")}:3 Unused variable.`);
    expect(rig.outside.count).toBe(1);
    expect(rig.localOnly).toEqual(["direct-hand:ide_context"]);
    expect(rig.noted).toHaveLength(1);
    const [items] = rig.noted;
    expect(items).toHaveLength(2);
    expect(items?.[0]).toMatchObject({
      source: "diagnostics",
      file: join("src", "a.ts").replaceAll("\\", "/"),
      line: 4,
      text: "Cannot find name 'foo'.",
      severity: "error",
      openPath: join(repo, "src", "a.ts"),
    });
    expect(items?.[0]?.file).not.toContain(repo);
  });

  it("the card's file is cleaned like the model's; the open path stays the real file", async () => {
    const repo = await tempRoot();
    const rig = hostRig(repo);
    const raw = join(repo, "src", "a‮​.ts");
    const tool = createDirectHandTools(rig.host, {
      ide: { ideBridge: fakeBridge(repo, [diag(raw, "error", "boom")]) as never, workspace: repo },
    })[DIRECT_HAND_TOOLS.ideContext];
    if (!tool) throw new Error("ide_context is not registered");
    await tool.handler({ include_git: false });
    const [item] = rig.noted.flat();
    expect(item?.file).toBe(join("src", "a.ts").replaceAll("\\", "/"));
    expect(item?.openPath).toBe(raw);
  });

  it("makes no item from an excluded or sensitive file, nor past the cut the model saw", async () => {
    const repo = await tempRoot();
    const rig = hostRig(repo);
    const bridge = fakeBridge(repo, [
      diag(join(repo, ".env"), "error", "DB_PASSWORD=super_secret_password_999"),
      diag(join(repo, "secret", "keys.ts"), "error", "Excluded file's error"),
      diag(join(repo, "src", "a.ts"), "error", "First visible error"),
      diag(join(repo, "src", "b.ts"), "error", "Second error, cut off"),
    ]);
    const exclusionPolicy = {
      isExcluded: (target: { path?: string }) => (target.path ?? "").includes(join(repo, "secret")),
    } as never;
    const tool = createDirectHandTools(rig.host, {
      ide: { ideBridge: bridge as never, workspace: repo, exclusionPolicy },
    })[DIRECT_HAND_TOOLS.ideContext];
    if (!tool) throw new Error("ide_context is not registered");
    const out = String(await tool.handler({ include_git: false }));
    expect(out).not.toContain("Excluded file's error");
    const all = rig.noted.flat();
    const texts = all.map((i) => i.text);
    expect(texts).not.toContain("Excluded file's error");
    expect(texts.join("\n")).not.toContain("super_secret_password_999");
    expect(all.some((i) => (i.file ?? "").includes(".env"))).toBe(false);
    expect(all.some((i) => (i.openPath ?? "").includes("secret"))).toBe(false);
    expect(texts).toContain("First visible error");
  });
});

// ---------- the coding companion ----------

/** The tool names the shipped, signed manifest declares ("plugin:code.diagnostics", ...). */
const MANIFEST_TOOLS: string[] = (
  JSON.parse(
    readFileSync(join(process.cwd(), "plugins", "coding-companion", "manifest.json"), "utf8"),
  ) as {
    tools: { name: string }[];
  }
).tools.map((t) => t.name);

/** The manifest's own name for a bare one such as "code.diagnostics". */
function declared(bare: string): string {
  const name = MANIFEST_TOOLS.find((n) => n === `plugin:${bare}`);
  if (!name) throw new Error(`the manifest declares no ${bare}`);
  return name;
}

function pluginRig(
  host: ToolHost,
  results: Record<string, string>,
): ReturnType<typeof createPluginTools> {
  const tools = ["code.diagnostics", "code.run_tests", "code.cursor_symbol"]
    .map(declared)
    .map((name) => ({
      pluginId: "coding-companion",
      spec: { name, description: name, requiredScope: "register_tool", readOnly: true },
    }));
  const registry = {
    enabled: true,
    listApprovedDeclaredTools: () => tools,
    isPluginApproved: () => true,
    hasPermission: () => true,
  } as unknown as PluginRegistry;
  const executors = new Map(
    tools.map((t) => [
      pluginExecutorKey(t.pluginId, t.spec.name),
      async () => results[t.spec.name.replace(/^plugin:/, "")] ?? "{}",
    ]),
  );
  return createPluginTools(host, registry, executors as never);
}

async function callPlugin(
  tools: ReturnType<typeof createPluginTools>,
  name: string,
): Promise<string> {
  const tool = tools[declared(name)];
  if (!tool) throw new Error(`no tool ${name}`);
  return String(await tool.handler({}));
}

describe("the coding companion's diagnostics and failed tests are noted", () => {
  it("notes the errors of code.diagnostics and the failure of code.run_tests", async () => {
    const repo = await tempRoot();
    const rig = hostRig(repo);
    const diagnostics = JSON.stringify({
      ok: true,
      total: 3,
      items: [
        diag(join(repo, "src", "a.ts"), "error", "Cannot find name 'foo'.", 4),
        diag(join(repo, "src", "b.ts"), "warning", "Unused."),
        diag(join(repo, "src", "c.ts"), "error", "Missing semicolon.", 8),
      ],
      outsideText: true,
    });
    const tests = JSON.stringify({
      ok: false,
      exitCode: 1,
      failures: [
        {
          name: "adds numbers",
          file: join(repo, "t", "a.test.ts"),
          line: 7,
          message: "expected 2 to be 3",
        },
      ],
    });
    const tools = pluginRig(rig.host, { "code.diagnostics": diagnostics, "code.run_tests": tests });

    // The string the model gets is the plugin's, byte for byte.
    expect(await callPlugin(tools, "code.diagnostics")).toBe(diagnostics);
    expect(rig.noted.at(-1)).toHaveLength(2);
    expect(rig.noted.at(-1)?.[0]).toMatchObject({
      source: "diagnostics",
      file: "src/a.ts",
      text: "Cannot find name 'foo'.",
    });

    expect(await callPlugin(tools, "code.run_tests")).toBe(tests);
    expect(rig.noted.at(-1)).toHaveLength(1);
    expect(rig.noted.at(-1)?.[0]).toMatchObject({
      source: "tests",
      file: "t/a.test.ts",
      line: 7,
      text: "adds numbers: expected 2 to be 3",
    });
    expect(rig.outside.count).toBe(2);
  });

  it("never throws on a plugin's odd answer and notes nothing from it", async () => {
    const repo = await tempRoot();
    const rig = hostRig(repo);
    const odd = {
      "code.diagnostics": "not json at all",
      "code.run_tests": JSON.stringify({
        failures: [null, 7, { name: 3 }, { name: "x" }, { name: "y", message: 4 }],
      }),
      "code.cursor_symbol": JSON.stringify({ items: [diag("/x/y.ts", "error", "ignored tool")] }),
    };
    const tools = pluginRig(rig.host, odd);
    expect(await callPlugin(tools, "code.diagnostics")).toBe(odd["code.diagnostics"]);
    expect(await callPlugin(tools, "code.run_tests")).toBe(odd["code.run_tests"]);
    expect(await callPlugin(tools, "code.cursor_symbol")).toBe(odd["code.cursor_symbol"]);
    expect(rig.noted).toEqual([]);
  });

  it("skips the malformed entries and keeps the good ones", async () => {
    const repo = await tempRoot();
    const rig = hostRig(repo);
    const body = JSON.stringify({
      items: [
        "string",
        { file: 4, message: "x", severity: "error" },
        { file: "a.ts", message: "kept", severity: "error", line: "NaN" },
      ],
    });
    await callPlugin(pluginRig(rig.host, { "code.diagnostics": body }), "code.diagnostics");
    expect(rig.noted.at(-1)?.map((i) => i.text)).toEqual(["kept"]);
  });

  it("an error with no line or column has none, never line 0", async () => {
    const repo = await tempRoot();
    const rig = hostRig(repo);
    const body = JSON.stringify({
      items: [
        { file: "a.ts", message: "no place", severity: "error" },
        { file: "b.ts", message: "a line only", severity: "error", line: 4 },
        { file: "c.ts", message: "both", severity: "error", line: 9, column: 2 },
      ],
    });
    await callPlugin(pluginRig(rig.host, { "code.diagnostics": body }), "code.diagnostics");
    const [none, lineOnly, both] = rig.noted.at(-1) ?? [];
    expect(none).toMatchObject({ file: "a.ts", text: "no place" });
    expect(none).not.toHaveProperty("line");
    expect(none).not.toHaveProperty("column");
    expect(lineOnly).toMatchObject({ file: "b.ts", line: 4 });
    expect(lineOnly).not.toHaveProperty("column");
    expect(both).toMatchObject({ file: "c.ts", line: 9, column: 2 });
  });
});

// ---------- the build watch ----------

async function makeProject(root: string, name: string): Promise<CommitmentSubject> {
  const projectDir = join(root, "Unreal Projects", name);
  await mkdir(join(projectDir, "Saved", "Logs"), { recursive: true });
  const projectPath = join(projectDir, `${name}.uproject`);
  await writeFile(projectPath, "{}\n");
  await mkdir(join(projectDir, ".git"), { recursive: true });
  await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  return {
    projectName: name,
    projectPath,
    projectDir,
    logsDir: join(projectDir, "Saved", "Logs"),
  };
}

function editorLog(projectDir: string): string {
  const prefix = (s: string): string => `[2026.12.11-${s}:000][  0]LogLiveCoding: Display: `;
  return [
    `${prefix("09.00.10")}Starting Live Coding compile.`,
    `${prefix("09.00.10")}${projectDir}/Source/Orbit/Foo.cpp:12:5: error: use of undeclared identifier 'Bar'`,
    `${prefix("09.00.10")}Live coding failed`,
  ].join("\n");
}

const T0 = Date.parse("2026-12-11T09:00:00Z");

async function failingWatch(
  moment: "free" | "away",
  phone?: { reachable(): boolean; alert: never },
) {
  const root = await tempRoot();
  const subject = await makeProject(root, "Orbit");
  const time = { now: T0 };
  const raise = vi.fn<(event: ShipEvent) => boolean>(() => true);
  const holdInDigest = vi.fn<(item: { text: string; plain?: string }) => void>();
  const upsertTask = vi.fn(async () => ({}));
  const ledger = new CommitmentLedger({
    file: join(root, "data", "commitments.json"),
    now: () => new Date(time.now),
  });
  let onBuild: ((event: UnrealWatchedBuildEvent) => void) | undefined;
  const sup = new BuildWatchSupervisor({
    ledger,
    raise,
    holdInDigest: holdInDigest as never,
    noteBuildResult: () => undefined,
    moment: () => moment,
    inbox: {
      upsertTask,
      setNextDecision: async () => ({}),
      clearTaskDecision: async () => true,
    } as never,
    publishInbox: () => undefined,
    ubtLogPaths: () => [join(root, "ubt", "Log.txt")],
    watchEditorLogs: async (_projectPath, cb) => {
      onBuild = cb;
      return { stop: () => undefined, checkNow: async () => [] };
    },
    now: () => time.now,
    graceMs: 50,
    tickMs: 60_000,
    pollIntervalMs: 60_000,
    ...(phone ? { phone } : {}),
  });
  running.push(sup);
  await sup.start();
  const started = await sup.watch({ subject });
  if (!started.ok) throw new Error(started.message);
  const text = editorLog(subject.projectDir);
  const logFile = join(subject.logsDir, "Orbit.log");
  await writeFile(logFile, text);
  await utimes(logFile, new Date(T0 + 10), new Date(T0 + 10));
  onBuild?.({
    project: { ...subject, source: "explicit" },
    logFile,
    parseResult: parseUnrealBuildLog(text, { projectDir: subject.projectDir }),
  });
  time.now = T0 + 1_000;
  await sup.tick();
  return { subject, raise, holdInDigest, upsertTask, sup, time };
}

describe("a build failure tell carries its item with the absolute path and root", () => {
  it("raises the event with the item, and its words unchanged", async () => {
    const r = await failingWatch("free");
    await r.sup.tick();
    expect(r.raise).toHaveBeenCalledTimes(1);
    const [told] = r.raise.mock.calls[0] ?? [];
    const text =
      "The Orbit build failed on main: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'Bar'.";
    expect(told).toMatchObject({ kind: "mission", text, plain: text, outsideText: true });
    expect(told?.detail).toHaveLength(1);
    const item = told?.detail?.[0];
    expect(item).toMatchObject({
      source: "build",
      file: "Source/Orbit/Foo.cpp",
      line: 12,
      text: "use of undeclared identifier 'Bar'",
      severity: "error",
      root: r.subject.projectDir,
    });
    expect(item?.openPath).toBe(join(r.subject.projectDir, "Source", "Orbit", "Foo.cpp"));
    expect(item?.file).not.toContain(r.subject.projectDir);
  });
});

describe("the digest, phone and inbox paths are unchanged", () => {
  it("carry no item and no absolute path", async () => {
    const alert = vi.fn<(a: { title: string; body: string }) => boolean>(() => true);
    const r = await failingWatch("away", { reachable: () => true, alert } as never);
    expect(r.raise).not.toHaveBeenCalled();
    const sent = alert.mock.calls[0]?.[0];
    expect(sent?.body).toBe(
      "The Orbit build failed on main: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'Bar'.",
    );
    const digest = r.holdInDigest.mock.calls.map((c) => c[0]);
    expect(digest.length).toBeGreaterThan(0);
    for (const item of digest) {
      // The lineage's workspace is the digest's own, as before; the words carry no path.
      expect(`${item.text}\n${item.plain ?? ""}`).not.toContain(r.subject.projectDir);
      expect(JSON.stringify(item)).not.toContain("openPath");
      expect(item).not.toHaveProperty("detail");
    }
    expect(JSON.stringify(sent)).not.toContain(r.subject.projectDir);
    for (const call of r.upsertTask.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("openPath");
    }
  });
});

// ---------- watch_build ----------

describe("watch_build notes the last failed build", () => {
  async function lastBuildTool(
    firstError: { file?: string; line?: number; message: string } | undefined,
    outcome: "failed" | "passed" = "failed",
  ) {
    const root = await tempRoot();
    const projectDir = join(root, "Orbit");
    const rig = hostRig(root);
    const service: BuildWatchService = {
      preview: async () => ({
        kind: "ready",
        projectPath: join(projectDir, "Orbit.uproject"),
        projectName: "Orbit",
        projectDir,
        needsApproval: false,
        needsUbtApproval: false,
      }),
      approve: async () => undefined,
      watch: async () =>
        ({
          ok: true,
          promise: "Watching the Orbit build.",
          lastBuild: {
            at: new Date(T0).toISOString(),
            outcome,
            branch: "main",
            run: "r1",
            source: "ubt",
            ...(firstError ? { firstError } : {}),
          },
        }) as never,
      list: () => [],
      cancel: async () => ({ ok: false }) as never,
    };
    const tools = createShipTools(rig.host, {
      reminders: undefined as never,
      missions: undefined as never,
      deckLogFile: join(root, "log.md"),
      buildWatch: service,
    });
    const handler = tools[TOOLS.watchBuild]?.handler;
    if (!handler) throw new Error("no watch_build");
    return { rig, projectDir, call: async () => String(await handler({ project: "Orbit" })) };
  }

  it("opens a project-relative file from the project directory; the sentence is unchanged", async () => {
    const t = await lastBuildTool({
      file: "Source/Orbit/Foo.cpp",
      line: 12,
      message: "use of undeclared identifier 'Bar'.",
    });
    expect(await t.call()).toBe(
      "Watching the Orbit build. The last build failed: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'Bar'.",
    );
    expect(t.rig.noted).toHaveLength(1);
    expect(t.rig.noted[0]?.[0]).toMatchObject({
      source: "build",
      file: "Source/Orbit/Foo.cpp",
      line: 12,
      root: t.projectDir,
      openPath: join(t.projectDir, "Source", "Orbit", "Foo.cpp"),
    });
  });

  it("leaves openPath out for a bare name, a climbing path, or no file", async () => {
    for (const file of ["Foo.cpp", "../../etc/passwd", undefined]) {
      const t = await lastBuildTool({
        ...(file ? { file, line: 3 } : {}),
        message: "bad thing",
      });
      await t.call();
      const item = t.rig.noted[0]?.[0];
      expect(item?.text).toBe("bad thing");
      expect(item?.openPath).toBeUndefined();
    }
  });

  it("notes nothing for a passed build", async () => {
    const t = await lastBuildTool(undefined, "passed");
    await t.call();
    expect(t.rig.noted).toEqual([]);
  });
});
