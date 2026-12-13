/**
 * `save_task`: a confirmed task becomes a saved workflow only after he reads every exact
 * action and says yes, and a draft that does not match what she really did is refused.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTools, looksLikeFailedResult, type ToolHost } from "../src/core/agentTools.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { createFleetTools } from "../src/core/fleetTools.ts";
import { createShipTools } from "../src/core/shipTools.ts";
import { hardenFunctionsForGrammar } from "../src/core/grammarGuard.ts";
import { LlamaJsonSchemaGrammar } from "node-llama-cpp";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import { SavedTaskJournal, type LatchState } from "../src/core/savedTaskJournal.ts";
import {
  checkSaveDraft,
  createSaveTaskTool,
  type SaveTaskDraft,
} from "../src/core/savedTaskTools.ts";
import { isOfferableWorkflow } from "../src/core/savedTasks.ts";
import { deriveStepPreview } from "../src/core/savedTaskPreview.ts";
import {
  WorkflowRecorder,
  WorkflowSpecSchema,
  WorkflowStepSchema,
} from "../src/core/workflowRecorder.ts";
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

/** The tools' own parameter schemas, as the brain hands them over. */
function realToolParams(tool: string): unknown {
  const tools = {
    ...createTools(fakeHost()),
    ...createFleetTools(fakeHost(), {} as never),
    ...createShipTools(fakeHost(), {
      selfCheck: async () => ({ lines: [], storage: [], freeBytes: null }),
    } as never),
    ...createDesktopTools(fakeHost(), {} as never),
  };
  return (tools[tool] as { params?: unknown } | undefined)?.params;
}

function makeTool(getJournal: () => SavedTaskJournal = () => journal) {
  const fns = createSaveTaskTool(fakeHost(), {
    journal: getJournal,
    recorder,
    runner,
    policyContext: () => ({ workspace: join(root, "ws"), home: root }) as PolicyContext,
    toolParams: realToolParams,
    // The drafts here are POSIX commands; on a Windows PC a local one can't hold a blank (I2).
    windows: false,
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
  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "saves on yes, keeps where it came from, and becomes offerable",
    async () => {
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
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)("saves nothing on no", async () => {
    didCleanup();
    ask.mockResolvedValueOnce(false);
    expect(await makeTool()(cleanDrives())).toBe("Not saved: the user said no.");
    expect(await recorder.list()).toEqual([]);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "does not say he said no when nobody could answer (M-a)",
    async () => {
      const save = async (host: ToolHost, canAsk: (() => boolean) | undefined): Promise<string> => {
        const fns = createSaveTaskTool(host, {
          journal: () => journal,
          recorder,
          runner,
          policyContext: () => ({ workspace: join(root, "ws"), home: root }) as PolicyContext,
          toolParams: realToolParams,
          windows: false,
          ...(canAsk ? { canAsk } : {}),
        });
        const fn = fns[TOOLS.saveTask] as unknown as {
          handler: (input: unknown) => Promise<string>;
        };
        return fn.handler(cleanDrives());
      };
      didCleanup();
      ask.mockResolvedValue(false);
      const nobody = await save({ ...fakeHost(), nobodyToAsk: true }, undefined);
      expect(nobody).toBe("Not saved: nobody could answer at the PC.");
      expect(looksLikeFailedResult(nobody)).toBe(true);
      // He had walked away from this turn: the brain says so through canAsk.
      expect(await save(fakeHost(), () => false)).toBe("Not saved: nobody could answer at the PC.");
      expect(await save(fakeHost(), () => true)).toBe("Not saved: the user said no.");
      expect(await recorder.list()).toEqual([]);
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "reads as not done to the follow-through check after his no and after a refusal",
    async () => {
      didCleanup();
      ask.mockResolvedValueOnce(false);
      await makeTool()(cleanDrives());
      await makeTool()(cleanDrives({ name: "   " }));
      expect(finishedLog).toEqual([false, false]);
      await makeTool()(cleanDrives());
      expect(finishedLog).toEqual([false, false, true]);
    },
  );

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
      params: [
        { name: "folder", type: "string", description: "Where", example: "/tmp/a; rm -rf /" },
      ],
    });
    await makeTool()(draft);
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).toContain("preview not run: no usable example for folder");
    expect(detail).toContain("-delete");
    expect(executed).toEqual([]);
  });

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "says nothing matches when the listing is empty",
    async () => {
      didCleanup();
      await makeTool()(cleanDrives());
      const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
      expect(detail).toContain("nothing matches now (expected right after doing it)");
    },
  );

  // On Windows the gate reads this local POSIX listing by cmd.exe rules and asks first, by design.
  it.skipIf(process.platform === "win32")(
    "shows what the rules select today when the listing finds files",
    async () => {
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
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "names the own-machine sources the outside text came from",
    async () => {
      didCleanup();
      did("remote", { action: "run", machine: "pve", command: "uptime" });
      await makeTool()(cleanDrives());
      const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
      expect(detail).toContain("It read output from: run_command, remote on pve.");
    },
  );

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

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "refuses a blank value that carries shell syntax at run time",
    async () => {
      didCleanup();
      await makeTool()(cleanDrives());
      const wf = (await recorder.list())[0];
      expect(wf).toBeDefined();
      if (!wf) return;
      await expect(runner.preview(wf.id, { folder: "x'; rm -rf ~" })).rejects.toThrow();
      await expect(runner.preview(wf.id, { folder: "/ok/path" })).resolves.toBeDefined();
    },
  );
});

describe("checkSaveDraft", () => {
  const check = (draft: SaveTaskDraft, existing: string[] = []) =>
    checkSaveDraft(draft, journal, existing, { windows: false });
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

  it.skipIf(WINDOWS_TEMP_PATHS)("accepts the clean draft", () => {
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

  describe("a deletion she writes in a form that defeats the preview (F4)", () => {
    const cantPreview = (n: number): string =>
      `step ${n} deletes files in a form I can't preview. Write it as one plain command, find '<folder>' <tests> -delete, or rm -- '<path>' …, with no pipes, ";" or "&&", so the preview can count what it would remove.`;

    it("refuses the live 4B draft with the exact text", () => {
      expect(
        reasonOf(
          cmdDraft("rm -rf '{{folder}}'/*.iso; find '{{folder}}' -name '*.part' | xargs rm -f"),
        ),
      ).toBe(cantPreview(1));
    });

    it
      .skipIf(WINDOWS_TEMP_PATHS)
      .each([
        "find '{{folder}}' -name '*.tmp' -delete | tee x",
        "cd /tmp && rm -rf '{{folder}}'",
        "rmdir '{{folder}}'; true; echo",
        "shred '{{folder}}' && echo",
        "unlink '{{folder}}'; echo",
        "find '{{folder}}' -name '*.tmp' -exec rm {} +",
        "Remove-Item '{{folder}}' -Recurse; echo",
        "del '{{folder}}'; echo",
      ])("refuses: %s", (command) => {
      expect(reasonOf(cmdDraft(command))).toBe(cantPreview(1));
    });

    it.skipIf(WINDOWS_TEMP_PATHS)("names the step number, and applies to a remote step too", () => {
      const draft = cleanDrives({
        steps: [
          { tool: "run_command", args: { command: deleteCmd } },
          {
            tool: "remote",
            args: {
              action: "run",
              machine: "pve",
              command: "rm -rf '{{folder}}'/a; ls",
              why: "x",
            },
          },
        ],
      });
      expect(reasonOf(draft)).toBe(cantPreview(2));
    });

    it.skipIf(WINDOWS_TEMP_PATHS)(
      "still accepts a plain delete, a delete with her trailing noise, and other changes",
      () => {
        expect(check(cmdDraft(deleteCmd))).toEqual({ ok: true });
        expect(check(cmdDraft(`${deleteCmd} 2>/dev/null || true`))).toEqual({ ok: true });
        expect(check(cmdDraft("rm -rf -- '{{folder}}'"))).toEqual({ ok: true });
        const restart = cmdDraft("systemctl restart nginx", { params: [] });
        expect(check(restart)).toEqual({ ok: true });
      },
    );
  });

  describe("find with -o and no parentheses (F5)", () => {
    const ungrouped = (n: number): string =>
      `step ${n}'s find uses -o without \\( … \\) around the tests, so -delete would apply only to the last one. Put the tests inside \\( … \\).`;

    it("refuses the live 4B rule with the exact text", () => {
      expect(
        reasonOf(
          cmdDraft(
            "find '{{folder}}' -name '*.tmp' -o -name '*.part' -o -name '*.iso' -delete -print",
          ),
        ),
      ).toBe(ungrouped(1));
      expect(reasonOf(cmdDraft("find '{{folder}}' -name '*.tmp' -o -name '*.part' -delete"))).toBe(
        ungrouped(1),
      );
    });

    it
      .skipIf(WINDOWS_TEMP_PATHS)
      .each([
        "find '{{folder}}' \\( -name '*.tmp' -o -name '*.part' \\) -delete",
        "find '{{folder}}' '(' -name '*.tmp' -o -name '*.part' ')' -delete",
      ])("accepts the grouped form: %s", (command) => {
      expect(check(cmdDraft(command))).toEqual({ ok: true });
    });

    it.skipIf(WINDOWS_TEMP_PATHS)("does not read -o inside a quoted pattern as an operator", () => {
      expect(check(cmdDraft("find '{{folder}}' -name '-o' -delete"))).toEqual({ ok: true });
    });
  });

  describe("several -delete: the -o reason does not apply (N9)", () => {
    it.skipIf(WINDOWS_TEMP_PATHS)(
      "falls through to the unpreviewable-delete hint, not the -o reason",
      () => {
        const reason = reasonOf(
          cmdDraft(
            "find '{{folder}}' -name '*.tmp' -delete -o -name '*.part' -delete -o -name '*.iso' -delete",
          ),
        );
        expect(reason).not.toMatch(/uses -o without/);
        expect(reason).toMatch(/in a form I can't preview/);
      },
    );
    it("keeps the -o reason for exactly one -delete", () => {
      expect(
        reasonOf(cmdDraft("find '{{folder}}' -name '*.tmp' -o -name '*.part' -delete")),
      ).toMatch(/uses -o without/);
    });
  });

  describe("a name that is a blank's name (N3)", () => {
    const refusal = (name: string): string =>
      `the name "${name}" is a blank's name. Name the job the way he would ask for it, like "Tidy Downloads".`;
    it("refuses a name equal to a blank", () => {
      expect(reasonOf(cleanDrives({ name: "folder" }))).toBe(refusal("folder"));
    });
    it("ignores case, underscores, hyphens and spaces", () => {
      const draft = cleanDrives({
        name: "Service Name",
        params: [{ name: "service_name", type: "string", description: "Which", example: "sshd" }],
        steps: [{ tool: "run_command", args: { command: "systemctl restart '{{service_name}}'" } }],
      });
      expect(reasonOf(draft)).toBe(refusal("Service Name"));
    });
    it.skipIf(WINDOWS_TEMP_PATHS)("passes a name that describes the job", () => {
      expect(check(cleanDrives({ name: "Tidy Downloads" }))).toEqual({ ok: true });
    });
  });

  it("refuses a name already saved, ignoring case", () => {
    expect(reasonOf(cleanDrives(), ["clean DRIVES"])).toMatch(/already/);
  });
  it("refuses a name that is empty or a description that is too long", () => {
    expect(reasonOf(cleanDrives({ name: "  " }))).toMatch(/name/);
    expect(reasonOf(cleanDrives({ description: "d".repeat(401) }))).toMatch(/description/);
  });
});

describe("a refusal never shows an internal token (B4)", () => {
  it("says the source cannot be traced, in plain words", () => {
    const restored = new SavedTaskJournal();
    restored.noteLatches(OUTSIDE);
    restored.record({
      tool: "run_command",
      args: { command: "ls" },
      ok: true,
      asked: false,
      before: OUTSIDE,
      after: OUTSIDE,
    });
    const r = checkSaveDraft(cleanDrives(), restored, []);
    expect(r.ok).toBe(false);
    const reason = r.ok ? "" : r.reason;
    expect(reason).toContain(
      "something earlier in this conversation whose source I can't trace (for example, from before a restart)",
    );
    expect(reason).not.toMatch(/unattributed/i);
    expect(reason).toMatch(/fresh conversation/);
  });

  it("keeps naming a real tool by its name", () => {
    did("web_search", { query: "x" });
    const r = checkSaveDraft(cleanDrives(), journal, []);
    expect(r.ok ? "" : r.reason).toContain("(web_search)");
  });

  it("names both when both are there", () => {
    did("web_search", { query: "x" });
    journal.noteLatches(OUTSIDE);
    const r = checkSaveDraft(cleanDrives(), journal, []);
    const reason = r.ok ? "" : r.reason;
    expect(reason).toContain("web_search");
    expect(reason).not.toMatch(/unattributed/i);
  });
});

describe("save_task: the grammar lets her write real arguments (B1)", () => {
  /** node-llama-cpp's own grammar and validator, on a stand-in for the native binding. */
  function grammarFor(schema: unknown): LlamaJsonSchemaGrammar<never> {
    // The native grammar object is never used: only the schema compile and parse() run.
    const llama = { _bindings: { AddonGrammar: function AddonGrammar() {} } };
    return new LlamaJsonSchemaGrammar(llama as never, schema as never) as never;
  }
  const hardenedSaveTaskParams = (): unknown => {
    const fns = createSaveTaskTool(fakeHost(), {
      journal: () => journal,
      recorder,
      runner,
      policyContext: () => ({ workspace: join(root, "ws"), home: root }) as PolicyContext,
      toolParams: realToolParams,
    });
    return (hardenFunctionsForGrammar(fns)[TOOLS.saveTask] as { params?: unknown }).params;
  };
  const draftJson = (args: Record<string, unknown>): string =>
    JSON.stringify({
      name: "Clean",
      description: "d",
      params: [],
      steps: [{ tool: "run_command", args }],
    });

  it("accepts a step whose args hold the command", () => {
    const grammar = grammarFor(hardenedSaveTaskParams());
    expect(() =>
      grammar.parse(draftJson({ command: "find '{{folder}}' -name '*.tmp' -delete" })),
    ).not.toThrow();
    expect(() =>
      grammar.parse(draftJson({ command: "x", timeout: 5, background: true })),
    ).not.toThrow();
  });

  it("still refuses a nested object as an argument value", () => {
    const grammar = grammarFor(hardenedSaveTaskParams());
    expect(() => grammar.parse(draftJson({ command: { a: 1 } }))).toThrow();
  });
});

describe("save_task: each step's arguments fit that tool's own schema (B1)", () => {
  const stepDraft = (args: Record<string, string | number | boolean>, tool = "run_command") =>
    cleanDrives({
      params: [{ name: "folder", type: "string", description: "Where", example: folder }],
      steps: [{ tool, args }],
    });
  const okArgs = { command: "find '{{folder}}' -name '*.tmp' -delete", why: "clean" };

  it.skipIf(WINDOWS_TEMP_PATHS)("passes a correct draft", async () => {
    didCleanup();
    expect(await makeTool()(stepDraft(okArgs))).toMatch(/^Saved /);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "refuses an argument the tool does not take, saving nothing",
    async () => {
      didCleanup();
      const out = await makeTool()(stepDraft({ ...okArgs, description: "x" }));
      expect(out).toBe(
        `That failed: step 1 (run_command) has an argument "description" that run_command doesn't take.`,
      );
      expect(await recorder.list()).toEqual([]);
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)("refuses a value of the wrong type", async () => {
    didCleanup();
    const out = await makeTool()(stepDraft({ ...okArgs, why: 5 }));
    expect(out).toBe(`That failed: step 1 (run_command): "why" must be a string.`);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "fills a blank as text before checking, as the runner will fill it (M-b)",
    async () => {
      didCleanup();
      const seen: unknown[] = [];
      const toolWith = (count: { type: string }): { handler: (i: unknown) => Promise<string> } =>
        createSaveTaskTool(fakeHost(), {
          journal: () => journal,
          recorder,
          runner,
          policyContext: () => ({ workspace: join(root, "ws"), home: root }) as PolicyContext,
          windows: false,
          toolParams: (t) => {
            seen.push(t);
            return {
              type: "object",
              properties: { command: { type: "string" }, count },
              required: ["command", "count"],
            };
          },
        })[TOOLS.saveTask] as unknown as { handler: (i: unknown) => Promise<string> };
      const draft = cleanDrives({
        params: [
          { name: "folder", type: "string", description: "Where", example: folder },
          { name: "n", type: "number", description: "How many", example: "3" },
        ],
        steps: [{ tool: "run_command", args: { command: deleteCmd, count: "{{n}}" } }],
      });
      // The runner fills "{{n}}" with the text "3", so a number field would fail on every run.
      expect(await toolWith({ type: "number" }).handler(draft)).toBe(
        'That failed: step 1 (run_command): "count" must be a number.',
      );
      expect(await toolWith({ type: "string" }).handler(draft)).toMatch(/^Saved /);
      expect(seen).toContain("run_command");
    },
  );

  it("refuses a missing required argument the tool does not fill in (N5)", async () => {
    didCleanup();
    did("remote", { action: "run", machine: "pve", command: "uptime" });
    const out = await makeTool()(
      stepDraft(
        { machine: "pve", command: "find '{{folder}}' -mtime +30 -delete", why: "x" },
        "remote",
      ),
    );
    expect(out).toBe(`That failed: step 1 (remote) is missing "action", which remote needs.`);
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "lets a run_command step go without why, which the tool fills itself (N5)",
    async () => {
      didCleanup();
      expect(await makeTool()(stepDraft({ command: okArgs.command }))).toMatch(/^Saved /);
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "never says nothing changes when a step could not be checked (N5)",
    async () => {
      didCleanup();
      did("remote", { action: "run", machine: "pve", command: "uptime" });
      // The machine is not known to the runner, so the step cannot be checked.
      const out = await makeTool()(
        stepDraft(
          { action: "run", machine: "pve", command: "ls '{{folder}}'", why: "x" },
          "remote",
        ),
      );
      expect(out).toMatch(/^Saved |^Not saved/);
      const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
      expect(detail).toContain("could not be checked");
      expect(detail).not.toContain("Nothing in it changes anything.");
      expect(detail).toContain("Some steps could not be checked, so read each command.");
    },
  );

  it.skipIf(WINDOWS_TEMP_PATHS)("refuses a tool whose schema it cannot see", async () => {
    didCleanup();
    const tool = createSaveTaskTool(fakeHost(), {
      journal: () => journal,
      recorder,
      runner,
      policyContext: () => ({ workspace: join(root, "ws"), home: root }) as PolicyContext,
      toolParams: () => undefined,
      windows: false,
    })[TOOLS.saveTask] as unknown as { handler: (i: unknown) => Promise<string> };
    expect(await tool.handler(stepDraft(okArgs))).toBe(
      `That failed: step 1 uses "run_command", which I can't check, so it can't be saved.`,
    );
  });
});

describe("save_task: an example that is a whole drive (F6)", () => {
  it("does not list it at save time", async () => {
    didCleanup();
    await makeTool()(
      cleanDrives({
        params: [{ name: "folder", type: "string", description: "Where", example: "/" }],
      }),
    );
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).toContain("preview not run: no usable example for folder");
    expect(executed).toEqual([]);
  });
});

describe("save_task: a blank that fills a path must be a full path (9j P1)", () => {
  const withExample = (example: string, command = deleteCmd): SaveTaskDraft =>
    cleanDrives({
      params: [{ name: "folder", type: "string", description: "Where", example }],
      steps: [{ tool: "run_command", args: { command } }],
    });
  const reasonOf = (draft: SaveTaskDraft): string => {
    const r = checkSaveDraft(draft, journal, [], { windows: false });
    return r.ok ? "OK" : r.reason;
  };
  beforeEach(() => didCleanup());

  it.each(["Downloads", "~/Downloads", "./Downloads", "../x"])(
    "refuses the example %s for a find target",
    (example) => {
      expect(reasonOf(withExample(example))).toBe(
        `the example for "folder" must be a full path, like ${join(homedir(), "Downloads")}.`,
      );
    },
  );
  it("refuses a relative example for an rm operand", () => {
    expect(reasonOf(withExample("Downloads", "rm -rf -- '{{folder}}'"))).toMatch(
      /must be a full path/,
    );
  });
  it("accepts a full path", () => {
    expect(reasonOf(withExample("/srv/media/Downloads"))).toBe("OK");
  });
  const windowsCheck = (draft: SaveTaskDraft, windows: boolean): string => {
    const r = checkSaveDraft(draft, journal, [], { windows });
    return r.ok ? "OK" : r.reason;
  };
  it("refuses a drive path on Linux, where it is relative", () => {
    expect(windowsCheck(withExample("C:/Users/me/Downloads"), false)).toMatch(/full path/);
  });
  it("refuses a blank in a local command when this PC is Windows (I2)", () => {
    // cmd.exe does not treat ' as a quote: no blank goes inside a local command there yet.
    expect(windowsCheck(withExample("C:/Users/me/Downloads", "du -sh '{{folder}}'"), true)).toBe(
      "on Windows a blank can't be used inside a command yet, so this step can't vary. Write the value itself.",
    );
  });
  it("refuses a drive path for a remote step even on Windows", () => {
    did("remote", { action: "run", machine: "pve", command: "uptime" });
    const draft = withExample("C:/Users/me/Downloads");
    draft.steps = [
      {
        tool: "remote",
        args: { action: "run", machine: "pve", command: deleteCmd, why: "clean" },
      },
    ];
    expect(windowsCheck(draft, true)).toMatch(/full path/);
  });
  it("lets a blank that is no path stay relative", () => {
    expect(
      reasonOf(
        cleanDrives({
          params: [
            { name: "folder", type: "string", description: "Where", example: folder },
            { name: "pattern", type: "string", description: "Which", example: "tmp" },
          ],
          steps: [
            {
              tool: "run_command",
              args: { command: "find '{{folder}}' -name '*.{{pattern}}' -delete" },
            },
          ],
        }),
      ),
    ).toMatch(/single quotes/);
  });
  it.skipIf(WINDOWS_TEMP_PATHS)(
    "keeps the example in the saved blank, and old specs without one still load",
    async () => {
      const out = await makeTool()(cleanDrives());
      expect(out).toMatch(/^Saved /);
      const wf = (await recorder.list())[0];
      expect(wf?.params[0]?.example).toBe(folder);
      const oldBlank: Record<string, unknown> = { ...wf?.params[0] };
      delete oldBlank["example"];
      const old = WorkflowSpecSchema.parse({ ...wf, params: [oldBlank] });
      expect(old.params[0]?.example).toBeUndefined();
    },
  );
});

describe("save_task: the quote refusal says how to add text after a blank (9j P9)", () => {
  beforeEach(() => didCleanup());
  it("shows the form that works", () => {
    const r = checkSaveDraft(
      cleanDrives({
        steps: [{ tool: "run_command", args: { command: "test -d '{{folder}}/nope'" } }],
      }),
      journal,
      [],
      { windows: false },
    );
    expect(r).toEqual({
      ok: false,
      reason:
        "step 1 must write the blank inside single quotes, as '{{folder}}', so what is filled in cannot change the command. To add to it, put the extra part outside the quotes: '{{folder}}'/sub, not '{{folder}}/sub'.",
    });
  });
  it("accepts '{{folder}}'/nope", () => {
    expect(
      checkSaveDraft(
        cleanDrives({
          steps: [{ tool: "run_command", args: { command: "test -d '{{folder}}'/nope" } }],
        }),
        journal,
        [],
        { windows: false },
      ),
    ).toEqual({ ok: true });
  });
  it("derives the same preview for '{{folder}}'/nope as for '{{folder}}'", () => {
    const stepOf = (command: string) =>
      WorkflowStepSchema.parse({ id: "s", tool: "run_command", args: { command } });
    const a = deriveStepPreview(stepOf("find '/x'/nope -name '*.tmp' -delete"), { windows: false });
    const b = deriveStepPreview(stepOf("find '/x/nope' -name '*.tmp' -delete"), { windows: false });
    expect(a?.kind).toBe("listing");
    expect(a && "args" in a ? a.args["command"] : "").toContain("find '/x'/nope");
    expect(b?.kind).toBe("listing");
  });
});

describe("save_task: a step without why gets a plain one (9j P10)", () => {
  it.skipIf(WINDOWS_TEMP_PATHS)(
    "saves 'Part of the saved task' and shows no internal id",
    async () => {
      didCleanup();
      await makeTool()(cleanDrives());
      const wf = (await recorder.list())[0];
      expect(wf?.steps[0]?.args["why"]).toBe('Part of the saved task "Clean drives".');
      const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
      expect(detail).not.toMatch(/workflow:.*:step-/);
    },
  );
  it.skipIf(WINDOWS_TEMP_PATHS)("keeps a why the draft gave", async () => {
    didCleanup();
    await makeTool()(
      cleanDrives({
        steps: [{ tool: "run_command", args: { command: deleteCmd, why: "clean up" } }],
      }),
    );
    expect((await recorder.list())[0]?.steps[0]?.args["why"]).toBe("clean up");
  });
});

describe("save_task: what can't vary, and what changes (C1)", () => {
  const reasonOf = (draft: SaveTaskDraft): string => {
    const r = checkSaveDraft(draft, journal, [], { windows: false });
    return r.ok ? "OK" : r.reason;
  };
  const cantVary = (key: string): string =>
    `step 1 uses a blank for "${key}", which a saved task can't vary. Write the value itself.`;
  const blank = (name: string, example: string): NonNullable<SaveTaskDraft["params"]> => [
    { name, type: "string", description: "d", example },
  ];
  beforeEach(() => {
    did("remote", { action: "run", machine: "pve", command: "uptime" });
  });

  it("refuses a blank as a remote step's action", () => {
    expect(
      reasonOf(
        cleanDrives({
          params: blank("act", "run"),
          steps: [{ tool: "remote", args: { action: "{{act}}", machine: "pve", command: "ls" } }],
        }),
      ),
    ).toBe(cantVary("action"));
  });

  it("refuses a blank as the machine", () => {
    expect(
      reasonOf(
        cleanDrives({
          params: blank("box", "pve"),
          steps: [{ tool: "remote", args: { action: "run", machine: "{{box}}", command: "ls" } }],
        }),
      ),
    ).toBe(cantVary("machine"));
  });

  it("refuses a blank as the tool", () => {
    expect(
      reasonOf(
        cleanDrives({
          params: blank("which", "run_command"),
          steps: [{ tool: "{{which}}", args: { command: "ls" } }],
        }),
      ),
    ).toBe(cantVary("tool"));
  });

  it("refuses a blank in any remote argument but command and path", () => {
    expect(
      reasonOf(
        cleanDrives({
          params: blank("text", "a=1"),
          steps: [
            {
              tool: "remote",
              args: { action: "write_file", machine: "pve", path: "/etc/x", content: "{{text}}" },
            },
          ],
        }),
      ),
    ).toBe(cantVary("content"));
  });

  it("still lets a remote command and path take a blank", () => {
    expect(
      reasonOf(
        cleanDrives({
          params: blank("folder", "/srv/x"),
          steps: [
            {
              tool: "remote",
              args: { action: "run", machine: "pve", command: "ls '{{folder}}'", why: "look" },
            },
            { tool: "remote", args: { action: "read_file", machine: "pve", path: "{{folder}}" } },
          ],
        }),
      ),
    ).toBe("OK");
  });

  it("never says nothing changes for a self_check and tidy_storage task", async () => {
    did("self_check", {});
    did("tidy_storage", {});
    const out = await makeTool()(
      cleanDrives({
        name: "Check and tidy",
        params: [],
        steps: [
          { tool: "self_check", args: {} },
          { tool: "tidy_storage", args: {} },
        ],
      }),
    );
    expect(out).toMatch(/^Saved /);
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).not.toContain("Nothing in it changes anything.");
    expect(detail).toContain("tidy_storage");
    expect(detail).toContain("no preview possible");
  });

  it("says nothing changes for a task that only reads", async () => {
    const notes = join(root, "ws", "notes.txt");
    did("self_check", {});
    did("read_file", { path: notes });
    await makeTool()(
      cleanDrives({
        name: "Check and look",
        params: [],
        steps: [
          { tool: "self_check", args: {} },
          { tool: "read_file", args: { path: notes } },
        ],
      }),
    );
    const detail = (ask.mock.calls[0]?.[0] as { detail: string }).detail;
    expect(detail).toContain("Nothing in it changes anything.");
  });
});

describe("save_task: blanks inside commands (I2, M-c)", () => {
  const reasonOn = (draft: SaveTaskDraft, windows: boolean): string => {
    const r = checkSaveDraft(draft, journal, [], { windows });
    return r.ok ? "OK" : r.reason;
  };
  const local = (command: string): SaveTaskDraft =>
    cleanDrives({ steps: [{ tool: "run_command", args: { command } }] });
  const remote = (command: string): SaveTaskDraft =>
    cleanDrives({
      steps: [{ tool: "remote", args: { action: "run", machine: "pve", command, why: "x" } }],
    });
  beforeEach(() => {
    didCleanup();
    did("remote", { action: "run", machine: "pve", command: "uptime" });
  });

  it.skipIf(WINDOWS_TEMP_PATHS)(
    "refuses a blank in a local command on Windows, and allows it on Linux and for a remote step",
    () => {
      const windowsText =
        "on Windows a blank can't be used inside a command yet, so this step can't vary. Write the value itself.";
      expect(reasonOn(local(deleteCmd), true)).toBe(windowsText);
      expect(reasonOn(local(deleteCmd), false)).toBe("OK");
      expect(reasonOn(remote(deleteCmd), true)).toBe("OK");
    },
  );

  it("still lets a Windows local command without a blank be saved", () => {
    expect(
      reasonOn(
        cleanDrives({ params: [], steps: [{ tool: "run_command", args: { command: "dir" } }] }),
        true,
      ),
    ).toBe("OK");
  });

  const runsAnother = (word: string): string =>
    `step 1 puts a blank inside a command that runs another command (${word}), where quotes don't protect it.`;

  it.skipIf(WINDOWS_TEMP_PATHS).each([
    ["sh -c 'du -sh \"$1\"' sh '{{folder}}'", "sh -c"],
    ["bash -c 'ls' '{{folder}}'", "bash -c"],
    ["bash -lc 'ls' '{{folder}}'", "bash -c"],
    ["zsh -c 'ls' '{{folder}}'", "zsh -c"],
    ["dash -c 'ls' '{{folder}}'", "dash -c"],
    ["fish -c 'ls' '{{folder}}'", "fish -c"],
    ["eval ls '{{folder}}'", "eval"],
    ["echo '{{folder}}' | xargs du -sh", "xargs"],
    ["ssh pve du -sh '{{folder}}'", "ssh"],
    ["su -c 'ls' root '{{folder}}'", "su -c"],
    ["sudo du -sh '{{folder}}'", "sudo"],
    ["/usr/bin/sudo du -sh '{{folder}}'", "sudo"],
    ["cd /tmp && sudo du -sh '{{folder}}'", "sudo"],
    ["env LANG=C du -sh '{{folder}}'", "env"],
    ["nohup du -sh '{{folder}}'", "nohup"],
    ["timeout 60 du -sh '{{folder}}'", "timeout"],
    ["watch du -sh '{{folder}}'", "watch"],
    ["nice ssh pve du -sh '{{folder}}'", "nice"],
    ["doas du -sh '{{folder}}'", "doas"],
    ["{ sudo du -sh '{{folder}}'; }", "sudo"],
    ["if true; then sudo du -sh '{{folder}}'; fi", "sudo"],
    ["! sudo du -sh '{{folder}}'", "sudo"],
    ["find '{{folder}}' -name '*.tmp' -exec ls -l {} +", "find -exec"],
    ["find '{{folder}}' -name '*.tmp' -execdir ls -l {} +", "find -execdir"],
    ["find '{{folder}}' -name '*.tmp' -ok ls -l {} \\;", "find -ok"],
    // A redirection before the program does not hide it (R1).
    [">/dev/null ssh pve du -sh '{{folder}}'", "ssh"],
    ["2>/dev/null xargs -a '{{folder}}' du -sh", "xargs"],
    ["2>&1 ssh pve du -sh '{{folder}}'", "ssh"],
    [">> /tmp/log ssh pve du -sh '{{folder}}'", "ssh"],
    ["2> /tmp/log >/dev/null LANG=C sudo du -sh '{{folder}}'", "sudo"],
    ["<<EOF ssh pve du -sh '{{folder}}'", "ssh"],
    [">| /tmp/log sudo du -sh '{{folder}}'", "sudo"],
    // POSIX sh reads `x &>y` as `x &` and then `>y …`, a command of its own.
    ["true &>/dev/null ssh pve du -sh '{{folder}}'", "ssh"],
    // Only a bare `>` makes `>&` one word: a quoted one leaves `&` to end the command.
    ["echo '>'& sudo du -sh '{{folder}}'", "sudo"],
    // More shells and interpreters that run the text they are handed (R1).
    ["ksh -c 'du -sh \"$1\"' ksh '{{folder}}'", "ksh -c"],
    ["mksh -c 'ls' '{{folder}}'", "mksh -c"],
    ["ash -c 'ls' '{{folder}}'", "ash -c"],
    ["csh -c 'ls' '{{folder}}'", "csh -c"],
    ["tcsh -c 'ls' '{{folder}}'", "tcsh -c"],
    ["python3 -c 'print(1)' '{{folder}}'", "python3 -c"],
    ["python -c 'print(1)' '{{folder}}'", "python -c"],
    ["python2 -c 'print(1)' '{{folder}}'", "python2 -c"],
    ["perl -e 'print 1' '{{folder}}'", "perl -e"],
    ["perl -E 'say 1' '{{folder}}'", "perl -E"],
    ["ruby -e 'p 1' '{{folder}}'", "ruby -e"],
    ["node -e 'console.log(1)' '{{folder}}'", "node -e"],
    // Code glued to its flag, versioned names, and a shell reading its script from stdin (F1).
    ["perl -e'exec \"du -sh $ARGV[0]\"' '{{folder}}'", "perl -e"],
    ["python3 -c'import os,sys; os.system(\"du -sh \"+sys.argv[1])' '{{folder}}'", "python3 -c"],
    ["ruby -e'system \"du -sh \"+ARGV[0]' '{{folder}}'", "ruby -e"],
    [
      "node --eval='require(\"child_process\").execSync(\"du -sh \"+process.argv[1])' '{{folder}}'",
      "node --eval",
    ],
    ["python3.12 -c 'print(1)' '{{folder}}'", "python3.12 -c"],
    ["pypy3 -c 'print(1)' '{{folder}}'", "pypy3 -c"],
    ["nodejs -e '1' '{{folder}}'", "nodejs -e"],
    ["echo 'du -sh $1' | sh -s '{{folder}}'", "sh -s"],
    // A redirection glued to the program ends its word, as the shell reads it (F4).
    ["sudo>/dev/null du -sh '{{folder}}'", "sudo"],
    ["'ssh'>/dev/null pve du -sh '{{folder}}'", "ssh"],
    // A shell or interpreter reading its program from stdin (G2).
    ["echo du -sh '{{folder}}' | sh", "sh"],
    ["echo x | python3 - '{{folder}}'", "python3 -"],
    ["echo x | bash /dev/stdin '{{folder}}'", "bash /dev/stdin"],
    // fish takes its code glued to the flag (G2).
    ["fish -c'eval du -sh $argv' '{{folder}}'", "fish -c"],
    ["fish --command='eval du -sh $argv' '{{folder}}'", "fish -c"],
    // A runner behind `builtin` or `coproc` (G2).
    ["builtin eval du -sh '{{folder}}'", "builtin"],
    ["coproc ssh pve du -sh '{{folder}}'", "ssh"],
    // A program named by a variable (G2).
    ["$SHELL -c 'eval \"du -sh $1\"' _ '{{folder}}'", "$SHELL"],
    ["${SHELL} -c 'eval \"du -sh $1\"' _ '{{folder}}'", "${SHELL}"],
  ])("refuses a blank in %s", (command, word) => {
    expect(reasonOn(local(command), false)).toBe(runsAnother(word));
    expect(reasonOn(remote(command), false)).toBe(runsAnother(word));
  });

  it("refuses node with -p after its script, a known false positive (F1)", () => {
    // Stopping the scan at the first plain word would let `python3 -W x -c …` through.
    expect(reasonOn(local("node '{{folder}}'/server.js -p 3000"), false)).toBe(
      runsAnother("node -p"),
    );
  });

  it("refuses ksh -c with the blank inside double quotes, by the quote rule that comes first", () => {
    expect(reasonOn(local(`ksh -c "du -sh '{{folder}}'"`), false)).toMatch(
      /^step 1 must write the blank inside single quotes/,
    );
  });

  it.skipIf(WINDOWS_TEMP_PATHS).each([
    "du -sh '{{folder}}' 2>&1",
    "du -sh '{{folder}}' >/tmp/x",
    "ls -la '{{folder}}' 2>/dev/null | wc -l",
    "du -sh '{{folder}}' >&2",
    "python3 '{{folder}}'/tidy.py",
    "du -sh '{{folder}}'>/tmp/x",
    "echo 'a>b' '{{folder}}'",
    // A named script file is a script, not text it runs (G2).
    "sh ./script.sh '{{folder}}'",
    "python3 /opt/x.py '{{folder}}'",
    "du -sh '{{folder}}'",
    "find '{{folder}}' -name '*.tmp' -delete",
    "du -sh '{{folder}}'; echo hi | wc -l",
  ])("does not take a redirection or a script for a runner: %s", (command) => {
    expect(reasonOn(local(command), false)).toBe("OK");
  });

  it.each([
    "sudo rm -rf '{{folder}}'",
    "echo '{{folder}}' | xargs rm -rf",
    "2>/dev/null sudo rm -rf '{{folder}}'",
  ])("gives a deletion through a runner the reason that says how to write it: %s", (command) => {
    expect(reasonOn(local(command), false)).toMatch(
      /^step 1 deletes files in a form I can't preview\./,
    );
    expect(reasonOn(remote(command), false)).toMatch(
      /^step 1 deletes files in a form I can't preview\./,
    );
  });

  it
    .skipIf(WINDOWS_TEMP_PATHS)
    .each([
      "find '{{folder}}' -name 'env' -delete",
      "du -sh '{{folder}}' --exclude=sudo",
      "ls -la '{{folder}}'",
    ])("does not mistake a word in another place for a runner: %s", (command) => {
    expect(reasonOn(local(command), false)).toBe("OK");
  });

  it("leaves a runner without a blank alone", () => {
    expect(
      reasonOn(
        cleanDrives({
          params: [],
          steps: [{ tool: "run_command", args: { command: "sudo apt update" } }],
        }),
        false,
      ),
    ).toBe("OK");
  });
});
