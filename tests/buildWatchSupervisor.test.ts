import { randomBytes } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { AttentionItem, BuildLineage } from "../src/core/attention.ts";
import {
  BuildWatchSupervisor,
  type BuildWatchSupervisorDeps,
} from "../src/core/buildWatchSupervisor.ts";
import type { TellMoment } from "../src/core/buildWatchPolicy.ts";
import {
  CommitmentLedger,
  type CommitmentSubject,
  type WatchNotificationDeliveryRecord,
} from "../src/core/commitments.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { ShipEvent } from "../src/core/initiative.ts";
import type { SetNextDecisionInput, UpsertInboxTaskInput } from "../src/core/missionInbox.ts";
import { errorSignature } from "../src/core/stories.ts";
import { StoriesStore } from "../src/core/storiesStore.ts";
import { StoryOffers, type Stories } from "../src/core/storyOffers.ts";
import type * as UbtLogModule from "../src/core/ubtLog.ts";
import { parseUnrealBuildLog, type UnrealWatchedBuildEvent } from "../src/core/unrealBuildWatch.ts";
import type { DetailItem } from "../src/shared/ipc.ts";

// Runs just before UnrealBuildTool's log is read, after it was found changed: a test can delete
// the log there, or make the read fail.
const ubtHooks = vi.hoisted(() => ({
  beforeRead: null as null | ((path: string) => Promise<void>),
}));
vi.mock("../src/core/ubtLog.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof UbtLogModule>();
  return {
    ...actual,
    readUbtLogFile: async (path: string) => {
      const hook = ubtHooks.beforeRead;
      if (hook) await hook(path);
      return actual.readUbtLogFile(path);
    },
  };
});

const T0 = Date.parse("2026-12-11T09:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

const roots: string[] = [];
const running: BuildWatchSupervisor[] = [];

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-build-watch-"));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  ubtHooks.beforeRead = null;
  for (const sup of running.splice(0)) await sup.stop();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeProject(
  root: string,
  name: string,
  options: { logs?: boolean; branch?: string; git?: boolean } = {},
): Promise<CommitmentSubject> {
  const projectDir = join(root, "Unreal Projects", name);
  await mkdir(projectDir, { recursive: true });
  const projectPath = join(projectDir, `${name}.uproject`);
  await writeFile(projectPath, "{}\n");
  const logsDir = join(projectDir, "Saved", "Logs");
  if (options.logs !== false) await mkdir(logsDir, { recursive: true });
  if (options.git === false) return { projectName: name, projectPath, projectDir, logsDir };
  await mkdir(join(projectDir, ".git"), { recursive: true });
  await writeFile(
    join(projectDir, ".git", "HEAD"),
    `ref: refs/heads/${options.branch ?? "main"}\n`,
  );
  return { projectName: name, projectPath, projectDir, logsDir };
}

interface FakeEditor {
  projectPath: string;
  onBuild: (event: UnrealWatchedBuildEvent) => void;
  stopped: boolean;
  /** Builds the watcher has not found yet: its `checkNow()` delivers them. */
  unread: UnrealWatchedBuildEvent[];
}

interface Harness {
  root: string;
  ledgerFile: string;
  ubtLog: string;
  ledger: CommitmentLedger;
  sup: BuildWatchSupervisor;
  time: { now: number };
  attention: { moment: TellMoment };
  raise: Mock<(event: ShipEvent) => boolean>;
  holdInDigest: Mock<(item: AttentionItem) => void>;
  noteBuildResult: Mock<(lineage: BuildLineage, id: string) => void>;
  upsertTask: Mock<(input: UpsertInboxTaskInput) => Promise<unknown>>;
  setNextDecision: Mock<(input: SetNextDecisionInput) => Promise<unknown>>;
  clearTaskDecision: Mock<(taskId: string) => Promise<unknown>>;
  publishInbox: Mock<() => void>;
  editors: FakeEditor[];
  deliver(subject: CommitmentSubject, event: UnrealWatchedBuildEvent): void;
}

async function harness(
  options: {
    root?: string;
    ledgerFile?: string;
    now?: number;
    ubtFolder?: boolean;
    ubtApproved?: boolean;
    moment?: TellMoment;
    deps?: Partial<BuildWatchSupervisorDeps>;
  } = {},
): Promise<Harness> {
  const root = options.root ?? (await tempRoot());
  const ledgerFile = options.ledgerFile ?? join(root, "data", "commitments.json");
  const ubtDir = join(root, "ubt");
  if (options.ubtFolder !== false) await mkdir(ubtDir, { recursive: true });
  const ubtLog = join(ubtDir, "Log.txt");
  const time = { now: options.now ?? T0 };
  const attention = { moment: options.moment ?? "free" };
  const ledger = new CommitmentLedger({ file: ledgerFile, now: () => new Date(time.now) });
  if (options.ubtApproved) await ledger.approveUbtLog();
  const editors: FakeEditor[] = [];
  const raise = vi.fn<(event: ShipEvent) => boolean>(() => true);
  const holdInDigest = vi.fn<(item: AttentionItem) => void>();
  const noteBuildResult = vi.fn<(lineage: BuildLineage, id: string) => void>();
  const upsertTask = vi.fn<(input: UpsertInboxTaskInput) => Promise<unknown>>(async () => ({}));
  const setNextDecision = vi.fn<(input: SetNextDecisionInput) => Promise<unknown>>(
    async () => ({}),
  );
  const clearTaskDecision = vi.fn<(taskId: string) => Promise<unknown>>(async () => true);
  const publishInbox = vi.fn<() => void>();
  const sup = new BuildWatchSupervisor({
    ledger,
    raise,
    holdInDigest,
    noteBuildResult,
    moment: () => attention.moment,
    inbox: { upsertTask, setNextDecision, clearTaskDecision },
    publishInbox,
    ubtLogPaths: () => [ubtLog],
    watchEditorLogs: async (projectPath, onBuild) => {
      const editor: FakeEditor = { projectPath, onBuild, stopped: false, unread: [] };
      editors.push(editor);
      return {
        stop: () => {
          editor.stopped = true;
        },
        checkNow: async () => {
          const found = editor.unread.splice(0);
          for (const event of found) editor.onBuild(event);
          return found;
        },
      };
    },
    now: () => time.now,
    graceMs: 50,
    tickMs: 60_000,
    pollIntervalMs: 60_000,
    ...options.deps,
  });
  running.push(sup);
  return {
    root,
    ledgerFile,
    ubtLog,
    ledger,
    sup,
    time,
    attention,
    raise,
    holdInDigest,
    noteBuildResult,
    upsertTask,
    setNextDecision,
    clearTaskDecision,
    publishInbox,
    editors,
    deliver(subject, event) {
      const editor = editors.findLast((e) => e.projectPath === subject.projectPath && !e.stopped);
      if (!editor) throw new Error(`no editor watcher for ${subject.projectName}`);
      editor.onBuild(event);
    },
  };
}

/**
 * An editor build log: the header line carries the editor's timestamp, as real ones do. The
 * error is worded as clang words it, or (`msvc`) as Visual Studio's compiler does.
 */
function editorLog(
  stamp: string,
  outcome: "failed" | "passed",
  projectDir: string,
  compiler: "clang" | "msvc" = "clang",
): string {
  const prefix = (s: string): string => `[2026.12.11-${s}:000][  0]LogLiveCoding: Display: `;
  const error =
    compiler === "msvc"
      ? `${projectDir}/Source/Orbit/Foo.cpp(12): error C2065: 'Bar': undeclared identifier`
      : `${projectDir}/Source/Orbit/Foo.cpp:12:5: error: use of undeclared identifier 'Bar'`;
  return [
    `${prefix(stamp)}Starting Live Coding compile.`,
    ...(outcome === "failed"
      ? [`${prefix(stamp)}${error}`, `${prefix(stamp)}Live coding failed`]
      : [`${prefix(stamp)}Live coding succeeded`]),
  ].join("\n");
}

async function setMtime(path: string, ms: number): Promise<void> {
  await utimes(path, new Date(ms), new Date(ms));
}

/** Writes an editor log with the given mtime and makes the event the editor watcher would. */
async function editorEvent(
  subject: CommitmentSubject,
  fileName: string,
  text: string,
  mtimeMs: number,
): Promise<UnrealWatchedBuildEvent> {
  const logFile = join(subject.logsDir, fileName);
  await writeFile(logFile, text);
  await setMtime(logFile, mtimeMs);
  return {
    project: { ...subject, source: "explicit" },
    logFile,
    parseResult: parseUnrealBuildLog(text, { projectDir: subject.projectDir }),
  };
}

/** A UnrealBuildTool log shaped like a Rider build on Windows, naming `projectPath`. */
function ubtLines(
  projectPath: string,
  run: { started: string; outcome: "failed" | "passed"; target?: string },
): string[] {
  const target = run.target ?? "OrbitEditor";
  const projectDir = dirname(projectPath);
  return [
    `Log started at 12/11/2026 09:05:00 (${run.started})`,
    `Command line: /opt/UE/Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll ${target} Linux Development -Project="${projectPath}" -WaitMutex -FromMsBuild`,
    `Building UnrealEditor - ${target} - Linux - Development`,
    "[1/2] Compile [x64] Foo.cpp",
    ...(run.outcome === "failed"
      ? [
          `${projectDir}/Source/Orbit/Foo.cpp(12): error C2065: 'Bar': undeclared identifier`,
          "Result: Failed (OtherCompilationError)",
        ]
      : ["Result: Succeeded"]),
    "Total execution time: 12.31 seconds",
  ];
}

/** Replaces UnrealBuildTool's log in one step, as a new run does, with the given mtime. */
async function writeUbtLog(path: string, lines: string[], mtimeMs: number): Promise<void> {
  const staged = `${path}.staged`;
  await writeFile(staged, `${lines.join("\n")}\n`);
  await setMtime(staged, mtimeMs);
  await rename(staged, path);
}

async function startWatching(
  h: Harness,
  subject: CommitmentSubject,
  given: { endsAt?: Date; until?: string } | Date = {},
): Promise<string> {
  // A bare Date is the end the older tests give.
  const { endsAt, until } = given instanceof Date ? { endsAt: given, until: undefined } : given;
  const outcome = await h.sup.watch({
    subject,
    ...(endsAt ? { endsAt } : {}),
    ...(until === undefined ? {} : { until }),
  });
  if (!outcome.ok) throw new Error(`watch refused: ${outcome.message}`);
  return outcome.commitment.id;
}

describe("BuildWatchSupervisor", () => {
  it("gives the approved roots as the ledger holds them, a copy each time", async () => {
    const h = await harness();
    expect(h.sup.approvedRoots()).toEqual([]);
    await h.ledger.approveRoot("/w/projects");
    const roots = h.sup.approvedRoots();
    expect(roots).toEqual(["/w/projects"]);
    roots.length = 0;
    expect(h.sup.approvedRoots()).toEqual(["/w/projects"]);
  });

  it("stays quiet when a retry fixes the build", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    const failed = await editorEvent(
      orbit,
      "Orbit.log",
      editorLog("09.00.10", "failed", orbit.projectDir),
      T0 + 10,
    );
    const fixed = await editorEvent(
      orbit,
      "Orbit_2.log",
      editorLog("09.00.20", "passed", orbit.projectDir),
      T0 + 20,
    );

    h.deliver(orbit, failed);
    h.deliver(orbit, fixed);
    h.time.now = T0 + 1_000;
    await h.sup.tick();

    expect(h.raise).not.toHaveBeenCalled();
    expect(h.holdInDigest).toHaveBeenCalledTimes(1);
    const [line] = h.holdInDigest.mock.calls[0] ?? [];
    expect(line).toMatchObject({
      kind: "mission",
      urgency: "digestible",
      text: "Orbit: a failed build on main was fixed by a later run.",
      plain: "Orbit: a failed build on main was fixed by a later run.",
      buildLineage: { branch: "main", target: "OrbitEditor", outcome: "passed", label: "Orbit" },
    });
    // The quiet line carries the id its result was noted under, so the digest can settle it.
    expect(line?.id).toBe(h.noteBuildResult.mock.calls[1]?.[1]);
    expect(line?.id).toMatch(new RegExp(`^watch:${id}:[0-9a-f]{12}:${T0 + 20}$`));
    const watch = h.ledger.get(id);
    expect(watch?.history.map((r) => r.outcome)).toEqual(["failed", "passed"]);
    expect(watch?.status).toBe("watching");
  });

  describe("a standing failure while away from the desk", () => {
    async function failAway(phone?: BuildWatchSupervisorDeps["phone"]) {
      const h = await harness({ moment: "away", ...(phone ? { deps: { phone } } : {}) });
      const orbit = await makeProject(h.root, "Orbit");
      await h.sup.start();
      await startWatching(h, orbit);
      h.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit.log",
          editorLog("09.00.10", "failed", orbit.projectDir),
          T0 + 10,
        ),
      );
      h.time.now = T0 + 1_000;
      await h.sup.tick();
      return h;
    }

    it("sends a standing failure to the phone while you are away, and puts it in the digest", async () => {
      const alert = vi.fn<(a: { title: string; body: string }) => boolean>(() => true);
      const h = await failAway({ reachable: () => true, alert });
      expect(alert).toHaveBeenCalledTimes(1);
      const sent = alert.mock.calls[0]?.[0];
      expect(sent?.title).toMatch(/Orbit build failed/);
      expect(sent?.body).toMatch(/use of undeclared identifier/);
      expect(sent?.body.length).toBeLessThanOrEqual(500);
      const digest = h.holdInDigest.mock.calls.map((c) => c[0]);
      expect(digest.some((i) => /sent it to your phone/.test(i.text))).toBe(true);
      // The digest goes to the brain: no compiler text in it, and no outside-text claim to make.
      for (const item of digest) {
        expect(item.text).not.toMatch(/undeclared|Foo\.cpp|Bar/);
        expect(item.plain).not.toMatch(/undeclared|Foo\.cpp|Bar/);
      }
      expect(
        digest.some((i) => /^The Orbit build failed on main at \d\d:\d\d\. I sent it/.test(i.text)),
      ).toBe(true);
      expect(h.raise).not.toHaveBeenCalled();
      expect(h.setNextDecision).toHaveBeenCalledTimes(1);

      h.attention.moment = "free";
      await h.sup.tick();
      expect(h.raise).not.toHaveBeenCalled();
      expect(alert).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        "throws",
        () =>
          vi.fn(() => {
            throw new Error("station down");
          }),
      ],
      ["returns false", () => vi.fn(() => false)],
    ])("when the alert %s, the digest does not claim a send", async (_name, make) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const h = await failAway({ reachable: () => true, alert: make() });
      const digest = h.holdInDigest.mock.calls.map((c) => c[0].text);
      expect(digest.some((text) => /undeclared|Foo\.cpp|Bar/.test(text))).toBe(false);
      expect(
        digest.some((text) =>
          /^The Orbit build failed on main at \d\d:\d\d; the error is on its Mission Inbox item\.$/.test(
            text,
          ),
        ),
      ).toBe(true);
      expect(digest.some((text) => /sent it to your phone/.test(text))).toBe(false);
      expect(h.setNextDecision).toHaveBeenCalledTimes(1);
      expect(h.raise).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("with no reachable phone, a failure while away waits for your return", async () => {
      const alert = vi.fn<(a: { title: string; body: string }) => boolean>(() => true);
      const h = await failAway({ reachable: () => false, alert });
      expect(alert).not.toHaveBeenCalled();
      expect(h.raise).not.toHaveBeenCalled();
      h.attention.moment = "free";
      await h.sup.tick();
      expect(h.raise).toHaveBeenCalledTimes(1);
    });

    it("with no phone dep at all, a failure while away waits for your return", async () => {
      const h = await failAway();
      expect(h.raise).not.toHaveBeenCalled();
      h.attention.moment = "free";
      await h.sup.tick();
      expect(h.raise).toHaveBeenCalledTimes(1);
    });
  });

  it("tells a standing failure once, at a good moment", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );

    h.attention.moment = "busy";
    h.time.now = T0 + 1_000;
    await h.sup.tick();
    expect(h.raise).not.toHaveBeenCalled();
    expect(h.ledger.get(id)?.status).toBe("needs_you");
    expect(h.upsertTask).toHaveBeenLastCalledWith(
      expect.objectContaining({ taskId: `watch:${id}`, status: "waiting_decision" }),
    );

    h.attention.moment = "free";
    await h.sup.tick();
    await h.sup.tick();
    expect(h.raise).toHaveBeenCalledTimes(1);
    const [told] = h.raise.mock.calls[0] ?? [];
    const text =
      "The Orbit build failed on main: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'Bar'.";
    expect(told).toMatchObject({
      kind: "mission",
      urgency: "timely",
      requested: true,
      // The compiler's words quote the project's source: text from outside.
      outsideText: true,
      text,
      plain: text,
      buildLineage: {
        workspace: orbit.projectDir,
        branch: "main",
        target: "OrbitEditor",
        outcome: "failed",
        sequence: T0 + 10,
        label: "Orbit",
      },
    });
    expect(told?.key).toMatch(new RegExp(`^watch:${id}:`));
    expect(h.setNextDecision).toHaveBeenCalledTimes(1);
    expect(h.setNextDecision).toHaveBeenCalledWith({
      taskId: `watch:${id}`,
      kind: "review",
      prompt: text,
      options: ["Got it", "Stop"],
      makeActionable: false,
    });
    // None of the watch's own updates makes it the task "stop" or "undo that" means.
    for (const [input] of h.upsertTask.mock.calls) expect(input.makeActionable).toBe(false);
    expect(h.ledger.get(id)?.told).toMatchObject({ run: told?.buildLineage?.run });
  });

  describe("a card the phone can answer", () => {
    const keyLog = (dir: string): string =>
      editorLog("09.00.10", "failed", dir).replace(
        "use of undeclared identifier 'Bar'",
        "signing key missing",
      );

    async function failWith(projectName: string, phoneCanAnswer: (p: string) => boolean) {
      const h = await harness({ deps: { phoneCanAnswer } });
      const project = await makeProject(h.root, projectName);
      await h.sup.start();
      await startWatching(h, project);
      h.deliver(
        project,
        await editorEvent(project, "Orbit.log", keyLog(project.projectDir), T0 + 10),
      );
      h.time.now = T0 + 1_000;
      await h.sup.tick();
      return h;
    }

    it("a failure whose text the Station keeps to the PC still gets a card the phone can answer", async () => {
      const h = await failWith("Orbit", (p) => !/key/i.test(p));
      expect(h.setNextDecision).toHaveBeenCalledTimes(1);
      const prompt = h.setNextDecision.mock.calls[0]?.[0].prompt ?? "";
      expect(prompt).toMatch(/is failing/);
      expect(prompt).not.toMatch(/key/i);
      expect(prompt).toBe("The Orbit build is failing. The error is in the watch's details.");
      const summaries = h.upsertTask.mock.calls.map((c) => c[0].summary ?? "");
      expect(summaries.some((text) => /signing key missing/.test(text))).toBe(true);
    });

    it("drops the project name when the name itself is what the phone cannot answer", async () => {
      const h = await failWith("Recovery Tool", (p) => !/recovery|key/i.test(p));
      expect(h.setNextDecision.mock.calls[0]?.[0].prompt).toBe(
        "The build is failing. The error is in the watch's details.",
      );
    });

    it("leaves the prompt as it is when the phone can answer it", async () => {
      const h = await failWith("Orbit", () => true);
      expect(h.setNextDecision.mock.calls[0]?.[0].prompt).toMatch(/signing key missing/);
    });
  });

  it("never tells a failure fixed while you were busy", async () => {
    const h = await harness({ moment: "busy" });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    h.time.now = T0 + 1_000;
    await h.sup.tick();
    expect(h.ledger.get(id)?.status).toBe("needs_you");

    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit_2.log",
        editorLog("09.00.40", "passed", orbit.projectDir),
        T0 + 2_000,
      ),
    );
    h.time.now = T0 + 3_000;
    await h.sup.tick();
    h.attention.moment = "free";
    await h.sup.tick();

    expect(h.raise).not.toHaveBeenCalled();
    expect(h.ledger.get(id)?.status).toBe("watching");
    expect(h.holdInDigest.mock.calls.map(([item]) => item.text)).toEqual([
      "Orbit: a failed build on main was fixed by a later run.",
    ]);
  });

  it("reads a Rider build from UnrealBuildTool's log", async () => {
    const h = await harness({ ubtApproved: true, deps: { pollIntervalMs: 20 } });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);

    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:05:00Z", outcome: "failed" }),
      T0 + 5_000,
    );
    // The poller finds it on its own.
    await vi.waitFor(() => expect(h.noteBuildResult).toHaveBeenCalledTimes(1));
    // UnrealBuildTool writes a last line after the result: the log changed, but it is the same
    // run, so reading it again is no result.
    await appendFile(h.ubtLog, "Timeline: 12.31 seconds\n");
    await h.sup.tick();
    expect(h.noteBuildResult).toHaveBeenCalledTimes(1);

    const [lineage, noteId] = h.noteBuildResult.mock.calls[0] ?? [];
    expect(lineage).toMatchObject({
      workspace: orbit.projectDir,
      branch: "main",
      target: "OrbitEditor",
      outcome: "failed",
      sequence: T0 + 5_000,
      label: "Orbit",
    });
    expect(noteId).toBe(`watch:${id}:${lineage?.run}:${T0 + 5_000}`);
    const watch = h.ledger.get(id);
    expect(watch?.history).toHaveLength(1);
    expect(watch?.history[0]).toMatchObject({
      at: new Date(T0 + 5_000).toISOString(),
      outcome: "failed",
      branch: "main",
      source: "ubt",
      firstError: {
        file: "Source/Orbit/Foo.cpp",
        line: 12,
        message: "'Bar': undeclared identifier",
      },
    });
  });

  it("ignores and never stores another project's build", async () => {
    const h = await harness({ ubtApproved: true });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);

    await writeUbtLog(
      h.ubtLog,
      ubtLines("/other/Nova/Nova.uproject", {
        started: "2026-12-11T09:05:00Z",
        outcome: "failed",
        target: "NovaEditor",
      }),
      T0 + 5_000,
    );
    h.time.now = T0 + 1_000;
    await h.sup.tick();

    expect(h.noteBuildResult).not.toHaveBeenCalled();
    expect(h.holdInDigest).not.toHaveBeenCalled();
    expect(h.raise).not.toHaveBeenCalled();
    expect(h.ledger.get(id)?.history).toEqual([]);
    await h.ledger.flush();
    expect(await readFile(h.ledgerFile, "utf8")).not.toContain("Nova");
    expect(JSON.stringify(h.upsertTask.mock.calls)).not.toContain("Nova");
  });

  it("reads an editor build through the real log watcher by default", async () => {
    const h = await harness({ deps: { watchEditorLogs: undefined, pollIntervalMs: 20 } });
    const orbit = await makeProject(h.root, "Orbit");
    // A log as old as the checkout of the branch is taken for one of the branch before.
    const minuteAgo = new Date(Date.now() - 60_000);
    await utimes(join(orbit.projectDir, ".git", "HEAD"), minuteAgo, minuteAgo);
    await h.sup.start();
    const id = await startWatching(h, orbit);

    await writeFile(
      join(orbit.logsDir, "Orbit.log"),
      editorLog("09.00.10", "failed", orbit.projectDir),
    );
    await vi.waitFor(() => expect(h.noteBuildResult).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(h.ledger.get(id)?.history[0]).toMatchObject({ outcome: "failed", source: "editor" });
  });

  it("a log renamed on editor restart is the same run", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    const text = editorLog("09.00.10", "failed", orbit.projectDir);
    const first = await editorEvent(orbit, "Orbit.log", text, T0 + 10);
    const renamed = await editorEvent(orbit, "Orbit-backup-2026.12.11-09.01.00.log", text, T0 + 30);

    h.deliver(orbit, first);
    h.deliver(orbit, renamed);
    await h.sup.tick();

    expect(h.ledger.get(id)?.history).toHaveLength(1);
    expect(h.noteBuildResult).toHaveBeenCalledTimes(1);
  });

  it("a header line with no timestamp does not make a later build look already seen", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    // Without the editor's timestamp prefix, the header is the same text on every compile.
    const header = "LogLiveCoding: Display: Starting Live Coding compile.";
    const failed = [
      header,
      `LogLiveCoding: Display: ${orbit.projectDir}/Source/Orbit/Foo.cpp:12:5: error: use of undeclared identifier 'Bar'`,
      "LogLiveCoding: Display: Live coding failed",
    ].join("\n");
    const passed = `${failed}\n${header}\nLogLiveCoding: Display: Live coding succeeded`;

    const first = await editorEvent(orbit, "Orbit.log", failed, T0 + 10);
    expect(first.parseResult.segmentHeaderLine).toBe(header);
    h.deliver(orbit, first);
    await h.sup.tick();
    // The next compile is appended to the same log.
    const second = await editorEvent(orbit, "Orbit.log", passed, T0 + 20);
    expect(second.parseResult.segmentHeaderLine).toBe(header);
    h.deliver(orbit, second);
    await h.sup.tick();

    const history = h.ledger.get(id)?.history ?? [];
    expect(history.map((r) => r.outcome)).toEqual(["failed", "passed"]);
    // The pass carries the chain the failure opened, keyed by the log's mtime and a counter.
    expect(history.map((r) => r.run)).toEqual([`editor:${T0 + 10}:1`, `editor:${T0 + 10}:1`]);

    // The same log seen again is the same build; another compile with word-for-word the same
    // lines, appended below it, is a new one.
    h.deliver(orbit, second);
    const passedAgain = `${passed}\n${header}\nLogLiveCoding: Display: Live coding succeeded`;
    const third = await editorEvent(orbit, "Orbit.log", passedAgain, T0 + 30);
    expect(third.parseResult.buildSegmentHash).toBe(second.parseResult.buildSegmentHash);
    h.deliver(orbit, third);
    await h.sup.tick();
    expect(h.ledger.get(id)?.history.map((r) => r.outcome)).toEqual(["failed", "passed", "passed"]);
  });

  it("tells editor builds with no header line apart by their content", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    // No start marker and a blank first line: the segment has no header to key on.
    const oneRun = `\n${orbit.projectDir}/Source/Orbit/Foo.cpp:12:5: error: one\nResult: Failed`;
    const otherRun = `\n${orbit.projectDir}/Source/Orbit/Foo.cpp:20:1: error: two\nResult: Failed`;
    const a = await editorEvent(orbit, "Orbit.log", oneRun, T0 + 10);
    const aAgain = await editorEvent(orbit, "Orbit-backup.log", oneRun, T0 + 20);
    const b = await editorEvent(orbit, "Orbit_2.log", otherRun, T0 + 30);
    expect(a.parseResult.segmentHeaderLine).toBe("");

    h.deliver(orbit, a);
    h.deliver(orbit, aAgain);
    h.deliver(orbit, b);
    await h.sup.tick();

    const history = h.ledger.get(id)?.history ?? [];
    expect(history.map((r) => r.firstError?.message)).toEqual(["one", "two"]);
    // The first run opened the chain; its key is the log's mtime and a counter.
    expect(history[0]?.run).toBe(`editor:${T0 + 10}:1`);
  });

  it("refuses honestly when there is nothing to read", async () => {
    const message =
      "I can't watch the Orbit build: I can't find its logs or UnrealBuildTool's log.";
    const h = await harness({ ubtFolder: false, ubtApproved: true });
    const orbit = await makeProject(h.root, "Orbit", { logs: false });
    await h.sup.start();

    expect(await h.sup.watch({ subject: orbit })).toEqual({
      ok: false,
      reason: "no_source",
      message,
    });
    expect(h.ledger.list()).toEqual([]);
    expect(h.editors).toEqual([]);
    expect(h.upsertTask).not.toHaveBeenCalled();
    await h.ledger.flush();
    expect(JSON.parse(await readFile(h.ledgerFile, "utf8"))).toMatchObject({ commitments: [] });

    // UnrealBuildTool's folder is there but reading it was never approved: she won't read it,
    // so she must not claim it.
    const unapproved = await harness({ ubtFolder: true, ubtApproved: false });
    const comet = await makeProject(unapproved.root, "Orbit", { logs: false });
    await unapproved.sup.start();
    expect(await unapproved.sup.watch({ subject: comet })).toEqual({
      ok: false,
      reason: "no_source",
      message,
    });
    expect(unapproved.ledger.list()).toEqual([]);
  });

  it("confirms which builds she will see, and the last build", async () => {
    const h = await harness({ ubtApproved: true });
    const orbit = await makeProject(h.root, "Orbit");
    // An older Rider build of Orbit, then a failed editor build two minutes ago.
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T08:00:00Z", outcome: "passed" }),
      T0 - HOUR,
    );
    await editorEvent(
      orbit,
      "Orbit.log",
      editorLog("08.58.00", "failed", orbit.projectDir),
      T0 - 2 * MINUTE,
    );
    await h.sup.start();

    const endsAt = T0 + 3 * HOUR;
    const outcome = await h.sup.watch({ subject: orbit, endsAt: new Date(endsAt) });
    expect(outcome).toMatchObject({
      ok: true,
      updated: false,
      sources: ["editor", "ubt"],
      editorOpen: true,
      branch: "main",
      promise: `Watching the Orbit build on main: builds from Rider or Visual Studio, and from the editor while it's open. It ends by itself at ${clock(endsAt)}.`,
      lastBuild: {
        at: new Date(T0 - 2 * MINUTE).toISOString(),
        outcome: "failed",
        branch: "main",
        source: "editor",
        firstError: { file: "Source/Orbit/Foo.cpp", line: 12 },
      },
    });
    if (!outcome.ok) return;
    const id = outcome.commitment.id;
    expect(outcome.commitment.promise).toBe(outcome.promise);
    expect(h.upsertTask).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: `watch:${id}`,
        title: "Watching the Orbit build",
        source: "mission",
        status: "running",
      }),
    );
    expect(h.publishInbox).toHaveBeenCalled();

    // The Rider build already in the log when the watch began is not news, even when a last
    // line is written to it afterwards.
    await h.sup.tick();
    await appendFile(h.ubtLog, "Timeline: 68.74 seconds\n");
    await h.sup.tick();
    expect(h.noteBuildResult).not.toHaveBeenCalled();

    // Asking again updates the same watch: no second editor watcher, the same inbox item.
    const again = await h.sup.watch({ subject: orbit });
    expect(again).toMatchObject({ ok: true, updated: true, commitment: { id } });
    expect(h.editors).toHaveLength(1);
    expect(new Set(h.upsertTask.mock.calls.map(([input]) => input.taskId))).toEqual(
      new Set([`watch:${id}`]),
    );
  });

  it("names only the sources it has", async () => {
    const editorOnly = await harness({ ubtApproved: false });
    const orbit = await makeProject(editorOnly.root, "Orbit");
    await editorOnly.sup.start();
    const endsAt = T0 + 2 * HOUR;
    expect(await editorOnly.sup.watch({ subject: orbit, endsAt: new Date(endsAt) })).toMatchObject({
      ok: true,
      sources: ["editor"],
      editorOpen: false,
      promise: `Watching the Orbit build on main: builds from the editor while it's open. It ends by itself at ${clock(endsAt)}.`,
    });

    const ubtOnly = await harness({ ubtApproved: true });
    const comet = await makeProject(ubtOnly.root, "Comet", { logs: false, branch: "release" });
    await ubtOnly.sup.start();
    const outcome = await ubtOnly.sup.watch({ subject: comet, endsAt: new Date(endsAt) });
    expect(outcome).toMatchObject({
      ok: true,
      sources: ["ubt"],
      editorOpen: false,
      branch: "release",
      promise: `Watching the Comet build on release: builds from Rider or Visual Studio. It ends by itself at ${clock(endsAt)}.`,
    });
    expect(outcome).not.toHaveProperty("lastBuild");
  });

  it('a watch given "until 18:00" ends at 18:00 with the end line, told when free', async () => {
    const at17 = new Date(2026, 11, 11, 17, 0).getTime();
    const h = await harness({ now: at17, moment: "free" });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit, { until: "18:00" });
    const watch = h.ledger.get(id);
    expect(watch?.endsAt).toBe(new Date(2026, 11, 11, 18, 0).toISOString());
    expect(watch?.deadline).toBe(watch?.endsAt);
    expect(watch?.promise).toMatch(/I'll watch until 18:00\.$/);
    expect(h.sup.describe()).toBe(
      "I'm watching the Orbit build on main until 18:00 (your deadline).",
    );
    expect(h.sup.list()[0]?.deadline).toBe(watch?.endsAt);

    h.time.now = new Date(2026, 11, 11, 18, 5).getTime();
    await h.sup.tick();

    expect(h.raise).toHaveBeenCalledTimes(1);
    expect(h.raise.mock.calls[0]?.[0].text).toMatch(/stopped watching/);
    expect(h.ledger.get(id)).toMatchObject({ status: "ended", endReason: "deadline" });
  });

  it("a failure 10 minutes before the deadline is told without waiting for the next tick", async () => {
    const at17 = new Date(2026, 11, 11, 17, 0).getTime();
    const h = await harness({ now: at17 });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    await startWatching(h, orbit, { until: "18:00" });
    h.time.now = new Date(2026, 11, 11, 17, 50).getTime();
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        h.time.now,
      ),
    );
    await vi.waitFor(() => expect(h.raise).toHaveBeenCalledTimes(1));
    expect(h.raise.mock.calls[0]?.[0].text).toMatch(/failed/);
  });

  describe("a failure in the last 15 minutes of a deadline", () => {
    async function failInWindow(
      moment: TellMoment,
      showNotice?: Mock<(text: string) => void>,
      phone?: BuildWatchSupervisorDeps["phone"],
    ) {
      const at17 = new Date(2026, 11, 11, 17, 0).getTime();
      const h = await harness({
        now: at17,
        moment,
        ...(showNotice || phone
          ? { deps: { ...(showNotice ? { showNotice } : {}), ...(phone ? { phone } : {}) } }
          : {}),
      });
      const orbit = await makeProject(h.root, "Orbit");
      await h.sup.start();
      await startWatching(h, orbit, { until: "18:00" });
      h.time.now = new Date(2026, 11, 11, 17, 50).getTime();
      h.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit.log",
          editorLog("09.00.10", "failed", orbit.projectDir),
          h.time.now,
        ),
      );
      return h;
    }

    it("in a game is an overlay notice, not voice", async () => {
      const showNotice = vi.fn<(text: string) => void>();
      const h = await failInWindow("game", showNotice);
      await vi.waitFor(() => expect(showNotice).toHaveBeenCalledTimes(1));
      expect(showNotice.mock.calls[0]?.[0]).toMatch(/Orbit.*failed|failed.*Orbit/s);
      expect(h.raise).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(h.setNextDecision).toHaveBeenCalledTimes(1));
    });

    it("in a game with no notice to show is raised instead", async () => {
      const h = await failInWindow("game");
      await vi.waitFor(() => expect(h.raise).toHaveBeenCalledTimes(1));
    });

    it("while away with no reachable phone waits for your return, with no voice and no notice", async () => {
      const showNotice = vi.fn<(text: string) => void>();
      const alert = vi.fn<(a: { title: string; body: string }) => boolean>(() => true);
      const h = await failInWindow("away", showNotice, { reachable: () => false, alert });
      await h.sup.tick();
      await h.sup.tick();
      expect(h.raise).not.toHaveBeenCalled();
      expect(showNotice).not.toHaveBeenCalled();
      expect(alert).not.toHaveBeenCalled();
      h.attention.moment = "free";
      await h.sup.tick();
      await vi.waitFor(() => expect(h.raise).toHaveBeenCalledTimes(1));
    });

    it("while free is raised, and shows no notice", async () => {
      const showNotice = vi.fn<(text: string) => void>();
      const h = await failInWindow("free", showNotice);
      await vi.waitFor(() => expect(h.raise).toHaveBeenCalledTimes(1));
      expect(showNotice).not.toHaveBeenCalled();
    });
  });

  it("renders a deadline's end fresh after midnight, not as the stored 'tomorrow'", async () => {
    const at23 = new Date(2026, 11, 11, 23, 0).getTime();
    const h = await harness({ now: at23 });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit, { until: "6" });
    expect(h.ledger.get(id)?.promise).toMatch(/I'll watch until 06:00 tomorrow\.$/);
    expect(h.upsertTask.mock.calls.at(-1)?.[0].summary).toMatch(/until 06:00 tomorrow\.$/);

    // The same watch, listed after midnight: 06:00 is today now.
    h.time.now = new Date(2026, 11, 12, 1, 0).getTime();
    expect(h.sup.list()[0]?.promise).toMatch(/I'll watch until 06:00\.$/);
    expect(h.sup.list()[0]?.promise).not.toMatch(/tomorrow/);
    await h.sup.tick();
    expect(h.upsertTask.mock.calls.at(-1)?.[0].summary).toMatch(/until 06:00\.$/);
    expect(h.upsertTask.mock.calls.at(-1)?.[0].summary).not.toMatch(/tomorrow/);
  });

  it("an ended watch keeps the words it was given, even after midnight", async () => {
    const at23 = new Date(2026, 11, 11, 23, 0).getTime();
    const h = await harness({ now: at23 });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit, { until: "6" });
    await h.sup.cancel(id);
    h.time.now = new Date(2026, 11, 12, 1, 0).getTime();
    const [listed] = h.sup.list();
    expect(listed?.status).toBe("ended");
    expect(listed?.promise).toMatch(/I'll watch until 06:00 tomorrow\.$/);
  });

  it("the phone line names no Mission Inbox item when there is no inbox", async () => {
    const alert = vi.fn(() => false);
    const h = await harness({
      moment: "away",
      deps: { phone: { reachable: () => true, alert }, inbox: undefined as never },
    });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    await startWatching(h, orbit);
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    h.time.now = T0 + 1_000;
    await h.sup.tick();
    const digest = h.holdInDigest.mock.calls.map((c) => c[0].text);
    expect(digest.some((t) => /^The Orbit build failed on main at \d\d:\d\d\.$/.test(t))).toBe(
      true,
    );
    expect(digest.some((t) => /Mission Inbox/.test(t))).toBe(false);
  });

  it("refuses an unclear until and records nothing", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();

    const outcome = await h.sup.watch({ subject: orbit, until: "when it feels right" });

    expect(outcome).toMatchObject({ ok: false, reason: "deadline" });
    expect(h.ledger.list()).toEqual([]);
  });

  it("ends a watch whose deadline passed while the daemon was down, in the digest", async () => {
    const root = await tempRoot();
    const at17 = new Date(2026, 11, 11, 17, 0).getTime();
    const before = await harness({ root, now: at17 });
    const orbit = await makeProject(root, "Orbit");
    await before.sup.start();
    const id = await startWatching(before, orbit, { until: "18:00" });
    await before.sup.stop();

    const after = await harness({
      root,
      ledgerFile: before.ledgerFile,
      now: new Date(2026, 11, 11, 19, 0).getTime(),
    });
    await after.sup.start();

    expect(after.holdInDigest).toHaveBeenCalledTimes(1);
    expect(after.holdInDigest.mock.calls[0]?.[0].text).toMatch(/stopped watching/);
    expect(after.raise).not.toHaveBeenCalled();
    expect(after.ledger.get(id)).toMatchObject({ status: "ended", endReason: "deadline" });
  });

  it("resumes after a restart and closes overdue watches", async () => {
    const root = await tempRoot();
    const before = await harness({ root });
    const orbit = await makeProject(root, "Orbit");
    const comet = await makeProject(root, "Comet");
    await before.sup.start();
    const orbitId = await startWatching(before, orbit);
    const cometId = await startWatching(before, comet, new Date(T0 + HOUR));
    await before.sup.stop();

    const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + 2 * HOUR });
    await after.sup.start();

    expect(after.editors.map((e) => e.projectPath)).toEqual([orbit.projectPath]);
    expect(after.holdInDigest).toHaveBeenCalledTimes(1);
    expect(after.holdInDigest.mock.calls[0]?.[0]).toMatchObject({
      id: `watch:${cometId}:end`,
      kind: "mission",
      urgency: "digestible",
      text: "I've stopped watching the Comet build. No build ran while I watched.",
    });
    expect(after.raise).not.toHaveBeenCalled();
    expect(after.ledger.get(cometId)).toMatchObject({ status: "ended", endReason: "lifetime" });
    expect(after.ledger.get(orbitId)?.status).toBe("watching");
    expect(after.upsertTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: `watch:${cometId}`, status: "completed" }),
    );
  });

  it("an overdue watch's end is read out with the digest even when a failure stands", async () => {
    const root = await tempRoot();
    const before = await harness({ root, moment: "busy" });
    const comet = await makeProject(root, "Comet");
    await before.sup.start();
    const id = await startWatching(before, comet, new Date(T0 + HOUR));
    before.deliver(
      comet,
      await editorEvent(
        comet,
        "Comet.log",
        editorLog("09.00.10", "failed", comet.projectDir),
        T0 + 10,
      ),
    );
    before.time.now = T0 + 1_000;
    await before.sup.tick();
    expect(before.ledger.get(id)?.status).toBe("needs_you");
    await before.sup.stop();

    // Back after the watch ran out, at the desk: the end line goes to the digest, not aloud.
    const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + 2 * HOUR });
    await after.sup.start();
    await after.sup.tick();

    expect(after.raise).not.toHaveBeenCalled();
    expect(after.holdInDigest.mock.calls.map(([item]) => [item.id, item.text])).toEqual([
      [
        `watch:${id}:end`,
        `I've stopped watching the Comet build. It was still failing at ${clock(T0 + 10)}.`,
      ],
    ]);
    expect(after.ledger.get(id)).toMatchObject({ status: "ended", endReason: "lifetime" });
  });

  // M3: spec line 268, a failure while she was off is reported in the resume line.
  it("a failure while she was off goes to the digest, never aloud", async () => {
    const root = await tempRoot();
    const before = await harness({ root });
    const orbit = await makeProject(root, "Orbit");
    await before.sup.start();
    const id = await startWatching(before, orbit);
    await before.sup.stop();

    // While she is off, the editor logs a failed build.
    await editorEvent(
      orbit,
      "Orbit.log",
      editorLog("09.30.00", "failed", orbit.projectDir),
      T0 + 30 * MINUTE,
    );
    const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + HOUR });
    await after.sup.start();
    await after.sup.tick();
    after.time.now = T0 + HOUR + 10 * MINUTE;
    await after.sup.tick();

    expect(after.raise).not.toHaveBeenCalled();
    expect(after.holdInDigest.mock.calls.map(([item]) => item.text)).toEqual([
      `The Orbit build failed on main at ${clock(T0 + 30 * MINUTE)}, while I was off.`,
    ]);
    expect(after.holdInDigest.mock.calls[0]?.[0]).toMatchObject({
      urgency: "digestible",
      buildLineage: { outcome: "failed", target: "OrbitEditor", sequence: T0 + 30 * MINUTE },
    });
    expect(after.ledger.get(id)).toMatchObject({ status: "watching" });
    expect(after.ledger.get(id)?.history.map((r) => r.outcome)).toEqual(["failed"]);

    // The editor watcher finding the same build later is no second result; a fix is quiet.
    after.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.30.00", "failed", orbit.projectDir),
        T0 + 31 * MINUTE,
      ),
    );
    after.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit_2.log",
        editorLog("10.15.00", "passed", orbit.projectDir),
        T0 + HOUR + 15 * MINUTE,
      ),
    );
    after.time.now = T0 + HOUR + 20 * MINUTE;
    await after.sup.tick();
    expect(after.raise).not.toHaveBeenCalled();
    expect(after.ledger.get(id)?.history.map((r) => r.outcome)).toEqual(["failed", "passed"]);
    expect(after.holdInDigest.mock.calls.at(-1)?.[0].text).toBe(
      "Orbit: a failed build on main was fixed by a later run.",
    );
  });

  it("a fix while she was off means a failure held from before is never told", async () => {
    const root = await tempRoot();
    const before = await harness({ root, moment: "busy", ubtApproved: true });
    const orbit = await makeProject(root, "Orbit");
    await before.sup.start();
    const id = await startWatching(before, orbit);
    before.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    before.time.now = T0 + 1_000;
    await before.sup.tick();
    expect(before.ledger.get(id)?.status).toBe("needs_you");
    await before.sup.stop();

    // While she is off, a Rider build of the editor target passes.
    await writeUbtLog(
      before.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:05:00Z", outcome: "passed" }),
      T0 + 5 * MINUTE,
    );
    const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + 10 * MINUTE });
    await after.sup.start();
    await after.sup.tick();
    await after.sup.tick();

    expect(after.raise).not.toHaveBeenCalled();
    expect(after.ledger.get(id)?.status).toBe("watching");
    expect(after.ledger.get(id)?.history.map((r) => r.outcome)).toEqual(["failed", "passed"]);
    expect(after.holdInDigest.mock.calls.map(([item]) => item.text)).toEqual([
      "Orbit: a failed build on main was fixed by a later run.",
    ]);
  });

  it("a build it already had, or found in the logs when it began, is not news at a restart", async () => {
    const root = await tempRoot();
    const before = await harness({ root });
    const orbit = await makeProject(root, "Orbit");
    const comet = await makeProject(root, "Comet");
    // Comet's last build failed before the watch began: told in the confirmation, not news.
    await editorEvent(
      comet,
      "Comet.log",
      editorLog("08.50.00", "failed", comet.projectDir),
      T0 - 10 * MINUTE,
    );
    await before.sup.start();
    const orbitId = await startWatching(before, orbit);
    const cometId = await startWatching(before, comet);
    before.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    before.time.now = T0 + 1_000;
    await before.sup.tick();
    await before.sup.tick();
    expect(before.raise).toHaveBeenCalledTimes(1);
    await before.sup.stop();

    // The editors stay open and keep writing to their logs, so both files are newer now.
    const later = T0 + 40 * MINUTE;
    await setMtime(join(orbit.logsDir, "Orbit.log"), later);
    await setMtime(join(comet.logsDir, "Comet.log"), later);
    const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + HOUR });
    await after.sup.start();
    await after.sup.tick();

    expect(after.holdInDigest.mock.calls.map(([i]) => i.text)).toEqual([]);
    expect(after.raise).not.toHaveBeenCalled();
    expect(after.ledger.get(orbitId)?.history).toHaveLength(1);
    expect(after.ledger.get(cometId)?.history).toEqual([]);
  });

  it("a log that disappears mid-read is no result", async () => {
    const h = await harness({ ubtApproved: true });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:05:00Z", outcome: "failed" }),
      T0 + 5_000,
    );
    ubtHooks.beforeRead = async (path) => {
      await rm(path, { force: true });
    };

    await expect(h.sup.tick()).resolves.toBeUndefined();
    expect(h.noteBuildResult).not.toHaveBeenCalled();
    expect(h.ledger.get(id)?.history).toEqual([]);

    // She keeps watching: the next run is read.
    ubtHooks.beforeRead = null;
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:06:00Z", outcome: "failed" }),
      T0 + 6_000,
    );
    await h.sup.tick();
    expect(h.noteBuildResult).toHaveBeenCalledTimes(1);
  });

  it("a log read that throws is logged once and is no result", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = await harness({ ubtApproved: true });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    ubtHooks.beforeRead = async () => {
      throw new Error("EIO: the disk went away");
    };

    for (const [started, at] of [
      ["2026-12-11T09:05:00Z", T0 + 5_000],
      ["2026-12-11T09:06:00Z", T0 + 6_000],
    ] as const) {
      await writeUbtLog(h.ubtLog, ubtLines(orbit.projectPath, { started, outcome: "failed" }), at);
      await expect(h.sup.tick()).resolves.toBeUndefined();
    }
    expect(h.noteBuildResult).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(h.ledger.get(id)?.status).toBe("watching");

    ubtHooks.beforeRead = null;
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:07:00Z", outcome: "failed" }),
      T0 + 7_000,
    );
    await h.sup.tick();
    expect(h.noteBuildResult).toHaveBeenCalledTimes(1);
  });

  // I5: an editor compile builds the editor target, as a Rider build of <Name>Editor does.
  it("editor and UnrealBuildTool builds of the editor target share one chain", async () => {
    const h = await harness({ ubtApproved: true });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir, "msvc"),
        T0 + 10,
      ),
    );
    h.time.now = T0 + 1_000;
    await h.sup.tick();
    await h.sup.tick();
    expect(h.raise).toHaveBeenCalledTimes(1);

    // The same failure seen again in UnrealBuildTool's log: the same chain, not told again.
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:01:00Z", outcome: "failed" }),
      T0 + 2_000,
    );
    h.time.now = T0 + 3_000;
    await h.sup.tick();
    await h.sup.tick();
    expect(h.raise).toHaveBeenCalledTimes(1);
    const noted = h.noteBuildResult.mock.calls.map(([lineage]) => lineage);
    expect(noted.map((l) => l.target)).toEqual(["OrbitEditor", "OrbitEditor"]);
    expect(new Set(noted.map((l) => l.run)).size).toBe(1);
    expect(h.holdInDigest.mock.calls.map(([item]) => item.text)).toEqual([
      "The Orbit build failed again with the same error.",
    ]);

    // A Rider build of OrbitEditor that passes closes the loop she opened from the editor.
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:02:00Z", outcome: "passed" }),
      T0 + 4_000,
    );
    h.time.now = T0 + 5_000;
    await h.sup.tick();
    await h.sup.tick();
    expect(h.raise).toHaveBeenCalledTimes(2);
    expect(h.raise.mock.calls[1]?.[0]).toMatchObject({ text: "The Orbit build is green again." });
    expect(h.raise.mock.calls[1]?.[0]).not.toHaveProperty("outsideText");
    expect(h.ledger.get(id)?.status).toBe("watching");
  });

  // I8: "-" is the lineage's word for no branch, never one she says.
  it("leaves the branch out of her lines when the project isn't a git repository", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit", { git: false });
    await h.sup.start();
    const endsAt = T0 + 2 * HOUR;
    const outcome = await h.sup.watch({ subject: orbit, endsAt: new Date(endsAt) });
    expect(outcome).toMatchObject({
      ok: true,
      branch: "-",
      promise: `Watching the Orbit build: builds from the editor while it's open. It ends by itself at ${clock(endsAt)}.`,
    });
    expect(h.sup.describe()).toBe(`I'm watching the Orbit build until ${clock(endsAt)}.`);

    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    h.time.now = T0 + 1_000;
    await h.sup.tick();
    await h.sup.tick();
    expect(h.raise.mock.calls[0]?.[0]).toMatchObject({
      text: "The Orbit build failed: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'Bar'.",
      buildLineage: { branch: "-" },
    });
    const summaries = h.upsertTask.mock.calls.flatMap(([input]) =>
      input.summary === undefined ? [] : [input.summary],
    );
    expect(summaries).toContain(
      `The last build failed at ${clock(T0 + 10)}: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'Bar'.`,
    );
    for (const line of [...summaries, h.sup.describe()]) expect(line).not.toContain(" on -");
  });

  it("cancel() still marks the inbox item stopped", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    await expect(h.sup.cancel(id)).resolves.toMatchObject({ ok: true });
    expect(h.upsertTask).toHaveBeenLastCalledWith(
      expect.objectContaining({ taskId: `watch:${id}`, status: "stopped" }),
    );
  });

  it("Stop in the inbox cancels the watch", async () => {
    const h = await harness({ moment: "busy" });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    h.time.now = T0 + 1_000;
    await h.sup.tick();
    expect(h.ledger.get(id)?.status).toBe("needs_you");

    await expect(h.sup.handleInboxStop(`watch:${id}`)).resolves.toBe(true);
    expect(h.ledger.get(id)).toMatchObject({ status: "ended", endReason: "cancelled" });
    expect(h.editors[0]?.stopped).toBe(true);
    // The inbox store marks the item stopped itself once the hook returns.
    expect(h.upsertTask).not.toHaveBeenCalledWith(
      expect.objectContaining({ taskId: `watch:${id}`, status: "stopped" }),
    );

    h.attention.moment = "free";
    await h.sup.tick();
    expect(h.raise).not.toHaveBeenCalled();
    expect(h.holdInDigest).not.toHaveBeenCalled();

    await expect(h.sup.handleInboxStop("task-1234")).resolves.toBe(false);
    // Gone from the record (dropped a day after it ended): already stopped, so Stop confirms.
    await expect(h.sup.handleInboxStop("watch:cmt-000000000000")).resolves.toBe(true);
  });

  it("the decision card's Stop cancels, and Got it changes nothing", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);

    await h.sup.handleInboxDecision(`watch:${id}`, { allowed: true, option: "Got it" });
    expect(h.ledger.get(id)?.status).toBe("watching");
    expect(h.editors[0]?.stopped).toBe(false);

    await h.sup.handleInboxDecision("task-1234", { allowed: false, option: "Stop" });
    expect(h.ledger.get(id)?.status).toBe("watching");

    // The store's reading of the answer decides: what it marks running keeps running.
    await h.sup.handleInboxDecision(`watch:${id}`, { allowed: true, option: "Stop" });
    expect(h.ledger.get(id)?.status).toBe("watching");

    const upserts = h.upsertTask.mock.calls.length;
    await h.sup.handleInboxDecision(`watch:${id}`, { allowed: false, option: "Stop" });
    expect(h.ledger.get(id)).toMatchObject({ status: "ended", endReason: "cancelled" });
    // The store marks the item stopped itself once the hook returns.
    expect(h.upsertTask).toHaveBeenCalledTimes(upserts);
    expect(h.clearTaskDecision).toHaveBeenCalledWith(`watch:${id}`);
    expect(h.raise).not.toHaveBeenCalled();

    // Answered with no reading of its own, "Stop" is a stop.
    const comet = await makeProject(h.root, "Comet");
    const cometId = await startWatching(h, comet);
    await h.sup.handleInboxDecision(`watch:${cometId}`, { option: "Stop" });
    expect(h.ledger.get(cometId)?.status).toBe("ended");
  });

  it("takes the decision card down once the build is green again, and when the watch ends", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    h.time.now = T0 + 1_000;
    await h.sup.tick();
    await h.sup.tick();
    expect(h.setNextDecision).toHaveBeenCalledTimes(1);
    expect(h.clearTaskDecision).not.toHaveBeenCalled();

    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit_2.log",
        editorLog("09.00.40", "passed", orbit.projectDir),
        T0 + 2_000,
      ),
    );
    await h.sup.tick();
    expect(h.clearTaskDecision).toHaveBeenCalledTimes(1);
    expect(h.clearTaskDecision).toHaveBeenCalledWith(`watch:${id}`);
    // Taken down before the item is updated to running again.
    const cleared = h.clearTaskDecision.mock.invocationCallOrder[0] ?? 0;
    const running = h.upsertTask.mock.calls.findLastIndex(([i]) => i.status === "running");
    expect(h.upsertTask.mock.invocationCallOrder[running]).toBeGreaterThan(cleared);

    await h.sup.cancel(id);
    expect(h.clearTaskDecision).toHaveBeenCalledTimes(2);
  });

  it("what are you watching", async () => {
    const h = await harness();
    await h.sup.start();
    expect(h.sup.describe()).toBe("I'm not watching any builds.");

    const orbit = await makeProject(h.root, "Orbit");
    const comet = await makeProject(h.root, "Comet", { branch: "experimental" });
    const orbitEnds = T0 + 9 * HOUR;
    const cometEnds = T0 + 10 * HOUR;
    const orbitId = await startWatching(h, orbit, new Date(orbitEnds));
    await startWatching(h, comet, new Date(cometEnds));

    expect(h.sup.describe()).toBe(
      `I'm watching the Orbit build on main until ${clock(orbitEnds)}. ` +
        `I'm watching the Comet build on experimental until ${clock(cometEnds)}.`,
    );
    expect(h.sup.list()).toEqual([
      expect.objectContaining({
        id: orbitId,
        projectName: "Orbit",
        branch: "main",
        status: "watching",
        endsAt: new Date(orbitEnds).toISOString(),
      }),
      expect.objectContaining({ projectName: "Comet", branch: "experimental" }),
    ]);

    await h.sup.cancel("orbit");
    expect(h.sup.describe()).toBe(
      `I'm watching the Comet build on experimental until ${clock(cometEnds)}.`,
    );
    expect(h.sup.list().find((w) => w.id === orbitId)?.status).toBe("ended");
  });

  it("cancel by name asks which when two watches share it", async () => {
    const h = await harness();
    await h.sup.start();
    const main = await makeProject(join(h.root, "main"), "Orbit");
    const experimental = await makeProject(join(h.root, "experimental"), "Orbit");
    await startWatching(h, main);
    await startWatching(h, experimental);

    expect(await h.sup.cancel("Orbit")).toEqual({
      ok: false,
      reason: "ambiguous",
      names: ["Orbit", "Orbit"],
    });
    expect(await h.sup.cancel("Nova")).toMatchObject({ ok: false, reason: "none" });
    expect(h.ledger.list({ active: true })).toHaveLength(2);
  });

  // Ruling 1: one queue for every state change.
  it("applies results that arrive together one after the other", async () => {
    const delays: number[] = [];
    const h = await harness({
      deps: {
        readBranch: async () => {
          await new Promise((resolve) => setTimeout(resolve, delays.shift() ?? 0));
          return "main";
        },
      },
    });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    const first = await editorEvent(
      orbit,
      "Orbit.log",
      editorLog("09.00.10", "failed", orbit.projectDir),
      T0 + 10,
    );
    const second = await editorEvent(
      orbit,
      "Orbit_2.log",
      editorLog("09.00.20", "failed", orbit.projectDir),
      T0 + 20,
    );

    // The first result's branch read is the slow one: without one queue, the second would be
    // applied first, and both would start from the same old state.
    delays.push(40, 0);
    h.deliver(orbit, first);
    h.deliver(orbit, second);
    await h.sup.tick();

    const noted = h.noteBuildResult.mock.calls.map(([lineage]) => lineage);
    expect(noted.map((l) => l.sequence)).toEqual([T0 + 10, T0 + 20]);
    // The retry carries the chain its first failure opened.
    expect(noted[1]?.run).toBe(noted[0]?.run);
    expect(h.ledger.get(id)?.history.map((r) => r.at)).toEqual([
      new Date(T0 + 10).toISOString(),
      new Date(T0 + 20).toISOString(),
    ]);
  });

  it("a step that throws is logged and the next one still runs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    vi.spyOn(h.ledger, "update").mockRejectedValueOnce(new Error("disk full"));
    const first = await editorEvent(
      orbit,
      "Orbit.log",
      editorLog("09.00.10", "failed", orbit.projectDir),
      T0 + 10,
    );
    const second = await editorEvent(
      orbit,
      "Orbit_2.log",
      editorLog("09.00.20", "failed", orbit.projectDir),
      T0 + 20,
    );

    h.deliver(orbit, first);
    h.deliver(orbit, second);
    await expect(h.sup.tick()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[build-watch]"), expect.any(Error));
    expect(h.ledger.get(id)?.history.map((r) => r.at)).toEqual([new Date(T0 + 20).toISOString()]);
  });

  // Ruling 2: piled-up results first, then a fresh look at the sources, then the tick.
  it("applies results that piled up during a sleep before the first tick after it", async () => {
    const h = await harness({ ubtApproved: true });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    h.time.now = T0 + 20;
    await h.sup.tick();
    expect(h.ledger.get(id)?.history).toHaveLength(1);

    // The computer sleeps through the grace period; meanwhile a Rider build fixes it.
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:01:00Z", outcome: "passed" }),
      T0 + MINUTE,
    );
    h.time.now = T0 + 20 * MINUTE;
    await h.sup.tick();

    expect(h.raise).not.toHaveBeenCalled();
    expect(h.ledger.get(id)?.status).toBe("watching");
    expect(h.holdInDigest.mock.calls.map(([item]) => item.text)).toEqual([
      "Orbit: a failed build on main was fixed by a later run.",
    ]);

    // A long quiet spell with the logs still there is not a lost source.
    h.time.now = T0 + 40 * MINUTE;
    await h.sup.tick();
    expect(h.ledger.get(id)?.status).toBe("watching");
  });

  // Ruling 10: an ended watch can still owe a line.
  it("tells a lost source once, at the next good moment after the watch ended", async () => {
    const h = await harness({ moment: "busy" });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);

    await rm(orbit.logsDir, { recursive: true, force: true });
    h.time.now = T0 + 11 * MINUTE;
    await h.sup.tick();
    expect(h.ledger.get(id)).toMatchObject({ status: "ended", endReason: "source_lost" });
    expect(h.editors[0]?.stopped).toBe(true);
    expect(h.raise).not.toHaveBeenCalled();

    h.attention.moment = "free";
    h.time.now = T0 + 12 * MINUTE;
    await h.sup.tick();
    await h.sup.tick();
    expect(h.raise).toHaveBeenCalledTimes(1);
    expect(h.raise.mock.calls[0]?.[0]).toMatchObject({
      kind: "mission",
      urgency: "timely",
      requested: true,
      key: `watch:${id}:lost`,
      text: "I've stopped watching the Orbit build: I can't read its logs any more.",
    });
    // Her own words, not a program's.
    expect(h.raise.mock.calls[0]?.[0]).not.toHaveProperty("outsideText");
    expect(h.upsertTask).toHaveBeenLastCalledWith(
      expect.objectContaining({ taskId: `watch:${id}`, status: "completed" }),
    );
  });

  it("a line still owed at a restart goes to the digest", async () => {
    const root = await tempRoot();
    const before = await harness({ root, moment: "busy" });
    const orbit = await makeProject(root, "Orbit");
    await before.sup.start();
    const id = await startWatching(before, orbit);
    await rm(orbit.logsDir, { recursive: true, force: true });
    before.time.now = T0 + 11 * MINUTE;
    await before.sup.tick();
    expect(before.ledger.get(id)?.endReason).toBe("source_lost");
    await before.sup.stop();

    const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + 30 * MINUTE });
    await after.sup.start();
    expect(after.holdInDigest).toHaveBeenCalledTimes(1);
    expect(after.holdInDigest.mock.calls[0]?.[0]).toMatchObject({
      id: `watch:${id}:end`,
      urgency: "digestible",
      text: "I've stopped watching the Orbit build: I can't read its logs any more.",
    });
    await after.sup.tick();
    expect(after.raise).not.toHaveBeenCalled();
    expect(after.editors).toEqual([]);
  });

  // Review Focus 2, the editor half: a fix the editor logged during a sleep beats the failure.
  it("asks the editor watchers to look before a tick, so a fix made during a sleep wins", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    h.deliver(
      orbit,
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.00.10", "failed", orbit.projectDir),
        T0 + 10,
      ),
    );
    h.time.now = T0 + 20;
    await h.sup.tick();

    // The computer slept past the grace period; the editor logged a fix that its watcher has
    // not found yet when the first tick after the wake comes.
    const editor = h.editors[0];
    if (!editor) throw new Error("no editor watcher");
    editor.unread.push(
      await editorEvent(
        orbit,
        "Orbit_2.log",
        editorLog("09.00.30", "passed", orbit.projectDir),
        T0 + 30,
      ),
    );
    h.time.now = T0 + 20 * MINUTE;
    await h.sup.tick();

    expect(h.raise).not.toHaveBeenCalled();
    expect(h.ledger.get(id)?.status).toBe("watching");
    expect(h.holdInDigest.mock.calls.map(([item]) => item.text)).toEqual([
      "Orbit: a failed build on main was fixed by a later run.",
    ]);
  });

  it("does nothing after stop() resolves, even with a tick under way", async () => {
    const h = await harness();
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    await startWatching(h, orbit);
    // The next tick would end the watch and say so at once.
    await rm(orbit.logsDir, { recursive: true, force: true });
    h.time.now = T0 + 11 * MINUTE;
    const update = vi.spyOn(h.ledger, "update");
    const counts = (): number[] => [
      h.raise.mock.calls.length,
      h.holdInDigest.mock.calls.length,
      h.upsertTask.mock.calls.length,
      update.mock.calls.length,
    ];

    const ticking = h.sup.tick();
    await h.sup.stop();
    const atStop = counts();
    await ticking;
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(counts()).toEqual(atStop);
  });

  it("drops a build found while it is stopping", async () => {
    const h = await harness({ ubtApproved: true });
    const orbit = await makeProject(h.root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit);
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, { started: "2026-12-11T09:05:00Z", outcome: "failed" }),
      T0 + 5_000,
    );
    // The stop lands between finding the log changed and reading it.
    let stopping: Promise<void> | null = null;
    ubtHooks.beforeRead = async () => {
      stopping ??= h.sup.stop();
    };

    await h.sup.tick();
    await stopping;

    expect(stopping).not.toBeNull();
    expect(h.noteBuildResult).not.toHaveBeenCalled();
    expect(h.ledger.get(id)?.history).toEqual([]);
  });

  it("does nothing after stop() resolves when it lands during start()", async () => {
    const root = await tempRoot();
    const before = await harness({ root });
    const orbit = await makeProject(root, "Orbit");
    const comet = await makeProject(root, "Comet");
    await before.sup.start();
    await startWatching(before, orbit);
    await startWatching(before, comet, new Date(T0 + HOUR));
    await before.sup.stop();

    // Comet ran out while she was off: a start would close it and keep its end line.
    const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + 2 * HOUR });
    const update = vi.spyOn(after.ledger, "update");
    const starting = after.sup.start();
    await after.sup.stop();
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(after.editors).toEqual([]);
    expect(after.holdInDigest.mock.calls.map(([i]) => i.text)).toEqual([]);
    expect(after.upsertTask).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  describe("next-branch consistency regressions (partial progress, monotonic order, branch provenance, honest delivery)", () => {
    it("1. no false all-clear when Editor succeeds while Server remains failed on the same branch", async () => {
      const h = await harness({ ubtApproved: true });
      const orbit = await makeProject(h.root, "Orbit");
      await h.sup.start();
      const id = await startWatching(h, orbit);

      // Server fails via UBT at Source/Orbit/Server.cpp:42 and is told.
      const serverFailLines = [
        "Log started at 12/11/2026 09:01:00 (2026-12-11T09:01:00Z)",
        `Command line: /opt/UE/Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll OrbitServer Linux Development -Project="${orbit.projectPath}" -WaitMutex`,
        "Building UnrealEditor - OrbitServer - Linux - Development",
        `${orbit.projectDir}/Source/Orbit/Server.cpp(42): error C2065: 'NetSession': undeclared identifier`,
        "Result: Failed (OtherCompilationError)",
      ];
      await writeUbtLog(h.ubtLog, serverFailLines, T0 + MINUTE);
      h.time.now = T0 + MINUTE + 1_000;
      await h.sup.tick();
      await h.sup.tick();
      expect(h.raise).toHaveBeenCalledTimes(1);
      expect(h.ledger.get(id)?.status).toBe("needs_you");
      expect(h.setNextDecision).toHaveBeenCalledTimes(1);

      // Editor succeeds while Server is STILL broken on main.
      h.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit.log",
          editorLog("09.03.00", "passed", orbit.projectDir),
          T0 + 3 * MINUTE,
        ),
      );
      h.time.now = T0 + 3 * MINUTE + 1_000;
      await h.sup.tick();
      await h.sup.tick();

      // Must NOT emit "green again" or clear the decision card or flip back to watching.
      expect(h.raise).toHaveBeenCalledTimes(1);
      expect(h.clearTaskDecision).not.toHaveBeenCalled();
      expect(h.ledger.get(id)?.status).toBe("needs_you");
      const summary = h.sup.list().find((w) => w.id === id);
      expect(summary?.status).toBe("needs_you");
      expect(summary?.unresolvedTargets).toEqual([
        expect.objectContaining({
          target: "OrbitServer",
          branch: "main",
          fileLine: "Source/Orbit/Server.cpp:42",
        }),
      ]);
      // Digest and Mission Inbox summary explicitly report partial progress, never all-clear.
      const expectedPartial =
        "Orbit: OrbitEditor succeeded on main; OrbitServer still failing at Source/Orbit/Server.cpp:42.";
      expect(h.holdInDigest.mock.calls.at(-1)?.[0].text).toBe(expectedPartial);
      expect(h.upsertTask.mock.calls.at(-1)?.[0].summary).toBe(expectedPartial);
      expect(h.upsertTask.mock.calls.at(-1)?.[0].summary).not.toMatch(/last build passed|green again/i);
    });

    it("1b. Editor passing after being told never emits all-clear while Server failure is in grace hold", async () => {
      const h = await harness({ ubtApproved: true, deps: { graceMs: 10_000 } });
      const orbit = await makeProject(h.root, "Orbit");
      await h.sup.start();
      const id = await startWatching(h, orbit);

      // Editor fails and is told.
      h.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit.log",
          editorLog("09.01.00", "failed", orbit.projectDir),
          T0 + MINUTE,
        ),
      );
      h.time.now = T0 + MINUTE + 15_000;
      await h.sup.tick();
      await h.sup.tick();
      expect(h.raise).toHaveBeenCalledTimes(1);

      // Server fails (held inside 10s grace).
      await writeUbtLog(
        h.ubtLog,
        [
          "Log started at 12/11/2026 09:02:00 (2026-12-11T09:02:00Z)",
          `Command line: /opt/UE/Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll OrbitServer Linux Development -Project="${orbit.projectPath}"`,
          "Building UnrealEditor - OrbitServer - Linux - Development",
          `${orbit.projectDir}/Source/Orbit/Server.cpp(88): error C2065: 'Srv': undeclared identifier`,
          "Result: Failed (OtherCompilationError)",
        ],
        T0 + 2 * MINUTE,
      );
      h.time.now = T0 + 2 * MINUTE + 2_000;
      await h.sup.tick();

      // Editor passes BEFORE Server's grace ends: MUST NOT emit green_again or flip to watching!
      h.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit_2.log",
          editorLog("09.02.05", "passed", orbit.projectDir),
          T0 + 2 * MINUTE + 5_000,
        ),
      );
      h.time.now = T0 + 2 * MINUTE + 6_000;
      await h.sup.tick();
      expect(h.raise).toHaveBeenCalledTimes(1);
      expect(h.ledger.get(id)?.status).toBe("needs_you");
      expect(h.clearTaskDecision).not.toHaveBeenCalled();
      expect(h.holdInDigest.mock.calls.at(-1)?.[0].text).toBe(
        "Orbit: OrbitEditor succeeded on main; OrbitServer still failing at Source/Orbit/Server.cpp:88.",
      );
    });

    it("2. older failure logs never overwrite or reopen a newer successful build (live and across restarts)", async () => {
      const root = await tempRoot();
      const before = await harness({ root, ubtApproved: true });
      const orbit = await makeProject(root, "Orbit");
      await before.sup.start();
      const id = await startWatching(before, orbit);

      // Newer successful build at T0 + 10 min (BuildRevision: 5).
      await writeUbtLog(
        before.ubtLog,
        [
          "BuildRevision: 5",
          ...ubtLines(orbit.projectPath, { started: "2026-12-11T09:10:00Z", outcome: "passed" }),
        ],
        T0 + 10 * MINUTE,
      );
      before.time.now = T0 + 10 * MINUTE + 1_000;
      await before.sup.tick();
      expect(before.ledger.get(id)?.last?.outcome).toBe("passed");
      expect(before.ledger.get(id)?.status).toBe("watching");

      // Late-arriving older failure log (earlier mtime T0 + 5 min) via editor watcher.
      before.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit_old.log",
          editorLog("09.05.00", "failed", orbit.projectDir),
          T0 + 5 * MINUTE,
        ),
      );
      before.time.now = T0 + 11 * MINUTE;
      await before.sup.tick();
      expect(before.raise).not.toHaveBeenCalled();
      expect(before.ledger.get(id)?.status).toBe("watching");
      expect(before.ledger.get(id)?.last?.outcome).toBe("passed");
      expect(before.ledger.get(id)?.history.map((r) => r.outcome)).toEqual(["passed"]);

      // Late-arriving older BuildRevision: 4 failure even with a newer file mtime via UBT.
      await writeUbtLog(
        before.ubtLog,
        [
          "BuildRevision: 4",
          ...ubtLines(orbit.projectPath, { started: "2026-12-11T09:04:00Z", outcome: "failed" }),
        ],
        T0 + 12 * MINUTE,
      );
      before.time.now = T0 + 12 * MINUTE + 1_000;
      await before.sup.tick();
      expect(before.raise).not.toHaveBeenCalled();
      expect(before.ledger.get(id)?.status).toBe("watching");
      expect(before.ledger.get(id)?.last?.outcome).toBe("passed");
      expect(before.ledger.get(id)?.history.map((r) => r.outcome)).toEqual(["passed"]);
      await before.sup.stop();

      // Restart supervisor: stale failure after restart STILL cannot reopen the newer green build.
      const after = await harness({
        root,
        ledgerFile: before.ledgerFile,
        now: T0 + 20 * MINUTE,
      });
      await after.sup.start();
      after.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit_older_after_restart.log",
          editorLog("09.03.00", "failed", orbit.projectDir),
          T0 + 3 * MINUTE,
        ),
      );
      after.time.now = T0 + 21 * MINUTE;
      await after.sup.tick();
      expect(after.raise).not.toHaveBeenCalled();
      expect(after.ledger.get(id)?.status).toBe("watching");
      expect(after.ledger.get(id)?.last?.outcome).toBe("passed");
      expect(after.ledger.get(id)?.history.map((r) => r.outcome)).toEqual(["passed"]);
    });

    it("3a. offline failure with log branch header is attributed to log metadata, not subsequently checked-out HEAD", async () => {
      const root = await tempRoot();
      const before = await harness({ root });
      const orbit = await makeProject(root, "Orbit", { branch: "feature/broken" });
      await before.sup.start();
      const id = await startWatching(before, orbit);
      await before.sup.stop();

      // Offline failure written on feature/broken with explicit Branch header.
      const logWithHeader = `Branch: feature/broken\n${editorLog("09.30.00", "failed", orbit.projectDir)}`;
      await editorEvent(orbit, "Orbit.log", logWithHeader, T0 + 30 * MINUTE);

      // User checks out main before daemon restarts (no reflog).
      const headPath = join(orbit.projectDir, ".git", "HEAD");
      await writeFile(headPath, "ref: refs/heads/main\n");
      await setMtime(headPath, T0 + 40 * MINUTE);

      const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + HOUR });
      await after.sup.start();
      await after.sup.tick();

      const recorded = after.ledger.get(id)?.history[0];
      expect(recorded).toMatchObject({
        outcome: "failed",
        branch: "feature/broken",
        branchAttribution: "log_metadata",
      });
      expect(after.holdInDigest.mock.calls[0]?.[0].text).toBe(
        `The Orbit build failed on feature/broken at ${clock(T0 + 30 * MINUTE)}, while I was off.`,
      );
      expect(after.holdInDigest.mock.calls[0]?.[0].text).not.toContain("on main");
    });

    it("3b. offline failure without header uses .git/logs/HEAD reflog timestamps to recover pre-switch branch", async () => {
      const root = await tempRoot();
      const before = await harness({ root });
      const orbit = await makeProject(root, "Orbit", { branch: "feature/broken" });
      await before.sup.start();
      const id = await startWatching(before, orbit);
      await before.sup.stop();

      // Offline failure written at T0 + 30m with NO branch header in log.
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.30.00", "failed", orbit.projectDir),
        T0 + 30 * MINUTE,
      );

      // User switches from feature/broken -> main at T0 + 40m, recorded in .git/logs/HEAD.
      const gitLogsDir = join(orbit.projectDir, ".git", "logs");
      await mkdir(gitLogsDir, { recursive: true });
      const switchSec = Math.floor((T0 + 40 * MINUTE) / 1000);
      await writeFile(
        join(gitLogsDir, "HEAD"),
        `1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 Dev <dev@example.com> ${switchSec} +0000\tcheckout: moving from feature/broken to main\n`,
      );
      const headPath = join(orbit.projectDir, ".git", "HEAD");
      await writeFile(headPath, "ref: refs/heads/main\n");
      await setMtime(headPath, T0 + 40 * MINUTE);

      const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + HOUR });
      await after.sup.start();
      await after.sup.tick();

      const recorded = after.ledger.get(id)?.history[0];
      expect(recorded).toMatchObject({
        outcome: "failed",
        branch: "feature/broken",
        branchAttribution: "git_reflog",
      });
      expect(after.holdInDigest.mock.calls[0]?.[0].text).toBe(
        `The Orbit build failed on feature/broken at ${clock(T0 + 30 * MINUTE)}, while I was off.`,
      );
      expect(after.holdInDigest.mock.calls[0]?.[0].text).not.toContain("on main");
    });

    it("3c. offline failure without header or reflog fails closed to historical_mismatch instead of stamping current HEAD", async () => {
      const root = await tempRoot();
      const before = await harness({ root });
      const orbit = await makeProject(root, "Orbit", { branch: "feature/broken" });
      await before.sup.start();
      const id = await startWatching(before, orbit);
      await before.sup.stop();

      // Offline failure written at T0 + 30m with NO branch header and NO reflog.
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.30.00", "failed", orbit.projectDir),
        T0 + 30 * MINUTE,
      );

      // User switches .git/HEAD to main at T0 + 40m with no reflog.
      const headPath = join(orbit.projectDir, ".git", "HEAD");
      await writeFile(headPath, "ref: refs/heads/main\n");
      await setMtime(headPath, T0 + 40 * MINUTE);

      const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + HOUR });
      await after.sup.start();
      await after.sup.tick();

      const recorded = after.ledger.get(id)?.history[0];
      expect(recorded).toMatchObject({
        outcome: "failed",
        branch: "unknown",
        branchAttribution: "historical_mismatch",
      });
      const digestText = after.holdInDigest.mock.calls[0]?.[0].text ?? "";
      expect(digestText).toContain("historical branch mismatch");
      expect(digestText).not.toContain("on main");
      // Also verify fresh watch() confirmation does not misattribute pre-switch lastBuild to main.
      const fresh = await harness({ now: T0 + HOUR });
      await fresh.sup.start();
      const startOut = await fresh.sup.watch({ subject: orbit });
      expect(startOut.ok && startOut.lastBuild).toMatchObject({
        branch: "unknown",
        branchAttribution: "historical_mismatch",
      });
    });

    it("3d. exact same-timestamp tie (logTimestampMs === checkoutTimestampMs) with reflog refuses attribution to newly checked-out branch", async () => {
      const root = await tempRoot();
      const before = await harness({ root });
      const orbit = await makeProject(root, "Orbit", { branch: "feature/broken" });
      await before.sup.start();
      const id = await startWatching(before, orbit);
      await before.sup.stop();

      const tieMs = T0 + 40 * MINUTE;
      const tieSec = Math.floor(tieMs / 1000);

      // Failure log written at the exact same millisecond as the checkout to `main`.
      await editorEvent(orbit, "Orbit.log", editorLog("09.40.00", "failed", orbit.projectDir), tieMs);

      const gitLogsDir = join(orbit.projectDir, ".git", "logs");
      await mkdir(gitLogsDir, { recursive: true });
      await writeFile(
        join(gitLogsDir, "HEAD"),
        `1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 Dev <dev@example.com> ${tieSec} +0000\tcheckout: moving from feature/broken to main\n`,
      );
      const headPath = join(orbit.projectDir, ".git", "HEAD");
      await writeFile(headPath, "ref: refs/heads/main\n");
      await setMtime(headPath, tieMs);

      const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + HOUR });
      await after.sup.start();
      await after.sup.tick();

      expect(after.ledger.get(id)?.history[0]).toMatchObject({
        outcome: "failed",
        branch: "feature/broken",
        branchAttribution: "git_reflog",
      });
      expect(after.holdInDigest.mock.calls[0]?.[0].text).not.toContain("on main");

      const fresh = await harness({ now: T0 + HOUR });
      await fresh.sup.start();
      const startOut = await fresh.sup.watch({ subject: orbit });
      expect(startOut.ok && startOut.lastBuild).toMatchObject({
        branch: "feature/broken",
        branchAttribution: "git_reflog",
      });
    });

    it("3e. exact same-timestamp tie (logTimestampMs === headMtimeMs) without reflog fails closed to historical_mismatch", async () => {
      const root = await tempRoot();
      const before = await harness({ root });
      const orbit = await makeProject(root, "Orbit", { branch: "feature/broken" });
      await before.sup.start();
      const id = await startWatching(before, orbit);
      await before.sup.stop();

      const tieMs = T0 + 40 * MINUTE;
      await editorEvent(orbit, "Orbit.log", editorLog("09.40.00", "failed", orbit.projectDir), tieMs);

      // No reflog; `.git/HEAD` switched to `main` at the exact same timestamp as the build log.
      const headPath = join(orbit.projectDir, ".git", "HEAD");
      await writeFile(headPath, "ref: refs/heads/main\n");
      await setMtime(headPath, tieMs);

      const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + HOUR });
      await after.sup.start();
      await after.sup.tick();

      expect(after.ledger.get(id)?.history[0]).toMatchObject({
        outcome: "failed",
        branch: "unknown",
        branchAttribution: "historical_mismatch",
      });
      const digestText = after.holdInDigest.mock.calls[0]?.[0].text ?? "";
      expect(digestText).toContain("historical branch mismatch");
      expect(digestText).not.toContain("on main");

      const fresh = await harness({ now: T0 + HOUR });
      await fresh.sup.start();
      const startOut = await fresh.sup.watch({ subject: orbit });
      expect(startOut.ok && startOut.lastBuild).toMatchObject({
        branch: "unknown",
        branchAttribution: "historical_mismatch",
      });
    });

    it("3f. exact same-timestamp tie with explicit new-HEAD commit SHA provenance attributes to new branch, while pre-checkout SHA attributes to old branch", async () => {
      const root = await tempRoot();
      const orbit = await makeProject(root, "Orbit", { branch: "main" });
      const oldSha = "1111111111111111111111111111111111111111";
      const newSha = "2222222222222222222222222222222222222222";
      const tieMs = T0 + 40 * MINUTE;
      const tieSec = Math.floor(tieMs / 1000);

      await mkdir(join(orbit.projectDir, ".git", "refs", "heads"), { recursive: true });
      await writeFile(join(orbit.projectDir, ".git", "refs", "heads", "main"), `${newSha}\n`);
      await mkdir(join(orbit.projectDir, ".git", "logs"), { recursive: true });
      await writeFile(
        join(orbit.projectDir, ".git", "logs", "HEAD"),
        `${oldSha} ${newSha} Dev <dev@example.com> ${tieSec} +0000\tcheckout: moving from feature/broken to main\n`,
      );
      const headPath = join(orbit.projectDir, ".git", "HEAD");
      await writeFile(headPath, "ref: refs/heads/main\n");
      await setMtime(headPath, tieMs);

      // 1. Explicit new HEAD SHA in log header proves `main` even on an exact timestamp tie.
      await editorEvent(
        orbit,
        "Orbit.log",
        `Commit: ${newSha}\n${editorLog("09.40.00", "failed", orbit.projectDir)}`,
        tieMs,
      );
      const freshNew = await harness({ now: T0 + HOUR });
      await freshNew.sup.start();
      const outNew = await freshNew.sup.watch({ subject: orbit });
      expect(outNew.ok && outNew.lastBuild).toMatchObject({
        branch: "main",
        branchAttribution: "log_metadata",
      });

      // 2. Pre-checkout SHA in log header attributes back to `feature/broken` even if log is newer.
      await editorEvent(
        orbit,
        "Orbit.log",
        `Commit: ${oldSha}\n${editorLog("09.41.00", "failed", orbit.projectDir)}`,
        tieMs + 60_000,
      );
      const freshOld = await harness({ now: T0 + HOUR });
      await freshOld.sup.start();
      const outOld = await freshOld.sup.watch({ subject: orbit });
      expect(outOld.ok && outOld.lastBuild).toMatchObject({
        branch: "feature/broken",
        branchAttribution: "git_reflog",
      });

      // 3. Strictly later post-checkout log (`logTimestampMs > checkoutTimestampMs`, no header) attributes cleanly to `main`.
      await editorEvent(
        orbit,
        "Orbit.log",
        editorLog("09.42.00", "failed", orbit.projectDir),
        tieMs + 500,
      );
      const freshAfter = await harness({ now: T0 + HOUR });
      await freshAfter.sup.start();
      const outAfter = await freshAfter.sup.watch({ subject: orbit });
      expect(outAfter.ok && outAfter.lastBuild).toMatchObject({
        branch: "main",
        branchAttribution: "current_head",
      });
    });

    it.each([
      ["returns false", () => vi.fn(() => false)],
      [
        "throws synchronously",
        () =>
          vi.fn(() => {
            throw new Error("desktop notification permission denied");
          }),
      ],
      [
        "rejects asynchronously",
        () => vi.fn(() => Promise.reject(new Error("async notify IPC closed"))),
      ],
      [
        "resolves to declined outcome",
        () =>
          vi.fn(() =>
            Promise.resolve({ delivered: false, status: "declined" as const, reason: "user denied" }),
          ),
      ],
    ])(
      "4a. desktop raise %s is recorded as rejected (delivered: false), never told, and persists across restarts",
      async (_label, makeRaise) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const root = await tempRoot();
        const before = await harness({ root, deps: { raise: makeRaise() } });
        const orbit = await makeProject(root, "Orbit");
        await before.sup.start();
        const id = await startWatching(before, orbit);

        before.deliver(
          orbit,
          await editorEvent(
            orbit,
            "Orbit.log",
            editorLog("09.00.10", "failed", orbit.projectDir),
            T0 + 10,
          ),
        );
        before.time.now = T0 + 1_000;
        await before.sup.tick();

        expect(before.ledger.get(id)).toMatchObject({
          status: "needs_you",
          notificationDeliveryStatus: "rejected",
          notificationDelivered: false,
          lastNotification: { status: "rejected", delivered: false, channel: "desktop" },
        });
        expect(before.ledger.get(id)?.told).toBeUndefined();
        await before.sup.stop();

        const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + 2_000 });
        await after.sup.start();
        expect(after.ledger.get(id)).toMatchObject({
          notificationDeliveryStatus: "rejected",
          notificationDelivered: false,
          lastNotification: { status: "rejected", delivered: false, channel: "desktop" },
        });
        expect(after.ledger.get(id)?.told).toBeUndefined();
        expect(after.sup.list().find((w) => w.id === id)).toMatchObject({
          notificationDeliveryStatus: "rejected",
          notificationDelivered: false,
        });
        warn.mockRestore();
      },
    );

    it("4b. policy evaluation without notifier, async rejecting callback hook, and rejected showNotice never record delivered", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      // (i) Policy evaluation with NO raise and NO notify configured -> not_attempted, delivered: false.
      const noNotifier = await harness({ deps: { raise: undefined } });
      const orbitA = await makeProject(noNotifier.root, "Orbit");
      await noNotifier.sup.start();
      const idA = await startWatching(noNotifier, orbitA);
      noNotifier.deliver(
        orbitA,
        await editorEvent(
          orbitA,
          "Orbit.log",
          editorLog("09.00.10", "failed", orbitA.projectDir),
          T0 + 10,
        ),
      );
      noNotifier.time.now = T0 + 1_000;
      await noNotifier.sup.tick();
      expect(noNotifier.ledger.get(idA)).toMatchObject({
        notificationDeliveryStatus: "not_attempted",
        notificationDelivered: false,
        lastNotification: { status: "not_attempted", delivered: false, channel: "none" },
      });
      expect(noNotifier.ledger.get(idA)?.told).toBeUndefined();

      // (ii) Async rejecting callback hook even when raise returns true -> rejected, delivered: false.
      const rejectHook = vi.fn(async () => {
        throw new Error("SSE sink rejected");
      });
      const hookRejected = await harness({ deps: { notify: rejectHook } });
      const orbitB = await makeProject(hookRejected.root, "Orbit");
      await hookRejected.sup.start();
      const idB = await startWatching(hookRejected, orbitB);
      hookRejected.deliver(
        orbitB,
        await editorEvent(
          orbitB,
          "Orbit.log",
          editorLog("09.00.10", "failed", orbitB.projectDir),
          T0 + 10,
        ),
      );
      hookRejected.time.now = T0 + 1_000;
      await hookRejected.sup.tick();
      expect(rejectHook).toHaveBeenCalledTimes(1);
      expect(hookRejected.ledger.get(idB)).toMatchObject({
        notificationDeliveryStatus: "rejected",
        notificationDelivered: false,
        lastNotification: { status: "rejected", delivered: false, channel: "callback" },
      });
      expect(hookRejected.ledger.get(idB)?.told).toBeUndefined();

      // (iii) showNotice rejecting in game-mode deadline breakthrough -> rejected, delivered: false.
      const at17 = new Date(2026, 11, 11, 17, 0).getTime();
      const badNotice = vi.fn(async () => ({
        delivered: false,
        status: "rejected" as const,
        reason: "overlay permission denied",
      }));
      const gameRejected = await harness({
        now: at17,
        moment: "game",
        deps: { showNotice: badNotice },
      });
      const orbitC = await makeProject(gameRejected.root, "Orbit");
      await gameRejected.sup.start();
      const idC = await startWatching(gameRejected, orbitC, { until: "18:00" });
      gameRejected.time.now = new Date(2026, 11, 11, 17, 50).getTime();
      gameRejected.deliver(
        orbitC,
        await editorEvent(
          orbitC,
          "Orbit.log",
          editorLog("17.50.00", "failed", orbitC.projectDir),
          gameRejected.time.now,
        ),
      );
      await vi.waitFor(() => expect(badNotice).toHaveBeenCalledTimes(1));
      await gameRejected.sup.tick();
      expect(gameRejected.ledger.get(idC)).toMatchObject({
        notificationDeliveryStatus: "rejected",
        notificationDelivered: false,
        lastNotification: { status: "rejected", delivered: false, channel: "notice" },
      });
      expect(gameRejected.ledger.get(idC)?.told).toBeUndefined();
      warn.mockRestore();
    });

    it("4c. Hands-Off, DND, and Game Mode suppress notifications honestly (delivered: false) and deliver once lifted", async () => {
      let handsOff = true;
      let dnd = false;
      const root = await tempRoot();
      const h = await harness({
        root,
        moment: "free",
        deps: { handsOff: () => handsOff, doNotDisturb: () => dnd },
      });
      const orbit = await makeProject(root, "Orbit");
      await h.sup.start();
      const id = await startWatching(h, orbit);

      h.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit.log",
          editorLog("09.00.10", "failed", orbit.projectDir),
          T0 + 10,
        ),
      );
      h.time.now = T0 + 1_000;
      await h.sup.tick();

      // Suppressed during Hands-Off: raise not called, delivered: false, status: "suppressed", pendingTell retained.
      expect(h.raise).not.toHaveBeenCalled();
      expect(h.ledger.get(id)).toMatchObject({
        status: "needs_you",
        notificationDeliveryStatus: "suppressed",
        notificationDelivered: false,
        lastNotification: { status: "suppressed", delivered: false, channel: "none" },
      });
      expect(h.ledger.get(id)?.told).toBeUndefined();

      // Switch from Hands-Off to DND: still suppressed, raise not called.
      handsOff = false;
      dnd = true;
      h.time.now = T0 + 1_500;
      await h.sup.tick();
      expect(h.raise).not.toHaveBeenCalled();
      expect(h.ledger.get(id)).toMatchObject({
        notificationDeliveryStatus: "suppressed",
        notificationDelivered: false,
        notificationDeliveryReason: "Suppressed while Do-Not-Disturb is active.",
      });

      // Switch from DND to Game Mode (outside deadline window): still suppressed, raise not called.
      dnd = false;
      h.attention.moment = "game";
      h.time.now = T0 + 1_800;
      await h.sup.tick();
      expect(h.raise).not.toHaveBeenCalled();
      expect(h.ledger.get(id)).toMatchObject({
        notificationDeliveryStatus: "suppressed",
        notificationDelivered: false,
        notificationDeliveryReason: "Suppressed during Game Mode.",
      });

      // Persists suppressed status across restart.
      await h.sup.stop();
      const reloaded = await harness({
        root,
        ledgerFile: h.ledgerFile,
        now: T0 + 2_000,
        moment: "game",
        deps: { handsOff: () => handsOff, doNotDisturb: () => dnd },
      });
      await reloaded.sup.start();
      expect(reloaded.ledger.get(id)).toMatchObject({
        notificationDeliveryStatus: "suppressed",
        notificationDelivered: false,
      });

      // Return to free moment -> notification is now genuinely delivered!
      reloaded.attention.moment = "free";
      reloaded.time.now = T0 + 3_000;
      await reloaded.sup.tick();
      expect(reloaded.raise).toHaveBeenCalledTimes(1);
      expect(reloaded.ledger.get(id)).toMatchObject({
        notificationDeliveryStatus: "delivered",
        notificationDelivered: true,
        lastNotification: { status: "delivered", delivered: true, channel: "desktop" },
      });
      expect(reloaded.ledger.get(id)?.told).toBeDefined();
    });

    it("4d. async rejecting phone alert is recorded as rejected (delivered: false), never told, and persists across restarts", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const root = await tempRoot();
      const alert = vi.fn(async () => {
        throw new Error("Station SSE disconnected");
      });
      const before = await harness({
        root,
        moment: "away",
        deps: { phone: { reachable: () => true, alert } },
      });
      const orbit = await makeProject(root, "Orbit");
      await before.sup.start();
      const id = await startWatching(before, orbit);

      before.deliver(
        orbit,
        await editorEvent(
          orbit,
          "Orbit.log",
          editorLog("09.00.10", "failed", orbit.projectDir),
          T0 + 10,
        ),
      );
      before.time.now = T0 + 1_000;
      await before.sup.tick();
      expect(alert).toHaveBeenCalledTimes(1);
      expect(before.ledger.get(id)).toMatchObject({
        status: "needs_you",
        notificationDeliveryStatus: "rejected",
        notificationDelivered: false,
        lastNotification: { status: "rejected", delivered: false, channel: "phone" },
      });
      expect(before.ledger.get(id)?.told).toBeUndefined();
      expect(before.holdInDigest.mock.calls.some(([item]) => /sent it to your phone/.test(item.text))).toBe(
        false,
      );
      await before.sup.stop();

      const after = await harness({ root, ledgerFile: before.ledgerFile, now: T0 + 2_000 });
      await after.sup.start();
      expect(after.ledger.get(id)).toMatchObject({
        notificationDeliveryStatus: "rejected",
        notificationDelivered: false,
        lastNotification: { status: "rejected", delivered: false, channel: "phone" },
      });
      expect(after.ledger.get(id)?.told).toBeUndefined();
      warn.mockRestore();
    });
  });
});

// ---------- C1 shared stories: the offer on "green again", the callback on a failure ----------

interface StoriesRig {
  store: StoriesStore;
  offers: StoryOffers;
  policy: ExclusionPolicy;
  dataDir: string;
  /** The supervisor's `stories` dep: it answers whatever `store` and `offers` are now. */
  get: () => Stories | null;
}

async function storiesRig(root: string): Promise<StoriesRig> {
  const dataDir = join(root, "stories-data");
  await mkdir(dataDir, { recursive: true });
  // A raw key: a passphrase would run scrypt for every seal.
  const encryptedStore = new EncryptedStore({ dataDir, key: randomBytes(32) });
  const policy = new ExclusionPolicy({ home: root });
  const store = new StoriesStore(join(dataDir, "stories.json"), {
    encryptedStore,
    exclusionPolicy: policy,
  });
  await store.load();
  const rig: StoriesRig = {
    store,
    offers: new StoryOffers(),
    policy,
    dataDir,
    get: () => ({ store: rig.store, offers: rig.offers }),
  };
  return rig;
}

interface BuildOptions {
  compiler?: "clang" | "msvc";
  /** The undeclared name in the error, instead of `Bar`. */
  identifier?: string;
  /** A failed build whose log names no error. */
  noErrorLine?: boolean;
  /** The header's time, when it must differ from the log's own (two runs within one second). */
  stamp?: string;
}

/** An editor build of `subject` logged at `atMs`, its header stamped with that time, delivered. */
async function deliverBuild(
  h: Harness,
  subject: CommitmentSubject,
  outcome: "failed" | "passed",
  atMs: number,
  options: BuildOptions = {},
): Promise<void> {
  const stamp = options.stamp ?? new Date(atMs).toISOString().slice(11, 19).replaceAll(":", ".");
  let text = editorLog(stamp, outcome, subject.projectDir, options.compiler);
  if (options.identifier !== undefined) text = text.replace("'Bar'", `'${options.identifier}'`);
  if (options.noErrorLine) {
    text = text
      .split("\n")
      .filter((line) => !line.includes(": error"))
      .join("\n");
  }
  h.deliver(subject, await editorEvent(subject, `${subject.projectName}-${atMs}.log`, text, atMs));
}

/** Delivers a build and gives the watch two ticks a second later; the raise it made, if any. */
async function buildAndTell(
  h: Harness,
  subject: CommitmentSubject,
  outcome: "failed" | "passed",
  atMs: number,
  options: BuildOptions = {},
): Promise<ShipEvent | undefined> {
  const before = h.raise.mock.calls.length;
  await deliverBuild(h, subject, outcome, atMs, options);
  h.time.now = atMs + 1_000;
  await h.sup.tick();
  await h.sup.tick();
  return h.raise.mock.calls[before]?.[0];
}

function itemsOf(event: ShipEvent | undefined): DetailItem[] {
  return event?.detail ?? [];
}

/** A failure told, then its pass: the story offered on the green-again card, saved as he would. */
async function saveOfferedStory(
  h: Harness,
  rig: StoriesRig,
  subject: CommitmentSubject,
  atMs: number,
  options: BuildOptions = {},
): Promise<{ storyId: string; failure: ShipEvent; green: ShipEvent }> {
  const failure = await buildAndTell(h, subject, "failed", atMs, options);
  const green = await buildAndTell(h, subject, "passed", atMs + 10_000);
  const offerId = itemsOf(green)[0]?.offerId;
  const draft = offerId === undefined ? null : rig.offers.get(offerId);
  if (!failure || !green || !draft) throw new Error("no story was offered");
  const saved = await rig.store.add(draft, {});
  if (!saved.ok) throw new Error(`the story was not saved: ${saved.reason}`);
  return { storyId: saved.id, failure, green };
}

const FAILURE_TEXT =
  "The Orbit build failed on main: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'Bar'.";
const GREEN_TEXT = "The Orbit build is green again.";

describe("BuildWatchSupervisor and shared stories (C1)", () => {
  async function storiesHarness(
    options: {
      now?: number;
      until?: string;
      ubtApproved?: boolean;
      deps?: Partial<BuildWatchSupervisorDeps>;
    } = {},
  ): Promise<{ h: Harness; rig: StoriesRig; orbit: CommitmentSubject; id: string }> {
    const root = await tempRoot();
    const rig = await storiesRig(root);
    const h = await harness({
      root,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.ubtApproved ? { ubtApproved: true } : {}),
      deps: { stories: rig.get, ...options.deps },
    });
    const orbit = await makeProject(root, "Orbit");
    await h.sup.start();
    const id = await startWatching(h, orbit, options.until ? { until: options.until } : {});
    return { h, rig, orbit, id };
  }

  /** What a green-again tell is with no offer: the same words, key and lineage as before C1. */
  function greenAsToday(id: string, told: ShipEvent | undefined, atMs: number): unknown {
    const run = told?.buildLineage?.run ?? "";
    expect(run).not.toBe("");
    return {
      kind: "mission",
      urgency: "timely",
      requested: true,
      key: `watch:${id}:${run}:green:${atMs}`,
      text: GREEN_TEXT,
      plain: GREEN_TEXT,
      buildLineage: { ...told?.buildLineage, outcome: "passed", sequence: atMs },
    };
  }

  it("green_again for a told chain raises resolved items with one offerId", async () => {
    const { h, rig, orbit, id } = await storiesHarness();
    const create = vi.spyOn(rig.offers, "create");
    const told = await buildAndTell(h, orbit, "failed", T0 + 10_000);
    expect(told?.text).toBe(FAILURE_TEXT);
    // Another error in the same chain after the tell: kept in its log, not told before the pass.
    await buildAndTell(h, orbit, "failed", T0 + 20_000, { identifier: "Baz" });
    expect(h.raise).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();

    const green = await buildAndTell(h, orbit, "passed", T0 + 30_000);
    expect(h.raise).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(1);
    const offerId = itemsOf(green)[0]?.offerId ?? "";
    expect(offerId).toMatch(/\S/);
    const toldItem = itemsOf(told)[0];
    expect(itemsOf(green)).toStrictEqual([
      { ...toldItem, resolved: true, offerId },
      { ...toldItem, text: "use of undeclared identifier 'Baz'", resolved: true, offerId },
    ]);
    // The tell is what it is without an offer: its words hold no compiler text (R21).
    const { detail, ...heard } = green ?? { detail: undefined };
    expect(detail).toHaveLength(2);
    expect(heard).toStrictEqual(greenAsToday(id, told, T0 + 30_000));

    // The draft is built by code from what the watch saw; nothing is saved until he saves it.
    const run = green?.buildLineage?.run ?? "";
    expect(run).toMatch(/^[0-9a-f]+$/);
    const iso = (ms: number): string => new Date(ms).toISOString();
    const item = { file: "Source/Orbit/Foo.cpp", line: 12, column: 5 };
    expect(rig.offers.get(offerId)).toStrictEqual({
      // R75: the project's name is not said twice (display only; the target below is kept).
      goal: "the Orbit Editor build",
      items: [
        { ...item, text: "use of undeclared identifier 'Bar'" },
        { ...item, text: "use of undeclared identifier 'Baz'" },
      ],
      redForMs: 20_000,
      failedRuns: 2,
      steps: [
        { at: iso(T0 + 10_000), outcome: "failed", branch: "main" },
        { at: iso(T0 + 20_000), outcome: "failed", branch: "main" },
        { at: iso(T0 + 30_000), outcome: "passed", branch: "main" },
      ],
      evidence: {
        project: "Orbit",
        target: "OrbitEditor",
        branch: "main",
        run,
        passedAt: iso(T0 + 30_000),
      },
      match: {
        root: orbit.projectDir,
        target: "OrbitEditor",
        signatures: [
          "|foo.cpp|use of undeclared identifier bar",
          "|foo.cpp|use of undeclared identifier baz",
        ],
      },
    });
    expect(rig.store.listForSettings()).toEqual([]);
    expect(h.ledger.get(id)?.lastNotification).toMatchObject({
      tellReason: "green_again",
      delivered: true,
    });
    expect(h.ledger.get(id)?.lastNotification).not.toHaveProperty("storyId");
  });

  it("no offer when excluded, store unreadable, no items, or an overlapping story exists; the tell is unchanged", async () => {
    const { h, rig, orbit, id } = await storiesHarness();
    const create = vi.spyOn(rig.offers, "create");

    // Excluded now: a rule names the project's folder.
    const rule = rig.policy.addRule({ paths: [orbit.projectDir] });
    let told = await buildAndTell(h, orbit, "failed", T0 + 10_000);
    let green = await buildAndTell(h, orbit, "passed", T0 + 20_000);
    expect(green).toStrictEqual(greenAsToday(id, told, T0 + 20_000));
    rig.policy.removeRule(rule.id);

    // No items: the failure she told named no error.
    told = await buildAndTell(h, orbit, "failed", T0 + 40 * MINUTE, { noErrorLine: true });
    expect(told?.text).toBe("The Orbit build failed on main.");
    expect(told).not.toHaveProperty("detail");
    green = await buildAndTell(h, orbit, "passed", T0 + 41 * MINUTE);
    expect(green).toStrictEqual(greenAsToday(id, told, T0 + 41 * MINUTE));
    expect(create).not.toHaveBeenCalled();

    // A story already covers this error (D-11): the first pass offers it, the next does not.
    await saveOfferedStory(h, rig, orbit, T0 + 80 * MINUTE);
    expect(create).toHaveBeenCalledTimes(1);
    told = await buildAndTell(h, orbit, "failed", T0 + 120 * MINUTE);
    green = await buildAndTell(h, orbit, "passed", T0 + 121 * MINUTE);
    expect(green).toStrictEqual(greenAsToday(id, told, T0 + 121 * MINUTE));

    // The store can't be read: its sealed file is there and does not open with this key.
    await rig.store.flush();
    const locked = new StoriesStore(join(rig.dataDir, "stories.json"), {
      encryptedStore: new EncryptedStore({ dataDir: rig.dataDir, key: randomBytes(32) }),
      exclusionPolicy: rig.policy,
    });
    await locked.load();
    expect(locked.canRead()).toBe(false);
    rig.store = locked;
    // An error no story covers, so only the lock stands between it and an offer.
    told = await buildAndTell(h, orbit, "failed", T0 + 160 * MINUTE, { identifier: "Baz" });
    green = await buildAndTell(h, orbit, "passed", T0 + 161 * MINUTE);
    expect(green).toStrictEqual(greenAsToday(id, told, T0 + 161 * MINUTE));

    expect(create).toHaveBeenCalledTimes(1);
    expect(h.ledger.get(id)?.lastNotification).not.toHaveProperty("storyId");
  });

  it("a failure matching a story carries storyId on its item and the delivery record", async () => {
    const deliveries: WatchNotificationDeliveryRecord[] = [];
    const { h, rig, orbit, id } = await storiesHarness({
      deps: {
        onNotificationDelivery: (_watch, record) => {
          deliveries.push(record);
        },
      },
    });
    const { storyId, failure } = await saveOfferedStory(h, rig, orbit, T0 + 10_000);
    expect(deliveries.length).toBeGreaterThan(0);
    expect(deliveries.some((record) => "storyId" in record)).toBe(false);

    const again = await buildAndTell(h, orbit, "failed", T0 + 40 * MINUTE);
    expect(itemsOf(again)).toStrictEqual([{ ...itemsOf(failure)[0], storyId }]);
    const record = {
      status: "delivered",
      delivered: true,
      channel: "desktop",
      tellReason: "failure",
      storyId,
    };
    expect(h.ledger.get(id)?.lastNotification).toMatchObject(record);
    expect(deliveries.at(-1)).toMatchObject(record);
    await vi.waitFor(() => expect(rig.store.get(storyId)?.callbacks).toHaveLength(1));

    // The record keeps it when read back from its file.
    await h.ledger.flush();
    const reread = new CommitmentLedger({ file: h.ledgerFile });
    await reread.load();
    expect(reread.get(id)?.lastNotification).toMatchObject(record);
  });

  /**
   * A failure told, its pass, the same failure again and its pass. With a rig, the story offered
   * at the first pass is saved, so the second failure matches it.
   */
  async function fourTells(
    root: string,
    orbit: CommitmentSubject,
    rig: StoriesRig | null,
    deps: Partial<BuildWatchSupervisorDeps> = {},
  ): Promise<{ h: Harness; id: string; events: ShipEvent[]; storyId: string | null }> {
    // A fresh logs folder: a watch takes the builds already in it as seen.
    await rm(orbit.logsDir, { recursive: true, force: true });
    await mkdir(orbit.logsDir, { recursive: true });
    const h = await harness({
      root,
      ledgerFile: join(root, "data", `${rig ? "with" : "without"}-stories.json`),
      deps: { ...(rig ? { stories: rig.get } : {}), ...deps },
    });
    await h.sup.start();
    const id = await startWatching(h, orbit);
    let storyId: string | null = null;
    if (rig) {
      storyId = (await saveOfferedStory(h, rig, orbit, T0 + 10_000)).storyId;
    } else {
      await buildAndTell(h, orbit, "failed", T0 + 10_000);
      await buildAndTell(h, orbit, "passed", T0 + 20_000);
    }
    await buildAndTell(h, orbit, "failed", T0 + 40 * MINUTE);
    await buildAndTell(h, orbit, "passed", T0 + 41 * MINUTE);
    await h.sup.stop();
    return { h, id, events: h.raise.mock.calls.map(([event]) => event), storyId };
  }

  /** A tell as he hears it: everything but the card's items, the watch's own id taken out. */
  function words(event: ShipEvent | undefined, id: string): Partial<ShipEvent> {
    const copy: Partial<ShipEvent> = { ...event, key: event?.key?.replaceAll(id, "<watch>") };
    delete copy.detail;
    return copy;
  }

  it("the tell's text is identical with and without a matching story (A4)", async () => {
    const root = await tempRoot();
    const orbit = await makeProject(root, "Orbit");
    const without = await fourTells(root, orbit, null);
    const rig = await storiesRig(root);
    const withStory = await fourTells(root, orbit, rig);

    expect(without.events).toHaveLength(4);
    expect(withStory.events).toHaveLength(4);
    expect(withStory.events.map((event) => event.text)).toEqual([
      FAILURE_TEXT,
      GREEN_TEXT,
      FAILURE_TEXT,
      GREEN_TEXT,
    ]);
    // Failure, green with an offer, failure with a story, green under an existing story: each
    // is byte for byte the tell it is without stories, key included.
    for (const [n, event] of withStory.events.entries()) {
      expect(words(event, withStory.id)).toStrictEqual(words(without.events[n], without.id));
    }
    const matched = itemsOf(withStory.events[2]);
    expect(matched[0]?.storyId).toBe(withStory.storyId);
    expect(matched.map((item) => ({ ...item, storyId: undefined }))).toStrictEqual(
      itemsOf(without.events[2]).map((item) => ({ ...item, storyId: undefined })),
    );
    expect(JSON.stringify(words(withStory.events[2], withStory.id))).not.toContain(
      withStory.storyId ?? "",
    );
  });

  it("a notice-only tell in a game records no callback; a raised card records one with its watch id (63c502)", async () => {
    const at17 = new Date(2026, 11, 11, 17, 0).getTime();
    const at1750 = new Date(2026, 11, 11, 17, 50).getTime();
    for (const moment of ["game", "free"] as const) {
      const showNotice = vi.fn<(text: string) => void>();
      const { h, rig, orbit, id } = await storiesHarness({
        now: at17,
        until: "18:00",
        deps: { showNotice },
      });
      const { storyId } = await saveOfferedStory(h, rig, orbit, at17 + MINUTE);
      expect(h.raise).toHaveBeenCalledTimes(2);

      // A failure in the deadline's last 15 minutes breaks through: on screen in a game.
      h.attention.moment = moment;
      h.time.now = at1750;
      await deliverBuild(h, orbit, "failed", at1750);
      if (moment === "game") {
        await vi.waitFor(() => expect(showNotice).toHaveBeenCalledTimes(1));
        await h.sup.tick();
        await rig.store.flush();
        expect(h.raise).toHaveBeenCalledTimes(2);
        const notice = h.ledger.get(id)?.lastNotification;
        expect(notice).toMatchObject({ channel: "notice", delivered: true, tellReason: "failure" });
        expect(notice).not.toHaveProperty("storyId");
        expect(rig.store.get(storyId)?.callbacks).toEqual([]);
      } else {
        await vi.waitFor(() => expect(h.raise).toHaveBeenCalledTimes(3));
        const card = h.raise.mock.calls[2]?.[0];
        expect(itemsOf(card)[0]?.storyId).toBe(storyId);
        expect(showNotice).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(rig.store.get(storyId)?.callbacks).toHaveLength(1));
        expect(rig.store.get(storyId)?.callbacks).toEqual([
          { at: expect.any(String), watchId: id, run: card?.buildLineage?.run },
        ]);
      }
    }
  });

  it("another project, another target, or another identifier gives no storyId (A2)", async () => {
    const { h, rig, orbit } = await storiesHarness({ ubtApproved: true });
    const drift = await makeProject(h.root, "Drift");
    await startWatching(h, drift);
    const msvc = { compiler: "msvc" } as const;
    const { storyId, failure } = await saveOfferedStory(h, rig, orbit, T0 + 10_000, msvc);
    const signature = errorSignature(itemsOf(failure)[0] ?? { text: "" });
    expect(signature).toBe("C2065|foo.cpp|: undeclared identifier bar");
    // The control: the story is there for this project, its editor target and this error.
    const key = { root: orbit.projectDir, target: "OrbitEditor", signature: signature ?? "" };
    expect(rig.store.match(key)).toBe(storyId);

    // Another project, the same target name's pattern and the same error.
    const other = await buildAndTell(h, drift, "failed", T0 + 30_000, msvc);
    expect(other?.buildLineage?.workspace).toBe(drift.projectDir);
    expect(errorSignature(itemsOf(other)[0] ?? { text: "" })).toBe(signature);
    expect(itemsOf(other)).toHaveLength(1);
    expect(itemsOf(other)[0]).not.toHaveProperty("storyId");

    // The same project and target, another identifier.
    const baz = await buildAndTell(h, orbit, "failed", T0 + 40 * MINUTE, {
      ...msvc,
      identifier: "Baz",
    });
    expect(baz?.buildLineage?.target).toBe("OrbitEditor");
    expect(itemsOf(baz)).toHaveLength(1);
    expect(itemsOf(baz)[0]).not.toHaveProperty("storyId");
    await buildAndTell(h, orbit, "passed", T0 + 41 * MINUTE);

    // The same project and error, another target: a Rider build of OrbitGame.
    const before = h.raise.mock.calls.length;
    await writeUbtLog(
      h.ubtLog,
      ubtLines(orbit.projectPath, {
        started: "2026-12-11T10:20:00Z",
        outcome: "failed",
        target: "OrbitGame",
      }),
      T0 + 80 * MINUTE,
    );
    h.time.now = T0 + 81 * MINUTE;
    await h.sup.tick();
    await h.sup.tick();
    const game = h.raise.mock.calls[before]?.[0];
    expect(game?.buildLineage?.target).toBe("OrbitGame");
    expect(errorSignature(itemsOf(game)[0] ?? { text: "" })).toBe(signature);
    expect(itemsOf(game)).toHaveLength(1);
    expect(itemsOf(game)[0]).not.toHaveProperty("storyId");

    await rig.store.flush();
    expect(rig.store.get(storyId)?.callbacks).toEqual([]);
  });

  it("after delete, callbacksOff, or a new exclusion, the next tell has no storyId (A3)", async () => {
    const { h, rig, orbit, id } = await storiesHarness();
    const { storyId } = await saveOfferedStory(h, rig, orbit, T0 + 10_000);
    // The control: the next failure carries it.
    let told = await buildAndTell(h, orbit, "failed", T0 + 40 * MINUTE);
    expect(itemsOf(told)[0]?.storyId).toBe(storyId);
    await buildAndTell(h, orbit, "passed", T0 + 41 * MINUTE);
    await vi.waitFor(() => expect(rig.store.get(storyId)?.callbacks).toHaveLength(1));

    expect(await rig.store.setCallbacksOff(storyId, true)).toBe(true);
    told = await buildAndTell(h, orbit, "failed", T0 + 80 * MINUTE);
    expect(itemsOf(told)).toHaveLength(1);
    expect(itemsOf(told)[0]).not.toHaveProperty("storyId");
    await buildAndTell(h, orbit, "passed", T0 + 81 * MINUTE);
    expect(await rig.store.setCallbacksOff(storyId, false)).toBe(true);

    // Excluded after the story was saved.
    const rule = rig.policy.addRule({ paths: [orbit.projectDir] });
    told = await buildAndTell(h, orbit, "failed", T0 + 120 * MINUTE);
    expect(itemsOf(told)).toHaveLength(1);
    expect(itemsOf(told)[0]).not.toHaveProperty("storyId");
    await buildAndTell(h, orbit, "passed", T0 + 121 * MINUTE);
    rig.policy.removeRule(rule.id);

    await rig.store.flush();
    expect(rig.store.get(storyId)?.callbacks).toHaveLength(1);
    expect(await rig.store.delete(storyId)).toBe(true);
    told = await buildAndTell(h, orbit, "failed", T0 + 160 * MINUTE);
    expect(itemsOf(told)).toHaveLength(1);
    expect(itemsOf(told)[0]).not.toHaveProperty("storyId");
    expect(h.ledger.get(id)?.lastNotification).not.toHaveProperty("storyId");
  });

  it("the stories code raises no tell of its own (A5)", async () => {
    const root = await tempRoot();
    const orbit = await makeProject(root, "Orbit");
    const quiet = (): Partial<BuildWatchSupervisorDeps> => ({
      showNotice: vi.fn<(text: string) => void>(),
      phone: { reachable: () => true, alert: vi.fn(() => true) },
    });
    const withoutDeps = quiet();
    const without = await fourTells(root, orbit, null, withoutDeps);
    const rig = await storiesRig(root);
    const create = vi.spyOn(rig.offers, "create");
    const withDeps = quiet();
    const withStory = await fourTells(root, orbit, rig, withDeps);

    // The stories code ran: an offer was made and a callback noted.
    expect(create).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(rig.store.get(withStory.storyId ?? "")?.callbacks).toHaveLength(1),
    );
    // And it said nothing of its own: the same tells, lines and cards as without it.
    const said = (run: { h: Harness; id: string }): string =>
      JSON.stringify({
        tells: run.h.raise.mock.calls.map(([event]) => words(event, run.id)),
        digest: run.h.holdInDigest.mock.calls,
        cards: run.h.setNextDecision.mock.calls,
      }).replaceAll(run.id, "<watch>");
    expect(withStory.h.raise).toHaveBeenCalledTimes(4);
    expect(said(withStory)).toBe(said(without));
    for (const deps of [withoutDeps, withDeps]) {
      expect(deps.showNotice).not.toHaveBeenCalled();
      expect(deps.phone?.alert).not.toHaveBeenCalled();
    }

    // No offer for a chain that was never told: a retry fixed it inside its grace.
    await rm(orbit.logsDir, { recursive: true, force: true });
    await mkdir(orbit.logsDir, { recursive: true });
    const h = await harness({ root, deps: { stories: rig.get } });
    await h.sup.start();
    await startWatching(h, orbit);
    await deliverBuild(h, orbit, "failed", T0 + 10_000, { stamp: "09.00.10" });
    await deliverBuild(h, orbit, "passed", T0 + 10_020, { stamp: "09.00.20" });
    h.time.now = T0 + 11_000;
    await h.sup.tick();
    expect(h.raise).not.toHaveBeenCalled();
    expect(h.holdInDigest.mock.calls.map(([line]) => line.text)).toEqual([
      "Orbit: a failed build on main was fixed by a later run.",
    ]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("a card that was not delivered: its offer is taken back, and its story notes no callback", async () => {
    const { h, rig, orbit, id } = await storiesHarness();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await buildAndTell(h, orbit, "failed", T0 + 10_000);
    h.raise.mockReturnValueOnce(false);
    const green = await buildAndTell(h, orbit, "passed", T0 + 20_000);
    const offerId = itemsOf(green)[0]?.offerId ?? "";
    expect(offerId).toMatch(/\S/);
    expect(rig.offers.get(offerId)).toBeNull();

    // A story, then a failure card for it that is not delivered (R20).
    const { storyId } = await saveOfferedStory(h, rig, orbit, T0 + 40 * MINUTE);
    const note = vi.spyOn(rig.store, "noteCallback");
    h.raise.mockReturnValueOnce(false);
    const refused = await buildAndTell(h, orbit, "failed", T0 + 80 * MINUTE);
    expect(itemsOf(refused)[0]?.storyId).toBe(storyId);
    expect(h.ledger.get(id)?.lastNotification).toMatchObject({ delivered: false });
    expect(h.ledger.get(id)?.lastNotification).not.toHaveProperty("storyId");
    await h.sup.tick();
    await rig.store.flush();
    expect(note).not.toHaveBeenCalled();
    expect(rig.store.get(storyId)?.callbacks).toEqual([]);
  });

  it("a fault in the stories code never stops or changes a tell (R22)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const secret = "words from a story that must never reach a log";
    const throwing = (): never => {
      throw new Error(secret);
    };
    for (const fault of ["getter", "store", "offers"] as const) {
      const root = await tempRoot();
      const rig = await storiesRig(root);
      if (fault === "store") {
        vi.spyOn(rig.store, "match").mockImplementation(throwing);
        vi.spyOn(rig.store, "excludesProject").mockImplementation(throwing);
      }
      if (fault === "offers") vi.spyOn(rig.offers, "create").mockImplementation(throwing);
      const h = await harness({ root, deps: { stories: fault === "getter" ? throwing : rig.get } });
      const orbit = await makeProject(root, "Orbit");
      await h.sup.start();
      await startWatching(h, orbit);
      const told = await buildAndTell(h, orbit, "failed", T0 + 10_000);
      const green = await buildAndTell(h, orbit, "passed", T0 + 20_000);
      expect(told?.text).toBe(FAILURE_TEXT);
      expect(itemsOf(told)).toHaveLength(1);
      expect(itemsOf(told)[0]).not.toHaveProperty("storyId");
      expect(green?.text).toBe(GREEN_TEXT);
      expect(green).not.toHaveProperty("detail");
    }

    // A callback that can't be noted: the card still goes out with its story, and is delivered.
    const { h, rig, orbit, id } = await storiesHarness();
    const { storyId } = await saveOfferedStory(h, rig, orbit, T0 + 10_000);
    const note = vi.spyOn(rig.store, "noteCallback").mockRejectedValue(new Error(secret));
    const told = await buildAndTell(h, orbit, "failed", T0 + 40 * MINUTE);
    expect(itemsOf(told)[0]?.storyId).toBe(storyId);
    expect(h.ledger.get(id)?.lastNotification).toMatchObject({ delivered: true, storyId });
    await vi.waitFor(() => expect(note).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(inspect(warn.mock.calls)).toMatch(/story callback/));
    // Logged errors are looked into too: their message and stack never carry the story's words.
    expect(inspect(warn.mock.calls, { depth: 8 })).not.toContain(secret);
  });
});
