/**
 * `save_task`: a confirmed task becomes a saved workflow only after he reads every exact
 * action and says yes, and a draft that does not match what she really did is refused.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import { SavedTaskJournal, type LatchState } from "../src/core/savedTaskJournal.ts";
import {
  checkSaveDraft,
  createSaveTaskTool,
  type SaveTaskDraft,
} from "../src/core/savedTaskTools.ts";
import { isOfferableWorkflow } from "../src/core/savedTasks.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";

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
let executed: string[];
let finishedLog: boolean[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astra-save-task-"));
  folder = join(root, "ws", "old");
  await mkdir(join(root, "data"), { recursive: true });
  await mkdir(join(root, "ws"), { recursive: true });
  recorder = new WorkflowRecorder({ dataDir: join(root, "data") });
  executed = [];
  finishedLog = [];
  runner = new WorkflowRunner({
    recorder,
    workspaceDir: join(root, "ws"),
    stepExecutor: async ({ renderedArgs }) => {
      executed.push(String(renderedArgs["command"] ?? ""));
      return { ok: true, output: "" };
    },
  });
  journal = new SavedTaskJournal();
  ask = vi.fn(async () => true);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function did(tool: string, args: Record<string, unknown>, after: LatchState = OFF): void {
  journal.record({ tool, args, ok: true, asked: false, before: OFF, after });
}

function fakeHost(): ToolHost {
  return {
    policy: () => ({ workspace: join(root, "ws"), home: root }) as PolicyContext,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    ask: ask as unknown as ToolHost["ask"],
    step: () => 1,
    finished: (done) => finishedLog.push(done.ok),
  };
}

function makeTool(getJournal: () => SavedTaskJournal = () => journal) {
  const fns = createSaveTaskTool(fakeHost(), {
    journal: getJournal,
    recorder,
    runner,
    policyContext: () => ({ workspace: join(root, "ws"), home: root }) as PolicyContext,
  });
  const fn = fns[TOOLS.saveTask] as unknown as { handler: (input: unknown) => Promise<string> };
  return (draft: unknown) => fn.handler(draft);
}

const deleteCmd = "find '{{folder}}' -name '*.tmp' -delete";

function cleanDrives(over: Partial<SaveTaskDraft> = {}): SaveTaskDraft {
  return {
    name: "Clean drives",
    description: "Delete temp files in a folder",
    params: [{ name: "folder", type: "string", description: "Where to clean", example: folder }],
    steps: [{ tool: "run_command", args: { command: deleteCmd } }],
    ...over,
  };
}

/** She really did it: a command that read his own machine, turning outside text on. */
function didCleanup(): void {
  did("run_command", { command: `find '${folder}' -name '*.tmp' -delete` }, OUTSIDE);
}

describe("save_task", () => {
  it("saves on yes, keeps where it came from, and becomes offerable", async () => {
    didCleanup();
    const out = await makeTool()(cleanDrives());
    expect(out).toMatch(/^Saved "Clean drives"/);
    const wf = (await recorder.list()).find((w) => w.name === "Clean drives");
    expect(wf).toBeDefined();
    if (!wf) return;
    expect([
      wf.status,
      wf.provenanceClass,
      wf.savedTask?.ownMachineOutsideText,
      isOfferableWorkflow(wf),
    ]).toEqual(["active", "outside_tainted", true, true]);
    const asked = ask.mock.calls[0]?.[0] as {
      detail: string;
      rememberable: boolean;
      title: string;
    };
    expect(asked).toMatchObject({ rememberable: false, title: 'Save "Clean drives" as a task?' });
    expect(asked.detail).toContain("-delete");
    expect(asked.detail).toContain("offered as a task from now on");
    expect(asked.detail).toContain("It read output from");
    // Nothing was deleted: only the read-only listing ran.
    expect(executed.some((c) => c.includes("-delete"))).toBe(false);
    expect(executed.some((c) => c.includes("-print"))).toBe(true);
  });

  it("saves nothing on no", async () => {
    didCleanup();
    ask.mockResolvedValueOnce(false);
    expect(await makeTool()(cleanDrives())).toBe("Not saved: the user said no.");
    expect(await recorder.list()).toEqual([]);
  });

  it("reads as not done to the follow-through check after his no and after a refusal", async () => {
    didCleanup();
    ask.mockResolvedValueOnce(false);
    await makeTool()(cleanDrives());
    await makeTool()(cleanDrives({ name: "   " }));
    expect(finishedLog).toEqual([false, false]);
    await makeTool()(cleanDrives());
    expect(finishedLog).toEqual([false, false, true]);
  });

  it("shows the machine and the command template when a blank has no example", async () => {
    didCleanup();
    did("remote", { action: "run", machine: "pve", command: "uptime" });
    await makeTool()(
      cleanDrives({
        params: [{ name: "folder", type: "string", description: "Where" }],
        steps: [
          {
            tool: "remote",
            args: {
              action: "run",
              machine: "pve",
              command: "find '{{folder}}' -name '*.zst' -delete",
              why: "old",
            },
          },
        ],
      }),
    );
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).toContain('machine="pve"');
    expect(detail).toContain("find '{{folder}}' -name '*.zst' -delete");
  });

  it("removes the proposal when the question itself fails", async () => {
    didCleanup();
    ask.mockRejectedValueOnce(new Error("nobody there"));
    expect(await makeTool()(cleanDrives())).toMatch(/^That failed:/);
    expect(await recorder.list()).toEqual([]);
  });

  it("says the preview was not run when a blank has no usable example", async () => {
    didCleanup();
    const draft = cleanDrives({
      params: [{ name: "folder", type: "string", description: "Where", example: "a; rm -rf /" }],
    });
    await makeTool()(draft);
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).toContain("preview not run: no usable example for folder");
    expect(detail).toContain("-delete");
    expect(executed).toEqual([]);
  });

  it("says nothing matches when the listing is empty", async () => {
    didCleanup();
    await makeTool()(cleanDrives());
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).toContain("nothing matches now (expected right after doing it)");
  });

  it("shows what the rules select today when the listing finds files", async () => {
    didCleanup();
    runner = new WorkflowRunner({
      recorder,
      workspaceDir: join(root, "ws"),
      // What run_command hands back for the one-line find listing.
      stepExecutor: async () => ({
        ok: true,
        output: `Exit code 0 (success).\n2\n4096\ttotal\n${folder}/a.tmp\n${folder}/b.tmp\n`,
      }),
    });
    await makeTool()(cleanDrives());
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).toContain("2 items, 4.0 KB");
    expect(detail).toContain(`${folder}/a.tmp`);
  });

  it("names the own-machine sources the outside text came from", async () => {
    didCleanup();
    did("remote", { action: "run", machine: "pve", command: "uptime" });
    await makeTool()(cleanDrives());
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).toContain("It read output from: run_command, remote on pve.");
  });

  it("refuses a latch with no own-machine call to blame, read at call time", async () => {
    did("run_command", { command: `find '${folder}' -name '*.tmp' -delete` });
    const live = new SavedTaskJournal();
    live.record({
      tool: "run_command",
      args: { command: `find '${folder}' -name '*.tmp' -delete` },
      ok: true,
      asked: false,
      before: OFF,
      after: OFF,
    });
    // The latch turns on after the last call, outside any tool: the closure notes it fresh.
    let latch: LatchState = OFF;
    const tool = makeTool(() => {
      live.noteLatches(latch);
      return live;
    });
    latch = { ...OFF, audio: true };
    expect(await tool(cleanDrives())).toMatch(/fresh conversation/);
    expect(await recorder.list()).toEqual([]);
  });

  it("refuses a blank value that carries shell syntax at run time", async () => {
    didCleanup();
    await makeTool()(cleanDrives());
    const wf = (await recorder.list())[0];
    expect(wf).toBeDefined();
    if (!wf) return;
    await expect(runner.preview(wf.id, { folder: "x'; rm -rf ~" })).rejects.toThrow();
    await expect(runner.preview(wf.id, { folder: "/ok/path" })).resolves.toBeDefined();
  });
});

describe("checkSaveDraft", () => {
  const check = (draft: SaveTaskDraft, existing: string[] = []) =>
    checkSaveDraft(draft, journal, existing);
  const reasonOf = (draft: SaveTaskDraft, existing: string[] = []): string => {
    const r = check(draft, existing);
    return r.ok ? "OK" : r.reason;
  };
  const cmdDraft = (command: string, over: Partial<SaveTaskDraft> = {}): SaveTaskDraft =>
    cleanDrives({ steps: [{ tool: "run_command", args: { command } }], ...over });

  beforeEach(() => {
    didCleanup();
    did("remote", { action: "run", machine: "pve", command: "uptime" });
  });

  it("accepts the clean draft", () => {
    expect(check(cleanDrives())).toEqual({ ok: true });
  });

  it("refuses a foreign source with the fresh-conversation advice", () => {
    did("web_search", { query: "x" });
    expect(reasonOf(cleanDrives())).toMatch(
      /^this conversation read text from outside your own machines \(web_search\).*fresh conversation/,
    );
  });
  it.each([
    [
      "tool never used",
      cleanDrives({ steps: [{ tool: "write_file", args: { path: "a" } }], params: [] }),
      /write_file/,
    ],
    [
      "machine never used",
      cleanDrives({
        steps: [{ tool: "remote", args: { action: "run", machine: "nas", command: "df" } }],
        params: [],
      }),
      /nas/,
    ],
    ["unquoted blank", cmdDraft("find {{folder}} -delete"), /'\{\{folder\}\}'/],
    [
      "blank between empty quotes",
      cmdDraft("find ''{{folder}}'' -name x -delete"),
      /single quotes/,
    ],
    [
      "blank between two quoted pieces",
      cmdDraft("find '/a/'{{folder}}'/b' -delete"),
      /single quotes/,
    ],
    ["blank in double quotes", cmdDraft('find "{{folder}}" -delete'), /single quotes/],
    ["blank after an escaped quote", cmdDraft("find \\'{{folder}}' -delete"), /single quotes/],
    ["undeclared blank", cmdDraft("find '{{x}}' -delete", { params: [] }), /x/],
    ["declared but unused", cmdDraft("echo hi"), /folder/],
    [
      "too many steps",
      cleanDrives({
        steps: Array.from({ length: 61 }, () => ({
          tool: "run_command",
          args: { command: "echo" },
        })),
        params: [],
      }),
      /60/,
    ],
    ["401-char command", cmdDraft(`echo ${"a".repeat(396)}`, { params: [] }), /400/],
    [
      "secret in a command",
      cmdDraft("curl -H 'Authorization: Bearer sk-abc123def456ghi789jkl012' https://x", {
        params: [],
      }),
      /secret/i,
    ],
    [
      "a recorded task step",
      cleanDrives({ steps: [{ tool: "workflow:x", args: {} }], params: [] }),
      /workflow:x/,
    ],
    [
      "too many blanks",
      cleanDrives({
        params: Array.from({ length: 25 }, (_v, i) => ({
          name: `p${i}`,
          type: "string" as const,
          description: "d",
        })),
      }),
      /24/,
    ],
    [
      "bad blank name",
      cleanDrives({ params: [{ name: "__proto__", type: "string", description: "d" }] }),
      /__proto__/,
    ],
  ])("refuses: %s", (_n, draft, reason) => {
    expect(reasonOf(draft)).toMatch(reason);
  });

  it("refuses a name already saved, ignoring case", () => {
    expect(reasonOf(cleanDrives(), ["clean DRIVES"])).toMatch(/already/);
  });
  it("refuses a name that is empty or a description that is too long", () => {
    expect(reasonOf(cleanDrives({ name: "  " }))).toMatch(/name/);
    expect(reasonOf(cleanDrives({ description: "d".repeat(401) }))).toMatch(/description/);
  });
});
