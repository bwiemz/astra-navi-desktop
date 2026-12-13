/**
 * Re-running a saved task: read-only ones run straight through; one that deletes or changes
 * things is shown to him first (after one OK to look, on a server) and runs only on his yes,
 * with a re-check that the listing did not grow while he read it.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { createFleetTools } from "../src/core/fleetTools.ts";
import { createShipTools } from "../src/core/shipTools.ts";
import { looksLikeFailedResult } from "../src/core/agentTools.ts";
import { createTools, guarded, type ToolHost } from "../src/core/agentTools.ts";
import { type PolicyContext } from "../src/core/permissions.ts";
import { SavedTaskJournal, type LatchState } from "../src/core/savedTaskJournal.ts";
import {
  describeSavedTaskFailure,
  describeSavedTaskRun,
  runSavedTask,
  savedTaskParamsSchema,
  type RunSavedTaskDeps,
} from "../src/core/savedTaskRun.ts";
import { createSaveTaskTool, type SaveTaskDraft } from "../src/core/savedTaskTools.ts";
import { isFullPath } from "../src/core/savedTasks.ts";
import { WorkflowRecorder, type WorkflowSpec } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";

/**
 * On Windows the temp folder these tests use as a blank's value is a `C:\...` path, and the
 * tests read their blanks by POSIX rules. Such a task (a local command with a blank) can't
 * be saved on a Windows PC at all: a blank in a local Windows command is refused (I2).
 */
const WINDOWS_TEMP_PATHS = process.platform === "win32";

const OFF: LatchState = {
  outsideText: false,
  visual: false,
  audio: false,
  contextPulse: false,
  mcp: false,
};
const OUTSIDE: LatchState = { ...OFF, outsideText: true };

let root: string;
let folder: string;
let recorder: WorkflowRecorder;
let runner: WorkflowRunner;
let journal: SavedTaskJournal;
let ask: ReturnType<typeof vi.fn>;
let asks: { title: string; detail: string; rememberable: boolean }[];
let ran: string[];
/** What a listing prints: set per test. */
let listing: () => string;
/** A command that should fail when the executor reaches it. */
let failOn: string | null;
let fallback: ReturnType<typeof vi.fn>;
let onFailure: ReturnType<typeof vi.fn>;
let onOutsideText: ReturnType<typeof vi.fn>;

/** Where the workspace is; a test moves it to change what the gate decides. */
let workspaceDir: string;
let answers: boolean[];
let remoteLookCalls: unknown[][];

const policy = (): PolicyContext =>
  ({
    workspace: workspaceDir,
    home: root,
    findMachine: (name: string) => ({ name, host: `${name}.local`, user: "tester" }),
    remoteLook: {
      text: async (...a: unknown[]) => (remoteLookCalls.push(["text", ...a]), null),
      backups: async (...a: unknown[]) => (remoteLookCalls.push(["backups", ...a]), []),
      backupText: async (...a: unknown[]) => (remoteLookCalls.push(["backupText", ...a]), null),
    },
  }) as unknown as PolicyContext;

function findOutput(n: number): string {
  const paths = Array.from({ length: n }, (_, i) => `${folder}/f${i}.tmp`);
  return [String(n), `${n * 10}\ttotal`, ...paths].join("\n");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astra-run-task-"));
  workspaceDir = join(root, "ws");
  answers = [];
  remoteLookCalls = [];
  folder = join(root, "ws", "old");
  await mkdir(join(root, "data"), { recursive: true });
  await mkdir(folder, { recursive: true });
  recorder = new WorkflowRecorder({ dataDir: join(root, "data") });
  ran = [];
  asks = [];
  failOn = null;
  listing = () => findOutput(3);
  runner = new WorkflowRunner({
    recorder,
    workspaceDir: join(root, "ws"),
    stepExecutor: async ({ renderedArgs, step }) => {
      // A step with no command (tidy_storage, windows) is written down by its tool.
      const command = String(renderedArgs["command"] ?? step.tool ?? "");
      ran.push(command);
      if (failOn !== null && command.includes(failOn)) return { ok: false, error: "it broke" };
      if (command.includes("-print")) return { ok: true, output: listing() };
      return { ok: true, output: "done" };
    },
  });
  journal = new SavedTaskJournal();
  ask = vi.fn(async (req: { title: string; detail: string; rememberable: boolean }) => {
    asks.push(req);
    return answers.shift() ?? true;
  });
  fallback = vi.fn(async () => false);
  onFailure = vi.fn();
  onOutsideText = vi.fn();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function did(tool: string, args: Record<string, unknown>, after: LatchState = OFF): void {
  journal.record({ tool, args, ok: true, asked: false, before: OFF, after });
}

/** The prompt that saves the task: always yes, and not counted among the run's questions. */
function saveHost(): ToolHost {
  return {
    policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    ask: (async () => true) as unknown as ToolHost["ask"],
    step: () => 1,
    finished: () => undefined,
  };
}

async function saveTask(draft: SaveTaskDraft): Promise<WorkflowSpec> {
  const fns = createSaveTaskTool(saveHost(), {
    journal: () => journal,
    recorder,
    runner,
    policyContext: policy,
    toolParams: (tool) => {
      const tools = {
        ...createTools(saveHost()),
        ...createFleetTools(saveHost(), {} as never),
        ...createShipTools(saveHost(), {
          selfCheck: async () => ({ lines: [], storage: [], freeBytes: null }),
        } as never),
        ...createDesktopTools(saveHost(), {} as never),
      };
      return (tools[tool] as { params?: unknown } | undefined)?.params;
    },
    // The tasks here are POSIX commands; on a Windows PC a local one can't hold a blank (I2).
    windows: false,
  });
  const fn = fns["save_task"] as unknown as { handler: (input: unknown) => Promise<string> };
  expect(await fn.handler(draft)).toMatch(/^Saved /);
  ran.length = 0;
  const wf = (await recorder.list()).find((w) => w.name === draft.name);
  if (!wf) throw new Error("the task was not saved");
  return wf;
}

const cleanup = (over: Partial<SaveTaskDraft> = {}): SaveTaskDraft => ({
  name: "Clean drives",
  description: "Delete temp files in a folder",
  params: [{ name: "folder", type: "string", description: "Where to clean", example: folder }],
  steps: [{ tool: "run_command", args: { command: "find '{{folder}}' -name '*.tmp' -delete" } }],
  ...over,
});

async function savedCleanup(over: Partial<SaveTaskDraft> = {}): Promise<WorkflowSpec> {
  did("run_command", { command: `find '${folder}' -name '*.tmp' -delete` }, OUTSIDE);
  return saveTask(cleanup(over));
}

function deps(over: Partial<RunSavedTaskDeps> = {}): RunSavedTaskDeps {
  return {
    runner,
    ask: ask as unknown as RunSavedTaskDeps["ask"],
    fallbackApprove: fallback as unknown as RunSavedTaskDeps["fallbackApprove"],
    policyContext: policy,
    onOutsideText: onOutsideText as unknown as () => void,
    onFailure: onFailure as unknown as RunSavedTaskDeps["onFailure"],
    load: (id) => recorder.load(id),
    // POSIX commands, whatever this PC runs; a test about Windows rules says windows: true.
    windows: false,
    ...over,
  };
}

const deletions = (): string[] => ran.filter((c) => c.includes("-delete"));

describe("running a saved task", () => {
  it("runs a read-only task with no prompt", async () => {
    did("run_command", { command: "find /etc -name x -delete" }, OUTSIDE);
    const wf = await saveTask(
      cleanup({
        name: "Disk free",
        params: [],
        steps: [{ tool: "run_command", args: { command: "df -h" } }],
      }),
    );
    const out = await runSavedTask(wf, {}, deps());
    expect(out.ran).toBe(true);
    expect(asks).toHaveLength(0);
    expect(ran).toEqual(["df -h"]);
  });

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "shows one summary for a local cleanup and deletes only after yes",
    async () => {
      const wf = await savedCleanup();
      answers.push(false);
      const refused = await runSavedTask(wf, { folder }, deps());
      expect(refused.ran).toBe(false);
      expect(deletions()).toHaveLength(0);

      asks.length = 0;
      const done = await runSavedTask(wf, { folder }, deps());
      expect(done.ran).toBe(true);
      expect(asks.at(-1)?.detail).toMatch(/3 /);
      expect(deletions()).toHaveLength(1);
      // One summary for the run, and no per-step question after his yes.
      expect(asks).toHaveLength(1);
      expect(asks.every((a) => a.rememberable === false)).toBe(true);
      expect(fallback).not.toHaveBeenCalled();
      // Run for real: the runner must not repair and re-save the task it was given.
      expect((await recorder.load(wf.id))?.revisions).toHaveLength(wf.revisions.length);
    },
  );

  describe("on a server", () => {
    const serverDraft = (command: string): SaveTaskDraft =>
      cleanup({
        name: "Prune backups",
        params: [],
        steps: [{ tool: "remote", args: { action: "run", machine: "pve", command, why: "prune" } }],
      });
    const server = async (command: string): Promise<WorkflowSpec> => {
      did("remote", { action: "run", machine: "pve", command: "uptime" }, OUTSIDE);
      return saveTask(serverDraft(command));
    };

    it("asks to look first, and runs nothing at all on no", async () => {
      const wf = await server("find /var/lib/vz/dump -name '*.zst' -mtime +14 -delete");
      answers.push(false);
      const out = await runSavedTask(wf, {}, deps());
      expect(out.ran).toBe(false);
      expect(asks[0]?.title).toMatch(/look first/i);
      expect(asks[0]?.detail).toContain("pve");
      expect(asks).toHaveLength(1);
      expect(ran).toEqual([]);
    });

    it("shows 'no preview possible' and the exact command for qm stop", async () => {
      const wf = await server("qm stop 104");
      const out = await runSavedTask(wf, {}, deps());
      expect(out.ran).toBe(true);
      const summary = asks.at(-1)?.detail ?? "";
      expect(summary).toContain("qm stop 104");
      expect(summary).toContain("no preview possible");
      expect(ran).toEqual(["qm stop 104"]);
    });

    it("looks after one OK, then one summary, then deletes", async () => {
      const wf = await server("find /var/lib/vz/dump -name '*.zst' -delete");
      const out = await runSavedTask(wf, {}, deps());
      expect(out.ran).toBe(true);
      expect(asks).toHaveLength(2);
      expect(asks[1]?.detail).toMatch(/3 /);
      expect(deletions()).toHaveLength(1);
    });

    it("takes an escaped -delete for a change, under the one high-impact OK (F3)", async () => {
      const wf = await server("find /var/lib/vz/dump -name '*.zst' \\-delete");
      answers.push(true, false);
      const out = await runSavedTask(wf, {}, deps());
      expect(out.ran).toBe(false);
      expect(asks).toHaveLength(2);
      expect(asks[1]).toMatchObject({ risk: "high-impact", rememberable: false });
      expect(asks[1]?.detail).toMatch(/3 /);
      expect(asks[1]?.detail).not.toContain("only looks");
      expect(deletions()).toHaveLength(0);
    });
  });

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "asks again when the listing grew between preview and run",
    async () => {
      const wf = await savedCleanup();
      let calls = 0;
      listing = () => findOutput(calls++ === 0 ? 3 : 5);
      answers.push(true, false);
      const out = await runSavedTask(wf, { folder }, deps());
      expect(out.ran).toBe(false);
      expect(asks).toHaveLength(2);
      expect(asks[0]?.detail).toMatch(/3 items/);
      expect(asks[1]?.detail).toMatch(/5 items/);
      expect(deletions()).toHaveLength(0);
    },
  );

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "stops asking after three summaries when the listing keeps growing",
    async () => {
      const wf = await savedCleanup();
      let calls = 0;
      listing = () => findOutput(++calls);
      const out = await runSavedTask(wf, { folder }, deps());
      expect(out).toEqual({
        ran: false,
        reason: "what it would change kept growing while I checked",
      });
      expect(asks).toHaveLength(3);
      expect(deletions()).toHaveLength(0);
    },
  );

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "does not ask again when the listing is unchanged on the re-check",
    async () => {
      const wf = await savedCleanup();
      await runSavedTask(wf, { folder }, deps());
      expect(asks).toHaveLength(1);
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "asks per step when a step's content differs from what he approved",
    async () => {
      const wf = await savedCleanup();
      // Whatever runs under a different folder than the one he was shown is not covered by his yes.
      const real = runner.execute.bind(runner);
      vi.spyOn(runner, "execute").mockImplementation(async (spec, p, o) => {
        const isTask = typeof spec === "object" && "id" in spec && spec.id === wf.id;
        return real(spec, isTask ? { folder: join(root, "ws", "other") } : p, o);
      });
      const out = await runSavedTask(wf, { folder }, deps());
      expect(out.ran).toBe(true);
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(deletions()).toHaveLength(0);
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)("runs nothing when nobody can answer", async () => {
    // Local: the read-only listing may run so there is something to show, but nothing is deleted.
    const wf = await savedCleanup();
    const out = await runSavedTask(wf, { folder }, deps({ canAsk: () => false }));
    expect(out.ran).toBe(false);
    expect(out.ran === false && out.reason).toMatch(/nobody was there/);
    // Nothing at all runs, the read-only listing included, and nothing is put to anyone.
    expect(ran).toEqual([]);
    expect(asks).toHaveLength(0);

    // A server: not even the listing runs, because looking there needs his OK too.
    ran.length = 0;
    did("remote", { action: "run", machine: "pve", command: "uptime" }, OUTSIDE);
    const remoteWf = await saveTask(
      cleanup({
        name: "Prune backups",
        params: [],
        steps: [
          {
            tool: "remote",
            args: { action: "run", machine: "pve", command: "find /d -name x -delete", why: "p" },
          },
        ],
      }),
    );
    const out2 = await runSavedTask(remoteWf, {}, deps({ canAsk: () => false }));
    expect(out2.ran).toBe(false);
    expect(ran).toEqual([]);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)("reports a failed step to onFailure", async () => {
    const wf = await savedCleanup({
      steps: [
        { tool: "run_command", args: { command: "find '{{folder}}' -name '*.tmp' -delete" } },
        { tool: "run_command", args: { command: "echo second" } },
      ],
    });
    failOn = "echo second";
    const out = await runSavedTask(wf, { folder }, deps({ now: () => new Date("2026-12-12") }));
    expect(out.ran).toBe(true);
    if (!out.ran) return;
    expect(out.result.ok).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0]?.[0]).toMatchObject({
      workflowId: wf.id,
      stepId: wf.steps[1]?.id,
      at: "2026-12-12T00:00:00.000Z",
    });
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "the preview listings and the run both get beforeStep",
    async () => {
      const wf = await savedCleanup();
      const seen: (((index: number) => Promise<void>) | undefined)[] = [];
      const real = runner.execute.bind(runner);
      vi.spyOn(runner, "execute").mockImplementation(async (spec, p, o) => {
        seen.push(o?.beforeStep);
        return real(spec, p, o);
      });
      const beforeStep = vi.fn(async () => undefined);
      const out = await runSavedTask(wf, { folder }, deps({ beforeStep }));
      expect(out.ran).toBe(true);
      // The listings and the real run: every execute got the same hook.
      expect(seen.length).toBeGreaterThanOrEqual(2);
      for (const hook of seen) expect(hook).toBe(beforeStep);
      expect(beforeStep).toHaveBeenCalled();
    },
  );

  describe("when the turn is stopped", () => {
    /**
     * The same runner, except that reaching a command containing `stopAt` stops the turn. With
     * `honoursStop` that step's tool gives up as a real one does, so it is cut off mid-run.
     */
    function stoppingRunner(
      stop: AbortController,
      stopAt: string,
      honoursStop = false,
    ): WorkflowRunner {
      return new WorkflowRunner({
        recorder,
        workspaceDir: join(root, "ws"),
        stepExecutor: async ({ renderedArgs, step }) => {
          const command = String(renderedArgs["command"] ?? step.tool ?? "");
          ran.push(command);
          if (command.includes(stopAt)) {
            stop.abort(new Error("he said stop"));
            if (honoursStop) return { ok: false, error: "Stopped: he said stop" };
          }
          if (command.includes("-print")) return { ok: true, output: listing() };
          return { ok: true, output: "done" };
        },
      });
    }

    const twoSteps = (): Promise<WorkflowSpec> =>
      savedCleanup({
        steps: [
          { tool: "run_command", args: { command: "find '{{folder}}' -name '*.tmp' -delete" } },
          { tool: "run_command", args: { command: "echo second" } },
        ],
      });

    it.skipIf(WINDOWS_TEMP_PATHS)(
      "tells her the step that ran was done and the next one never started",
      async () => {
        const wf = await twoSteps();
        const stop = new AbortController();
        runner = stoppingRunner(stop, "-delete");
        const out = await runSavedTask(wf, { folder }, deps({ signal: stop.signal }));
        if (!out.ran) throw new Error("expected a run");
        const text = describeSavedTaskFailure(wf, { folder }, out.result, out.previews);
        const [head, first, second] = text.split("\n");
        expect(head).toBe(
          'Stopped before it finished: 1 of 2 steps of "Clean drives" done; nothing ran after the stop.',
        );
        expect(first).toMatch(
          /^1\. run_command: find '.*' -name '\*\.tmp' -delete — done — it acted on what the listing showed: 3 items/,
        );
        expect(second).toBe("2. run_command: echo second — not started");
        expect(text).not.toContain("failed at step");
        // Still not a finished job: no check may take it for one.
        expect(looksLikeFailedResult(text)).toBe(true);
        expect(out.result.stepResults[1]).toMatchObject({ cancelled: true });
        expect(out.result.stepResults[1]?.reachedTool).toBeUndefined();
      },
    );

    it.skipIf(WINDOWS_TEMP_PATHS)(
      "tells her a step cut off by the stop may have partly happened",
      async () => {
        const wf = await twoSteps();
        const stop = new AbortController();
        runner = stoppingRunner(stop, "-delete", true);
        const out = await runSavedTask(wf, { folder }, deps({ signal: stop.signal }));
        if (!out.ran) throw new Error("expected a run");
        expect(out.result.stepResults[0]).toMatchObject({ cancelled: true, reachedTool: true });
        const text = describeSavedTaskFailure(wf, { folder }, out.result, out.previews);
        const [head, first, second] = text.split("\n");
        expect(head).toBe(
          'Stopped before it finished: 0 of 2 steps of "Clean drives" done; nothing ran after the stop.',
        );
        expect(first).toMatch(/ — cut off by the stop while running: it may have partly happened$/);
        // The figures are what the listing found, not what was deleted: not shown for a cut step.
        expect(first).not.toContain("3 items");
        expect(second).toBe("2. run_command: echo second — not started");
        expect(onFailure).not.toHaveBeenCalled();
      },
    );

    it.skipIf(WINDOWS_TEMP_PATHS)(
      "finishes the step in flight and starts no other, and reports no failure to repair",
      async () => {
        const wf = await savedCleanup({
          steps: [
            { tool: "run_command", args: { command: "find '{{folder}}' -name '*.tmp' -delete" } },
            { tool: "run_command", args: { command: "echo second" } },
          ],
        });
        const stop = new AbortController();
        runner = stoppingRunner(stop, "-delete");
        const out = await runSavedTask(wf, { folder }, deps({ signal: stop.signal }));
        expect(deletions()).toHaveLength(1);
        expect(ran).not.toContain("echo second");
        expect(out.ran).toBe(true);
        if (!out.ran) return;
        expect(out.result.ok).toBe(false);
        expect(out.result.reason).toMatch(/^Stopped/);
        // He stopped it: that is not a broken tool for self-repair to work on.
        expect(onFailure).not.toHaveBeenCalled();
      },
    );

    it.skipIf(WINDOWS_TEMP_PATHS)(
      "runs no listing and no change once the turn was stopped",
      async () => {
        const wf = await savedCleanup();
        const stop = new AbortController();
        stop.abort(new Error("he said stop"));
        // The test's ask says yes; the real one says no once the turn is stopped.
        const out = await runSavedTask(wf, { folder }, deps({ signal: stop.signal }));
        expect(ran).toEqual([]);
        expect(onFailure).not.toHaveBeenCalled();
        if (out.ran) expect(out.result.ok).toBe(false);
      },
    );
  });

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "shows a listing that failed as failed, not as nothing matching",
    async () => {
      const wf = await savedCleanup();
      failOn = "-print";
      answers.push(false);
      await runSavedTask(wf, { folder }, deps());
      const detail = asks[0]?.detail ?? "";
      expect(detail).toMatch(/preview failed/);
      expect(detail).not.toMatch(/nothing matches/);
      expect(deletions()).toHaveLength(0);
    },
  );

  describe("blanks", () => {
    it.skipIf(WINDOWS_TEMP_PATHS)(
      "refuses shell syntax in a blank before anything runs",
      async () => {
        const wf = await savedCleanup();
        const out = await runSavedTask(wf, { folder: "x'; rm -rf ~" }, deps());
        expect(out.ran).toBe(false);
        expect(out.ran === false && out.reason).toMatch(/folder/);
        expect(ran).toEqual([]);
        expect(asks).toHaveLength(0);
      },
    );

    it.skipIf(WINDOWS_TEMP_PATHS)(
      "refuses a blank longer than 200 characters, naming it",
      async () => {
        const wf = await savedCleanup();
        const out = await runSavedTask(wf, { folder: "a".repeat(201) }, deps());
        expect(out.ran).toBe(false);
        expect(out.ran === false && out.reason).toMatch(/folder/);
        expect(ran).toEqual([]);
        expect(asks).toHaveLength(0);
      },
    );

    it.skipIf(WINDOWS_TEMP_PATHS).each(["/", "\\", ".", "..", "C:", "c:\\", "D:/", "  /  "])(
      "refuses %j, a whole drive or folder root, before anything runs",
      async (value) => {
        const wf = await savedCleanup();
        const out = await runSavedTask(wf, { folder: value }, deps());
        expect(out).toEqual({
          ran: false,
          reason: expect.stringMatching(
            /^the value for "folder" is a whole drive or folder root, which a saved task won't act on\.$/,
          ),
        });
        expect(ran).toEqual([]);
        expect(asks).toHaveLength(0);
      },
    );

    it.skipIf(WINDOWS_TEMP_PATHS)("still runs a real folder", async () => {
      const wf = await savedCleanup();
      const out = await runSavedTask(wf, { folder: "/srv/downloads" }, deps());
      expect(out.ran).toBe(true);
    });

    const rootReason =
      /^the value for "folder" is a whole drive or folder root, which a saved task won't act on\.$/;
    it
      .skipIf(WINDOWS_TEMP_PATHS)
      .each(["//", "/.", "/..", "/home/..", "/./", "./", "../", ".//", "/home/../"])(
      "refuses %j, another way of writing the root, before anything runs (I4)",
      async (value) => {
        const wf = await savedCleanup();
        const out = await runSavedTask(wf, { folder: value }, deps({ windows: false }));
        expect(out).toEqual({ ran: false, reason: expect.stringMatching(rootReason) });
        expect(ran).toEqual([]);
        expect(asks).toHaveLength(0);
      },
    );

    it.skipIf(WINDOWS_TEMP_PATHS).each(["C:/.", "C:\\..", "C:\\.\\", ".\\", "..\\", "./"])(
      "refuses %j, another way of writing a root under Windows rules (I4)",
      async (value) => {
        const wf = await savedCleanup();
        const out = await runSavedTask(wf, { folder: value }, deps({ windows: true }));
        expect(out).toEqual({ ran: false, reason: expect.stringMatching(rootReason) });
        expect(ran).toEqual([]);
        expect(asks).toHaveLength(0);
      },
    );

    // A folder like ~/Downloads; tests have a home of their own.
    it
      .skipIf(WINDOWS_TEMP_PATHS)
      .each([join(homedir(), "Downloads"), `${join(homedir(), "Downloads")}/`])(
      "still runs a folder under his home: %j (I4)",
      async (value) => {
        const wf = await savedCleanup();
        const out = await runSavedTask(wf, { folder: value }, deps({ windows: false }));
        expect(out.ran).toBe(true);
      },
    );
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "refuses a task that was edited on disk after he approved it",
    async () => {
      const wf = await savedCleanup();
      const edited: WorkflowSpec = {
        ...wf,
        steps: wf.steps.map((s) => ({
          ...s,
          args: { ...s.args, command: "find '{{folder}}' -delete" },
        })),
      };
      await recorder.save(edited);
      const out = await runSavedTask(wf, { folder }, deps());
      expect(out).toEqual({
        ran: false,
        reason: "this saved task changed since you approved it",
      });
      expect(ran).toEqual([]);
      expect(asks).toHaveLength(0);
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)("refuses a task that has gone", async () => {
    const wf = await savedCleanup();
    const out = await runSavedTask(wf, { folder }, deps({ load: async () => null }));
    expect(out.ran).toBe(false);
    expect(ran).toEqual([]);
  });
});

describe("what his one OK covers", () => {
  const sensitiveTask = async (): Promise<WorkflowSpec> => {
    did("run_command", { command: "rm -rf /" }, OUTSIDE);
    return saveTask(
      cleanup({
        name: "Wipe",
        params: [],
        steps: [{ tool: "run_command", args: { command: "rm -rf /" } }],
      }),
    );
  };

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "puts the summary as high impact, and sensitive when a covered step is",
    async () => {
      const wf = await savedCleanup();
      await runSavedTask(wf, { folder }, deps());
      expect(asks.at(-1)).toMatchObject({ risk: "high-impact" });
    },
  );

  it("marks both prompts sensitive when the gate rates a covered step sensitive", async () => {
    const wf = await sensitiveTask();
    const out = await runSavedTask(wf, {}, deps());
    expect(out.ran).toBe(true);
    const summary = asks.at(-1) as unknown as { sensitive: boolean; risk: string };
    expect(summary).toMatchObject({ sensitive: true, risk: "high-impact" });
  });

  it("marks the look prompt sensitive and high impact for a sensitive listing step", async () => {
    did("remote", { action: "run", machine: "pve", command: "uptime" }, OUTSIDE);
    const wf = await saveTask(
      cleanup({
        name: "Read secrets",
        params: [],
        steps: [
          { tool: "remote", args: { action: "run", machine: "pve", command: "cat /etc/shadow" } },
        ],
      }),
    );
    answers.push(false);
    await runSavedTask(wf, {}, deps());
    expect(asks[0]).toMatchObject({ title: "Let Astra look first?" });
    const first = asks[0] as unknown as { sensitive: boolean; risk: string };
    // The remote step asks; whether the gate rates it sensitive decides the look prompt.
    expect(first.risk).toBe(first.sensitive ? "high-impact" : "read-only");
  });

  it("shows the summary for a changing step the gate allows, and changes nothing on no", async () => {
    did("write_file", { path: join(folder, "a.txt"), content: "x" });
    const wf = await saveTask(
      cleanup({
        name: "Write note",
        params: [],
        steps: [{ tool: "write_file", args: { path: join(folder, "a.txt"), content: "x" } }],
      }),
    );
    const plan = await runner.previewSpec(wf, {}, { policyContext: policy });
    expect(plan.steps[0]?.decision).toBe("allow");
    answers.push(false);
    const out = await runSavedTask(wf, {}, deps());
    expect(out.ran).toBe(false);
    expect(asks).toHaveLength(1);
    expect(asks[0]?.detail).toContain("no preview possible");
    expect(ran).toEqual([]);
  });

  it("never reads a server's files to word the question before he says OK", async () => {
    did("remote", { action: "run", machine: "pve", command: "uptime" }, OUTSIDE);
    const wf = await saveTask(
      cleanup({
        name: "Push config",
        params: [],
        steps: [
          {
            tool: "remote",
            args: { action: "write_file", machine: "pve", path: "/etc/app.conf", content: "a=1" },
          },
        ],
      }),
    );
    remoteLookCalls.length = 0;
    answers.push(false);
    const out = await runSavedTask(wf, {}, deps());
    expect(out.ran).toBe(false);
    // Nothing here can be listed, so the one question is the summary; nothing was read before it.
    expect(asks).toHaveLength(1);
    expect(remoteLookCalls).toEqual([]);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)("does not say he refused when nobody could answer", async () => {
    const wf = await savedCleanup();
    answers.push(false);
    let open = true;
    const out = await runSavedTask(wf, { folder }, deps({ canAsk: () => open }));
    open = false;
    expect(out.ran === false && out.reason).toBe("I didn't get a yes, so I changed nothing");
  });
});

describe("the follow-through check", () => {
  it("reads 'Not run: ...' as not done", async () => {
    const finished: boolean[] = [];
    const host = { ...saveHost(), finished: (d: { ok: boolean }) => finished.push(d.ok) };
    const run = guarded(
      host as ToolHost,
      "workflow:x",
      () => "x",
      async () => "Not run: he said no.",
    );
    await run({});
    expect(finished).toEqual([false]);
  });
});

describe("describeSavedTaskRun", () => {
  const spec = (n: number): WorkflowSpec =>
    ({
      name: "Clean",
      steps: Array.from({ length: n }, (_v, i) => ({ id: `s${i}`, tool: "run_command" })),
    }) as unknown as WorkflowSpec;
  const result = (
    steps: { ok: boolean; output?: string; reason?: string }[],
  ): Parameters<typeof describeSavedTaskRun>[1] =>
    ({
      ok: true,
      stepResults: steps.map((s, i) => ({ stepId: `s${i}`, index: i, repaired: false, ...s })),
    }) as unknown as Parameters<typeof describeSavedTaskRun>[1];

  it("collapses newlines, cuts one output at 300 characters and marks a failed step", () => {
    const text = describeSavedTaskRun(
      spec(2),
      result([
        { ok: true, output: `line one\nline two ${"x".repeat(400)}` },
        { ok: false, reason: "it broke" },
      ]),
    );
    const [head, first, second] = text.split("\n");
    expect(head).toBe('Ran the saved task "Clean": 1 of 2 steps done.');
    expect(first?.startsWith("1. run_command: done — line one line two xxx")).toBe(true);
    expect((first ?? "").length).toBeLessThanOrEqual("1. run_command: done — ".length + 300);
    expect(second).toBe("2. run_command: failed — it broke");
  });

  it("never exceeds 1,500 characters, whatever the number of steps", () => {
    const steps = Array.from({ length: 60 }, () => ({ ok: true, output: "y".repeat(500) }));
    const text = describeSavedTaskRun(spec(60), result(steps));
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text).toMatch(/…and \d+ more steps\.$/);
  });
});

describe("a failing check stops the task, and he is told so (N6)", () => {
  async function checkThenDelete(): Promise<WorkflowSpec> {
    did("run_command", { command: "df -h" }, OUTSIDE);
    return saveTask(
      cleanup({
        name: "Check then clean",
        steps: [
          { tool: "run_command", args: { command: "df -h '{{folder}}'" } },
          { tool: "run_command", args: { command: "find '{{folder}}' -name '*.tmp' -delete" } },
        ],
      }),
    );
  }

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "lists every step in order and marks the one that only looks",
    async () => {
      const wf = await checkThenDelete();
      await runSavedTask(wf, { folder }, deps());
      const detail = asks.find((a) => a.title.startsWith("Run "))?.detail ?? "";
      const check = detail.indexOf("df -h");
      const del = detail.indexOf("-delete");
      expect(check).toBeGreaterThan(-1);
      expect(del).toBeGreaterThan(check);
      expect(detail).toContain("(only looks; if it fails, the task stops here)");
      // Only the check carries the marker.
      expect(detail.match(/only looks/g)).toHaveLength(1);
      expect(detail).toMatch(/3 items/);
    },
  );

  async function deleteCheckDelete(): Promise<WorkflowSpec> {
    did("run_command", { command: "df -h" }, OUTSIDE);
    return saveTask(
      cleanup({
        name: "Two deletes and a check",
        steps: [
          { tool: "run_command", args: { command: "find '{{folder}}' -name '*.tmp' -delete" } },
          { tool: "run_command", args: { command: "df -h '{{folder}}'" } },
          { tool: "run_command", args: { command: "find '{{folder}}' -name '*.part' -delete" } },
        ],
      }),
    );
  }

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "keeps a failed preview in step order, beside the check that guards what follows",
    async () => {
      const wf = await deleteCheckDelete();
      failOn = "*.tmp' -print";
      answers.push(false);
      await runSavedTask(wf, { folder }, deps());
      const detail = asks.find((a) => a.title.startsWith("Run "))?.detail ?? "";
      const a = detail.indexOf("*.tmp");
      const check = detail.indexOf("df -h");
      const b = detail.indexOf("*.part");
      expect(a).toBeGreaterThan(-1);
      expect(check).toBeGreaterThan(a);
      expect(b).toBeGreaterThan(check);
      expect(detail.slice(a, check)).toMatch(/preview failed/);
    },
  );

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "still lists the checks in place when every preview failed",
    async () => {
      const wf = await deleteCheckDelete();
      failOn = "-print";
      answers.push(false);
      await runSavedTask(wf, { folder }, deps());
      const detail = asks.find((a) => a.title.startsWith("Run "))?.detail ?? "";
      expect(detail.match(/preview failed/g)).toHaveLength(2);
      expect(detail).toContain("(only looks; if it fails, the task stops here)");
      expect(detail.indexOf("*.tmp")).toBeLessThan(detail.indexOf("df -h"));
      expect(detail.indexOf("df -h")).toBeLessThan(detail.indexOf("*.part"));
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "names the failed step and the one that did not run, and still reads as failed",
    async () => {
      const wf = await checkThenDelete();
      failOn = "df -h";
      const out = await runSavedTask(wf, { folder }, deps());
      if (!out.ran) throw new Error("expected a run");
      expect(out.result.ok).toBe(false);
      const text = describeSavedTaskFailure(wf, { folder }, out.result);
      expect(text).toMatch(/^That failed at step 1 of 2 \(run_command: df -h /);
      expect(text).toMatch(/: it broke\. Not run: step 2 \(run_command: find /);
      expect(looksLikeFailedResult(text)).toBe(true);
      expect(deletions()).toHaveLength(0);
    },
  );
});

describe("a blank that fills a path must be a full path (9j P1)", () => {
  const notRunReason = (out: Awaited<ReturnType<typeof runSavedTask>>): string =>
    out.ran ? "RAN" : out.reason;

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "refuses a relative folder with nothing listed or asked",
    async () => {
      const wf = await savedCleanup();
      const out = await runSavedTask(wf, { folder: "Downloads" }, deps());
      expect(notRunReason(out)).toBe(
        `the value for "folder" must be a full path, like ${folder}, not "Downloads".`,
      );
      expect(ran).toEqual([]);
      expect(asks).toEqual([]);
    },
  );

  it("uses a stock example when the blank has none", async () => {
    const wf = await savedCleanup({
      params: [{ name: "folder", type: "string", description: "Where to clean" }],
    });
    const out = await runSavedTask(wf, { folder: "Downloads" }, deps());
    expect(notRunReason(out)).toBe(
      `the value for "folder" must be a full path, like ${join(homedir(), "Downloads")}, not "Downloads".`,
    );
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "refuses ~ as a start, since single quotes keep it from being expanded",
    async () => {
      const wf = await savedCleanup();
      const out = await runSavedTask(wf, { folder: "~/Downloads" }, deps());
      expect(notRunReason(out)).toMatch(/must be a full path.*not "~\/Downloads"/);
      expect(ran).toEqual([]);
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "refuses a drive path on Linux, where it is a relative path",
    async () => {
      const wf = await savedCleanup();
      const value = "C:/Users/you/Downloads";
      expect(
        notRunReason(await runSavedTask(wf, { folder: value }, deps({ windows: false }))),
      ).toMatch(/must be a full path/);
      // Under Windows rules a drive path is full; a Windows local command can't hold a blank
      // yet (I2), so no saved task reaches this, but the rule stays as written.
      expect(isFullPath(value, true)).toBe(true);
    },
  );

  it("refuses a drive path for a remote step, even on Windows", async () => {
    did("remote", { action: "run", machine: "pve", command: "uptime" }, OUTSIDE);
    const wf = await saveTask(
      cleanup({
        name: "Prune remote",
        params: [{ name: "folder", type: "string", description: "Where", example: "/srv/x" }],
        steps: [
          {
            tool: "remote",
            args: {
              action: "run",
              machine: "pve",
              command: "find '{{folder}}' -name '*.zst' -delete",
              why: "prune",
            },
          },
        ],
      }),
    );
    const out = await runSavedTask(wf, { folder: "C:/x" }, deps({ windows: true }));
    expect(notRunReason(out)).toMatch(/must be a full path/);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)("refuses a value with a leading space", async () => {
    const wf = await savedCleanup();
    expect(notRunReason(await runSavedTask(wf, { folder: ` ${folder}` }, deps()))).toMatch(
      /must be a full path/,
    );
  });

  it.skipIf(WINDOWS_TEMP_PATHS)("runs a full path as before", async () => {
    const wf = await savedCleanup();
    const out = await runSavedTask(wf, { folder }, deps());
    expect(out.ran).toBe(true);
    expect(deletions()).toHaveLength(1);
  });

  it("does not ask a blank that is no path to be one", async () => {
    did("run_command", { command: "echo hi" }, OUTSIDE);
    const wf = await saveTask(
      cleanup({
        name: "Say it",
        params: [{ name: "word", type: "string", description: "What", example: "hi" }],
        steps: [{ tool: "run_command", args: { command: "echo '{{word}}'" } }],
      }),
    );
    expect((await runSavedTask(wf, { word: "hello" }, deps())).ran).toBe(true);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "shows her what a blank looked like last time in the tool's schema",
    async () => {
      const wf = await savedCleanup();
      const schema = savedTaskParamsSchema(wf) as {
        properties: Record<string, { description: string }>;
      };
      expect(schema.properties["folder"]?.description).toBe(
        `Where to clean (last time: ${folder})`,
      );
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "leaves a task saved before examples were kept as it was",
    async () => {
      const wf = await savedCleanup();
      const old = {
        ...wf,
        params: wf.params.map((p) => {
          const copy: Record<string, unknown> = { ...p };
          delete copy["example"];
          return copy;
        }),
      } as WorkflowSpec;
      const schema = savedTaskParamsSchema(old) as {
        properties: Record<string, { description: string }>;
      };
      expect(schema.properties["folder"]?.description).toBe("Where to clean");
    },
  );
});

describe("the result carries what the preview showed (9j P3)", () => {
  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "puts the preview's figures on the step that had one, and none on a step without",
    async () => {
      did("run_command", { command: "df -h" }, OUTSIDE);
      const wf = await saveTask(
        cleanup({
          name: "Check then clean",
          steps: [
            { tool: "run_command", args: { command: "df -h '{{folder}}'" } },
            { tool: "run_command", args: { command: "find '{{folder}}' -name '*.tmp' -delete" } },
          ],
        }),
      );
      listing = () => `107\n${44_300_000_000}\ttotal\n${folder}/a.tmp`;
      const out = await runSavedTask(wf, { folder }, deps());
      if (!out.ran) throw new Error(out.reason);
      const text = describeSavedTaskRun(wf, out.result, out.previews);
      const lines = text.split("\n");
      expect(lines[1]).not.toContain("listing showed");
      expect(lines[2]).toContain("done — it acted on what the listing showed: 107 items, 41.3 GB");
      expect(text.length).toBeLessThanOrEqual(1500);
    },
  );

  it("keeps the step's own output after the figures", () => {
    const spec = {
      name: "C",
      steps: [{ id: "s0", tool: "run_command" }],
    } as unknown as WorkflowSpec;
    const result = {
      ok: true,
      stepResults: [{ stepId: "s0", index: 0, repaired: false, ok: true, output: "removed" }],
    } as unknown as Parameters<typeof describeSavedTaskRun>[1];
    const text = describeSavedTaskRun(spec, result, new Map([["s0", "3 items, 30 B"]]));
    expect(text).toContain(
      "1. run_command: done — it acted on what the listing showed: 3 items, 30 B; removed",
    );
  });

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "never calls a local cleanup that went ahead a preview (K1)",
    async () => {
      const wf = await savedCleanup();
      const out = await runSavedTask(wf, { folder }, deps());
      if (!out.ran) throw new Error(out.reason);
      expect(deletions()).toHaveLength(1);
      const text = describeSavedTaskRun(wf, out.result, out.previews);
      expect(text).toContain("it acted on what the listing showed: 3 items");
      expect(text).not.toMatch(/preview/i);
    },
  );
});

describe("a step that changes something is never approved as only looking (C1)", () => {
  const lookPrompts = (): typeof asks => asks.filter((a) => a.title === "Let Astra look first?");
  const summaryAsk = (): (typeof asks)[number] & { risk?: string } =>
    asks.find((a) => a.title.startsWith("Run ")) ?? { title: "", detail: "", rememberable: true };
  /** One step's lines in the summary: its "- " line and what is said under it. */
  const itemOf = (detail: string, action: string): string =>
    detail.split("\n\n").find((block) => block.startsWith(`- ${action}`)) ?? "";

  it("keeps tidy_storage out of the look prompt and covers it by the one high-impact OK", async () => {
    did("self_check", {});
    did("tidy_storage", {});
    const wf = await saveTask(
      cleanup({
        name: "Check and tidy",
        params: [],
        steps: [
          { tool: "self_check", args: {} },
          { tool: "tidy_storage", args: {} },
        ],
      }),
    );
    answers.push(false);
    const refused = await runSavedTask(wf, {}, deps({ windows: false }));
    expect(refused.ran).toBe(false);
    expect(ran).not.toContain("tidy_storage");
    expect(lookPrompts().some((a) => a.detail.includes("tidy_storage"))).toBe(false);
    const summary = summaryAsk();
    expect(summary).toMatchObject({ risk: "high-impact", rememberable: false });
    expect(itemOf(summary.detail, "tidy_storage")).toContain("no preview possible");
    expect(itemOf(summary.detail, "tidy_storage")).not.toContain("only looks");
    expect(itemOf(summary.detail, "self_check")).toContain("only looks");

    // On his yes it runs, with no other question.
    asks.length = 0;
    const done = await runSavedTask(wf, {}, deps({ windows: false }));
    expect(done.ran).toBe(true);
    expect(ran).toContain("tidy_storage");
    expect(asks).toHaveLength(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("treats closing a window as a change", async () => {
    did("windows", { action: "close", window: "Notes" });
    const wf = await saveTask(
      cleanup({
        name: "Close notes",
        params: [],
        steps: [{ tool: "windows", args: { action: "close", window: "Notes" } }],
      }),
    );
    answers.push(false);
    const out = await runSavedTask(wf, {}, deps({ windows: false }));
    expect(out.ran).toBe(false);
    expect(lookPrompts()).toHaveLength(0);
    const summary = summaryAsk();
    expect(summary.risk).toBe("high-impact");
    expect(itemOf(summary.detail, "windows")).toContain("no preview possible");
    expect(summary.detail).not.toContain("only looks");
    expect(ran).toEqual([]);
  });

  it("treats a remote fetch_file as a change", async () => {
    did("remote", { action: "fetch_file", machine: "pve", path: "/etc/hosts" });
    const wf = await saveTask(
      cleanup({
        name: "Fetch hosts",
        params: [],
        steps: [
          { tool: "remote", args: { action: "fetch_file", machine: "pve", path: "/etc/hosts" } },
        ],
      }),
    );
    answers.push(false);
    const out = await runSavedTask(wf, {}, deps({ windows: false }));
    expect(out.ran).toBe(false);
    expect(lookPrompts()).toHaveLength(0);
    const summary = summaryAsk();
    expect(summary.risk).toBe("high-impact");
    expect(itemOf(summary.detail, "remote")).toContain("no preview possible");
    expect(summary.detail).not.toContain("only looks");
    expect(ran).toEqual([]);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)("still marks a read-only command as only looking", async () => {
    did("run_command", { command: "ls -la /x" }, OUTSIDE);
    const wf = await saveTask(
      cleanup({
        name: "List then clean",
        steps: [
          { tool: "run_command", args: { command: "ls -la '{{folder}}'" } },
          { tool: "run_command", args: { command: "find '{{folder}}' -name '*.tmp' -delete" } },
        ],
      }),
    );
    await runSavedTask(wf, { folder }, deps({ windows: false }));
    const detail = summaryAsk().detail;
    expect(itemOf(detail, 'run_command: command="ls -la')).toContain("only looks");
    expect(detail.match(/only looks/g)).toHaveLength(1);
  });
});
