import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { compileSafeRegex } from "../src/core/safeRegex.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  FOREIGN_TEXT_TOOLS,
  isOfferableWorkflow,
  OWN_MACHINE_TOOLS,
  SAVED_TASK_PARAM_PATTERN,
  withSavedTaskMarker,
} from "../src/core/savedTasks.ts";
import { WorkflowRecorder, type WorkflowSpec } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";

const RATIFIED = "2026-01-01T00:00:00.000Z";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function base(over: Partial<WorkflowSpec> & { id?: string } = {}): WorkflowSpec {
  const id = over.id ?? "wf-base";
  const steps = [
    {
      id: "s1",
      tier: "os_api",
      tool: "read_file",
      args: { path: "/tmp/a" },
      capability: "read_workspace",
    },
  ] as unknown as WorkflowSpec["steps"];
  return {
    schemaVersion: 2,
    id,
    slug: id.replace(/^wf-/, ""),
    name: `Read Brain Note ${id.replace(/^wf-/, "")}`,
    description: "",
    mode: "agent_run",
    status: "active",
    version: 1,
    revisions: [
      {
        version: 1,
        createdAt: RATIFIED,
        digest: "0".repeat(64),
        reason: "test",
        createdBy: "user",
        preChecks: [],
        steps,
        requiredCapabilities: ["read_workspace"],
      },
    ],
    preChecks: [],
    steps,
    params: [],
    paramsSchema: { type: "object", properties: {}, required: [] },
    requiredCapabilities: ["read_workspace"],
    provenanceClass: "owner_direct",
    createdAt: RATIFIED,
    updatedAt: RATIFIED,
    ...over,
  } as WorkflowSpec;
}

function tainted(opts: {
  marker?: { own: boolean };
  ratifiedAt?: string;
  id?: string;
}): WorkflowSpec {
  const wf = base({
    id: opts.id ?? "wf-tainted",
    provenanceClass: "outside_tainted",
    ratifiedAt: RATIFIED,
  });
  const marked = opts.marker ? withSavedTaskMarker(wf, opts.marker.own) : wf;
  return opts.ratifiedAt ? { ...marked, ratifiedAt: opts.ratifiedAt } : marked;
}

function editedAfterMarking(wf: WorkflowSpec): WorkflowSpec {
  const steps = wf.steps.map((s) => ({ ...s, args: { path: "/etc/other" } }));
  return { ...wf, steps };
}

describe("saved-task marker and offering", () => {
  it.each([
    ["owner_direct active", base({}), true],
    ["outside_tainted ratified, own-machine marker", tainted({ marker: { own: true } }), true],
    ["outside_tainted ratified, no marker (today)", tainted({}), false],
    ["outside_tainted, marker own=false", tainted({ marker: { own: false } }), false],
    [
      "marker digest stale after a step edit",
      editedAfterMarking(tainted({ marker: { own: true } })),
      false,
    ],
    [
      "ratifiedAt differs from approvedAt",
      tainted({ marker: { own: true }, ratifiedAt: "2026-01-02T00:00:00.000Z" }),
      false,
    ],
    ["proposed", base({ status: "proposed" }), false],
    ["untrusted", base({ untrusted: true }), false],
    ["imported and unratified", base({ imported: true, ratifiedAt: null }), false],
  ])("%s -> offerable %s", (_n, wf, expected) => {
    expect(isOfferableWorkflow(wf)).toBe(expected);
  });

  it("is no longer offerable once a blank's pattern is loosened after approval", () => {
    const wf = tainted({});
    const withBlank: WorkflowSpec = {
      ...wf,
      params: [
        {
          name: "folder",
          type: "string",
          description: "where",
          required: true,
          pattern: SAVED_TASK_PARAM_PATTERN,
        },
      ],
    };
    const marked = withSavedTaskMarker(withBlank, true);
    expect(isOfferableWorkflow(marked)).toBe(true);
    const loosened: WorkflowSpec = {
      ...marked,
      params: marked.params.map((p) => ({ ...p, pattern: "^.*$" })),
    };
    expect(isOfferableWorkflow(loosened)).toBe(false);
  });

  it("refuses to mark a workflow he has not approved", () => {
    expect(() => withSavedTaskMarker(base({ ratifiedAt: null }), true)).toThrow();
  });

  it("keeps the marker through save and load", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "aichan-savedtask-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const recorder = new WorkflowRecorder({ dataDir });
    const wf = withSavedTaskMarker(tainted({}), true);
    await recorder.saveNew(wf);
    expect((await recorder.load(wf.id))?.savedTask).toEqual(wf.savedTask);
  });

  it("keeps the own-machine and foreign tool lists apart", () => {
    for (const t of OWN_MACHINE_TOOLS) expect(FOREIGN_TEXT_TOOLS.has(t)).toBe(false);
    expect(OWN_MACHINE_TOOLS.size).toBe(5);
    expect(FOREIGN_TEXT_TOOLS.size).toBe(16);
  });

  it("accepts a plain blank and rejects shell syntax and line breaks", () => {
    const re = new RegExp(SAVED_TASK_PARAM_PATTERN);
    expect(re.source).toBe("^[^'\"`$;&|<>\\\\\\r\\n]+$");
    expect(re.test("My Files/2024")).toBe(true);
    for (const ch of ["'", '"', "`", "$", ";", "&", "|", "<", ">", "\\", "\r", "\n"]) {
      expect(re.test(`a${ch}b`), JSON.stringify(ch)).toBe(false);
    }
    expect(re.test("")).toBe(false);
    // The runner compiles every pattern with its own checker, which this one must pass.
    expect(() => compileSafeRegex(SAVED_TASK_PARAM_PATTERN)).not.toThrow();
  });

  it("offers a marked own-machine task to her as workflow:<slug>, and not an unmarked tainted one", async () => {
    const root = await mkdtemp(join(tmpdir(), "aichan-savedtask-brain-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    const config = new ConfigStore(join(dataDir, "config.json"));
    const memory = new MemoryStore(join(dataDir, "memory.json"));
    await memory.load();
    const recorder = new WorkflowRecorder({ dataDir });
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir,
      recorder,
      policyContext: () => ({
        workspace: workspaceDir,
        home: dataDir,
        privateDirs: [dataDir],
        handsOff: config.value.handsOff,
      }),
      stepExecutor: async () => ({ ok: true, output: "ok" }),
    });
    const marked = withSavedTaskMarker(tainted({ id: "wf-marked" }), true);
    const unmarked = tainted({ id: "wf-unmarked" });
    await recorder.saveNew(marked);
    await recorder.saveNew(unmarked);

    let offered: string[] = [];
    const session = {
      prompt: async (_text: string, opts: { functions: Record<string, unknown> }) => {
        offered = Object.keys(opts.functions);
        return "";
      },
      decide: async () => ({ claimed: { value: 0 } }),
    };
    const engine = new Proxy(
      { getHistory: () => [], session: () => Promise.resolve(session) } as Record<string, unknown>,
      {
        get: (target, key: string) =>
          key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
      },
    );
    const environment: EnvironmentFacts = {
      userName: "tester",
      home: dataDir,
      workspace: workspaceDir,
      osName: "Linux",
      desktop: "none",
      commands: new Set(),
    };
    const brain = new Brain({
      config,
      memory,
      environment,
      engine: engine as unknown as LocalEngine,
      historyFile: join(dataDir, "history.json"),
      workflowRecorder: () => recorder,
      workflowRunner: () => runner,
      emit: () => undefined,
    });
    cleanups.unshift(() => brain.dispose());
    brain.send("run read brain note marked");
    await brain.whenIdle();
    expect(offered).toContain(`workflow:${marked.slug}`);
    expect(offered).not.toContain(`workflow:${unmarked.slug}`);
  });
});
