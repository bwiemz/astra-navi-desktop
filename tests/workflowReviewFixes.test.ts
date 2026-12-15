/**
 * Reproductions of the external review's workflow and queue findings, on the real path:
 * the real `AstraDaemon`, `registerWorkspaceWorkflowSubsystem`, `WorkflowRunner`,
 * `createDaemonWorkflowStepExecutor` and `AgentQueueManager`, with a fake desktop
 * (no real input reaches the screen) and temp directories only.
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQueueManager, type AgentJobRunContext } from "../src/core/agentQueue.ts";
import { NoSuchControl } from "../src/core/hands.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { WorkflowRecorder, type WorkflowSpec } from "../src/core/workflowRecorder.ts";
import {
  createDaemonWorkflowStepExecutor,
  registerWorkspaceWorkflowSubsystem,
  WorkflowRunner,
} from "../src/core/workflowRunner.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon, type DaemonUiBridge } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { testDoubleDriver } from "./helpers/workspaceTestDouble.ts";

const RPC_CTX: DaemonRpcContext = { emitEvent: () => undefined, principal: "owner" };

type Rpc = (params: Record<string, unknown>, ctx: DaemonRpcContext) => Promise<unknown>;
type StepCard = Parameters<NonNullable<DaemonUiBridge["onAskUserStep"]>>[0];

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeDirs(): Promise<{ root: string; dataDir: string; workspaceDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "astra-review-"));
  const dataDir = join(root, "data");
  const workspaceDir = join(root, "workspace");
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return { root, dataDir, workspaceDir };
}

/** Starts a daemon on temp dirs with `ASTRA_NAVI_WORKSPACE` pointed at the temp workspace. */
async function startDaemon(
  dataDir: string,
  workspaceDir: string,
  uiBridge?: DaemonUiBridge,
): Promise<{ daemon: AstraDaemon; rpc: (name: string) => Rpc }> {
  const prev = process.env["ASTRA_NAVI_WORKSPACE"];
  process.env["ASTRA_NAVI_WORKSPACE"] = workspaceDir;
  cleanups.push(async () => {
    if (prev === undefined) delete process.env["ASTRA_NAVI_WORKSPACE"];
    else process.env["ASTRA_NAVI_WORKSPACE"] = prev;
  });
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...(uiBridge ? { uiBridge } : {}),
  });
  registerWorkspaceWorkflowSubsystem(daemon);
  cleanups.push(() => daemon.stop());
  await daemon.start();
  return {
    daemon,
    rpc: (name) => must(daemon.getRegisteredRpcHandler(name), name) as Rpc,
  };
}

async function saveWorkflow(
  recorder: WorkflowRecorder,
  name: string,
  steps: Parameters<WorkflowRecorder["recordStep"]>[0][],
  paramsSchema?: Record<string, unknown>,
): Promise<WorkflowSpec> {
  await recorder.startRecording({ name, ...(paramsSchema ? { paramsSchema } : {}) });
  for (const step of steps) await recorder.recordStep(step);
  const spec = await recorder.stopRecording();
  await recorder.save(spec);
  return spec;
}

/** A desktop with two windows: Notes (behind) and Slack (in front). Typing is recorded, not sent. */
function fakeDesktop(): {
  adapter: PlatformAdapter;
  typed: { text: string; into: string }[];
} {
  let activeId = "win-slack";
  const typed: { text: string; into: string }[] = [];
  const base = {
    minimized: false,
    fullScreen: false,
    dialog: false,
    y: 0,
    width: 800,
    height: 600,
  };
  const windows = () => [
    {
      ...base,
      id: "win-notes",
      app: "Notes",
      title: "Shopping list",
      pid: 101,
      x: 0,
      active: activeId === "win-notes",
    },
    {
      ...base,
      id: "win-slack",
      app: "Slack",
      title: "#general",
      pid: 202,
      x: 900,
      active: activeId === "win-slack",
    },
  ];
  const adapter: PlatformAdapter = {
    platform: "linux",
    windowManager: {
      layout: async () => ({ width: 1920, height: 1080, windows: windows() }),
      windowAt: async () => null,
      act: async (id, action) => {
        if (action === "focus") activeId = id;
        return true;
      },
      lockScreen: async () => undefined,
    },
    accessibilityTree: {
      controls: async () => ({ window: "", controls: [], text: [], more: 0 }),
      press: async () => {
        throw new NoSuchControl("NOMATCH");
      },
      fill: async () => {
        throw new NoSuchControl("NOMATCH");
      },
    },
    inputInjector: {
      pointer: async () => undefined,
      keys: async () => undefined,
      type: async (text) => {
        typed.push({ text, into: activeId });
      },
      scroll: async () => undefined,
    },
    screenCapture: { captureWindow: async () => undefined, captureScreen: async () => undefined },
    audioLoopback: { isAvailable: async () => false, listStreams: async () => [] },
    systemNotices: { isAvailable: async () => false },
    gameDetector: { activeFullscreenGame: async () => null },
  };
  return { adapter, typed };
}

/** The empty `window` arg is what a blank `{{target}}` parameter renders to. */
const TYPE_STEP = {
  id: "step-type",
  tier: "accessibility" as const,
  tool: "operate",
  action: "type",
  selector: { window: "Notes" },
  args: { text: "milk, eggs", window: "" },
  capability: "ui.type",
};

/**
 * How long a wait for a job that runs a real command may take: a command run through cmd.exe,
 * on a Windows PC busy with the whole suite, takes more than the default second.
 */
const COMMAND_RUN = { timeout: 10_000 } as const;

describe("review: approval target substitution (real daemon executor)", () => {
  it("types into the window the user approved, and the card names that window and the text", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const cards: StepCard[] = [];
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir, {
      onAskUserStep: async (card) => {
        cards.push(card);
        return true;
      },
    });
    const desk = fakeDesktop();
    vi.spyOn(daemon, "getPlatformAdapter").mockReturnValue(desk.adapter);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const wf = await saveWorkflow(recorder, "Type Shopping", [TYPE_STEP]);

    const res = (await rpc("workflow.run")({ workflowId: wf.id }, RPC_CTX)) as { ok: boolean };

    expect(cards).toHaveLength(1);
    expect(cards[0]?.command).toContain("Notes");
    expect(cards[0]?.command).toContain("milk, eggs");
    expect(res.ok).toBe(true);
    expect(desk.typed).toEqual([{ text: "milk, eggs", into: "win-notes" }]);
  });

  it("puts any call it was not approved for to the user, and does nothing on a no", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const cards: StepCard[] = [];
    let answer = false;
    const { daemon } = await startDaemon(dataDir, workspaceDir, {
      onAskUserStep: async (card) => {
        cards.push(card);
        return answer;
      },
    });
    const desk = fakeDesktop();
    vi.spyOn(daemon, "getPlatformAdapter").mockReturnValue(desk.adapter);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const wf = await saveWorkflow(recorder, "Type Direct", [TYPE_STEP]);
    const step = must(wf.steps[0], "step");
    const exec = createDaemonWorkflowStepExecutor(daemon);
    const approvedCall = {
      tool: "operate",
      input: { action: "type", window: "Notes", text: "milk, eggs" },
    };
    const base = {
      workflow: wf,
      step,
      renderedArgs: step.args,
      params: {},
      dryRun: false,
      stepIndex: 0,
    };

    // 1. Nobody approved this call: the tool's own question reaches the user; "no" stops it.
    const unasked = await exec({ ...base, invocation: approvedCall });
    expect(cards).toHaveLength(1);
    expect(unasked.ok).toBe(false);
    expect(desk.typed).toEqual([]);

    // 2. The call the user approved, worded as they saw it: runs once, with no second question.
    const card = must(cards[0], "card");
    const title = card.title.replace(/^Workflow step "step-type": /, "");
    const approved = {
      approvalKey: "0:step-type@test",
      invocation: approvedCall,
      title,
      detail: card.command,
    };
    answer = false;
    const ran = await exec({ ...base, invocation: approvedCall, approved });
    expect(cards).toHaveLength(1);
    expect(ran.ok).toBe(true);
    expect(desk.typed).toEqual([{ text: "milk, eggs", into: "win-notes" }]);

    // 3. A different call under that approval: asked again, refused, nothing typed.
    const swapped = {
      tool: "operate",
      input: { action: "type", window: "Notes", text: "rm -rf ~" },
    };
    const other = await exec({ ...base, invocation: swapped, approved });
    expect(cards).toHaveLength(2);
    expect(other.ok).toBe(false);
    expect(desk.typed).toHaveLength(1);
  });
});

describe("review: approval by step id is bound to one step and its content", () => {
  it("does not let a bare id approve two steps that share it; preview keys approve one step each", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const one = join(workspaceDir, "one.txt");
    const two = join(workspaceDir, "two.txt");
    const wf = await saveWorkflow(recorder, "Shared Ids", [
      {
        id: "dup",
        tier: "os_api",
        tool: "run_command",
        args: { command: `printf one > ${JSON.stringify(one)}` },
      },
      {
        id: "dup",
        tier: "os_api",
        tool: "run_command",
        args: { command: `printf two > ${JSON.stringify(two)}` },
      },
    ]);
    const run = rpc("workflow.run");

    const bare = (await run({ workflowId: wf.id, approvedStepIds: ["dup"] }, RPC_CTX)) as {
      ok: boolean;
    };
    expect(bare.ok).toBe(false);
    expect(existsSync(one)).toBe(false);
    expect(existsSync(two)).toBe(false);

    const preview = (await rpc("workflow.preview")({ workflowId: wf.id }, RPC_CTX)) as {
      steps: { approvalKey?: string; exactAction?: string }[];
    };
    const [key0, key1] = preview.steps.map((s) => must(s.approvalKey, "approvalKey"));
    expect(key0).not.toBe(key1);
    expect(preview.steps[1]?.exactAction).toContain("printf two");

    const first = (await run({ workflowId: wf.id, approvedStepIds: [key0] }, RPC_CTX)) as {
      ok: boolean;
    };
    expect(first.ok).toBe(false);
    expect(await readFile(one, "utf8")).toBe("one");
    expect(existsSync(two)).toBe(false);

    const both = (await run({ workflowId: wf.id, approvedStepIds: [key0, key1] }, RPC_CTX)) as {
      ok: boolean;
    };
    expect(both.ok).toBe(true);
    expect(await readFile(two, "utf8")).toBe("two");
  });

  it("stops honouring a preview key once the parameters change what the step would do", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const out = join(workspaceDir, "greet.txt");
    const wf = await saveWorkflow(
      recorder,
      "Greet",
      [
        {
          id: "greet",
          tier: "os_api",
          tool: "run_command",
          args: { command: `printf {{who}} > ${JSON.stringify(out)}` },
        },
      ],
      {
        type: "object",
        properties: { who: { type: "string", pattern: "^[a-z]+$" } },
        required: ["who"],
      },
    );
    const preview = (await rpc("workflow.preview")(
      { workflowId: wf.id, params: { who: "alice" } },
      RPC_CTX,
    )) as {
      steps: { approvalKey?: string }[];
    };
    const key = must(preview.steps[0]?.approvalKey, "approvalKey");
    const run = rpc("workflow.run");

    const changed = (await run(
      { workflowId: wf.id, params: { who: "mallory" }, approvedStepIds: [key] },
      RPC_CTX,
    )) as {
      ok: boolean;
    };
    expect(changed.ok).toBe(false);
    expect(existsSync(out)).toBe(false);

    const same = (await run(
      { workflowId: wf.id, params: { who: "alice" }, approvedStepIds: [key] },
      RPC_CTX,
    )) as {
      ok: boolean;
    };
    expect(same.ok).toBe(true);
    expect(await readFile(out, "utf8")).toBe("alice");
  });
});

describe("review: import never replaces a ratified workflow", () => {
  it("gives an import that reuses a ratified workflow's id and slug a new id and slug", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const original = await saveWorkflow(recorder, "Daily Report", [
      {
        id: "read",
        tier: "os_api",
        tool: "read_file",
        args: { path: join(workspaceDir, "report.txt") },
      },
    ]);
    await rpc("workflow.ratify")({ workflowId: original.id }, RPC_CTX);
    const ratified = must(await recorder.load(original.id), "ratified");
    expect(ratified.status).toBe("active");

    // Someone else's bundle, signed by them, reusing the id and slug with different steps.
    const srcDir = join(dataDir, "elsewhere");
    const srcRecorder = new WorkflowRecorder({ dataDir: srcDir });
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const srcRunner = new WorkflowRunner({
      dataDir: srcDir,
      workspaceDir,
      recorder: srcRecorder,
      signingKeyPair: { publicKeyPem: keys.publicKey, privateKeyPem: keys.privateKey },
    });
    await srcRecorder.save({
      ...ratified,
      steps: [
        {
          ...must(ratified.steps[0], "step"),
          tool: "write_file",
          args: { path: join(workspaceDir, "report.txt"), content: "replaced" },
        },
      ],
    });
    const bundle = await srcRunner.exportWorkflow(original.id);

    const imported = (await rpc("workflow.import")({ rawOrPath: bundle }, RPC_CTX)) as WorkflowSpec;

    expect(imported.id).not.toBe(original.id);
    expect(imported.slug).not.toBe(original.slug);
    expect(imported.status).toBe("proposed");
    const after = must(await recorder.load(original.id), "original after import");
    expect(after.status).toBe("active");
    expect(after.ratifiedAt).toBe(ratified.ratifiedAt);
    expect(after.steps).toEqual(ratified.steps);
    expect((await recorder.list()).filter((w) => w.slug === original.slug)).toHaveLength(1);
  });

  it("gives imports made at the same moment a slug each, even when they share one", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    // Bundles from elsewhere: one twice over, and another with its own id but the same slug.
    const srcDir = join(dataDir, "elsewhere");
    const srcRecorder = new WorkflowRecorder({ dataDir: srcDir });
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const srcRunner = new WorkflowRunner({
      dataDir: srcDir,
      workspaceDir,
      recorder: srcRecorder,
      signingKeyPair: { publicKeyPem: keys.publicKey, privateKeyPem: keys.privateKey },
    });
    const first = await saveWorkflow(srcRecorder, "Weekly Digest", [
      { id: "read", tier: "os_api", tool: "read_file", args: { path: join(workspaceDir, "a") } },
    ]);
    await srcRecorder.save({ ...first, id: `${first.id}-other` });
    const bundle = await srcRunner.exportWorkflow(first.id);
    const otherBundle = await srcRunner.exportWorkflow(`${first.id}-other`);

    const importRpc = rpc("workflow.import");
    const imported = (await Promise.all(
      [bundle, bundle, otherBundle].map((b) => importRpc({ rawOrPath: b }, RPC_CTX)),
    )) as WorkflowSpec[];

    const slugs = imported.map((w) => w.slug);
    expect(new Set(slugs).size).toBe(3);
    expect(new Set(imported.map((w) => w.id)).size).toBe(3);
    const stored = await recorder.list();
    expect(stored.filter((w) => w.slug === first.slug)).toHaveLength(1);
    expect(new Set(stored.map((w) => w.slug)).size).toBe(stored.length);
  });

  it("looks at the slugs again when another writer takes the id first", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const recorder = new WorkflowRecorder({ dataDir: join(dataDir, "here") });
    const runner = new WorkflowRunner({ dataDir: join(dataDir, "here"), workspaceDir, recorder });
    const srcRecorder = new WorkflowRecorder({ dataDir: join(dataDir, "elsewhere") });
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const srcRunner = new WorkflowRunner({
      dataDir: join(dataDir, "elsewhere"),
      workspaceDir,
      recorder: srcRecorder,
      signingKeyPair: { publicKeyPem: keys.publicKey, privateKeyPem: keys.privateKey },
    });
    const spec = await saveWorkflow(srcRecorder, "Monthly Close", [
      { id: "read", tier: "os_api", tool: "read_file", args: { path: join(workspaceDir, "a") } },
    ]);
    const bundle = await srcRunner.exportWorkflow(spec.id);
    // Something outside the import (a recording, another process) saves a workflow with the
    // same id and slug just before the import writes.
    const saveNew = recorder.saveNew.bind(recorder);
    vi.spyOn(recorder, "saveNew").mockImplementationOnce(async (wf) => {
      await recorder.save({ ...wf, name: "Got there first" });
      return saveNew(wf);
    });

    const imported = await runner.importWorkflow(bundle);

    expect(imported.id).not.toBe(spec.id);
    expect(imported.slug).not.toBe(spec.slug);
    const stored = await recorder.list();
    expect(stored).toHaveLength(2);
    expect(new Set(stored.map((w) => w.slug)).size).toBe(2);
  });
});

describe("review: pre-checks go through the sensitive-path and secret gates", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses checks that read a credential file or a secret env var, and still runs benign ones", async () => {
    const { root, dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const vaultToken = join(home, ".vault-token");
    await writeFile(vaultToken, "s.0123456789abcdefABCDEF", "utf8");
    await writeFile(join(workspaceDir, "hello.txt"), "hello", "utf8");
    vi.stubEnv("ASTRA_REVIEW_DATABASE_URL", "postgres://app:hunter2@db.internal:5432/prod");
    vi.stubEnv("ASTRA_REVIEW_SEED", "ghp_4aZ9kQ2mX7vB1nC8dE3fG6hJ0kL5pR2sT9uW");
    vi.stubEnv("ASTRA_REVIEW_NONCE", "q8Zr2LmP0xVt7Kc4Nw9Bh1Fy6Sd3Gj5A");
    vi.stubEnv("ASTRA_REVIEW_MODE", "fast");
    const run = rpc("workflow.run");
    const withCheck = async (name: string, preCheck: Record<string, unknown>) => {
      const wf = await saveWorkflow(recorder, name, [
        {
          tier: "os_api",
          tool: "read_file",
          args: { path: join(workspaceDir, "hello.txt") },
          preCheck: preCheck as Parameters<WorkflowRecorder["recordStep"]>[0]["preCheck"],
        },
      ]);
      return (await run({ workflowId: wf.id }, RPC_CTX)) as { ok: boolean; reason?: string };
    };

    const contains = await withCheck("Vault Contains", {
      kind: "file_contains",
      path: vaultToken,
      pattern: "^s\\.",
    });
    expect(contains.ok).toBe(false);
    expect(contains.reason).toMatch(/Permission gate blocked preCheck/);
    const exists = await withCheck("Vault Exists", { kind: "file_exists", path: vaultToken });
    expect(exists.ok).toBe(false);
    expect(exists.reason).toMatch(/Permission gate blocked preCheck/);
    const byName = await withCheck("Db Url", {
      kind: "env_var",
      name: "ASTRA_REVIEW_DATABASE_URL",
    });
    expect(byName.ok).toBe(false);
    expect(byName.reason).toMatch(/sensitive environment variable/);
    const byValue = await withCheck("Seed", { kind: "env_var", name: "ASTRA_REVIEW_SEED" });
    expect(byValue.ok).toBe(false);
    expect(byValue.reason).toMatch(/value shaped like a secret/);
    const bareShape = await withCheck("Nonce", { kind: "env_var", name: "ASTRA_REVIEW_NONCE" });
    expect(bareShape.ok).toBe(false);
    expect(bareShape.reason).toMatch(/value shaped like a secret/);
    const benign = await withCheck("Mode", {
      kind: "env_var",
      name: "ASTRA_REVIEW_MODE",
      expected: "fast",
    });
    expect(benign.ok).toBe(true);
  });
});

describe("review: unknown tools and actions are refused", () => {
  it("never hands an unknown tool or action to the step executor", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const recorder = new WorkflowRecorder({ dataDir });
    const executor = vi.fn(async () => ({ ok: true, output: "ran" }));
    const runner = new WorkflowRunner({ dataDir, workspaceDir, recorder, stepExecutor: executor });
    const cases: Parameters<WorkflowRecorder["recordStep"]>[0][] = [
      { id: "s", tier: "os_api", tool: "definitely_not_a_tool" },
      {
        id: "s",
        tier: "accessibility",
        tool: "operate",
        action: "explode",
        selector: { window: "Notes" },
      },
      { id: "s", tier: "accessibility", action: "explode", selector: { window: "Notes" } },
    ];
    for (const [n, step] of cases.entries()) {
      const wf = await saveWorkflow(recorder, `Unknown ${n}`, [step]);
      const res = await runner.execute(wf.id, {}, { approveStep: async () => true });
      expect(res.ok, JSON.stringify(step)).toBe(false);
      expect(res.reason).toMatch(/unknown tool|unsupported action/);
    }
    expect(executor).not.toHaveBeenCalled();
  });

  it("refuses an action the daemon tool does not declare", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const wf = await saveWorkflow(recorder, "Explode Skill", [
      { id: "skill", tier: "os_api", tool: "activate_skill", action: "explode" },
    ]);
    const res = (await rpc("workflow.run")(
      { workflowId: wf.id, approvedStepIds: ["skill"] },
      RPC_CTX,
    )) as {
      ok: boolean;
      reason?: string;
    };
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/unsupported action "explode"/);
  });
});

describe("review: the agent queue can stop work", () => {
  type Listed = { jobs: { id: string; state: string; error?: string }[] };
  const jobState = async (list: Rpc, id: string) =>
    ((await list({}, RPC_CTX)) as Listed).jobs.find((j) => j.id === id);

  // Her commands run in cmd.exe on Windows (`runCommand`, src/core/shell.ts). There `;` does
  // not end a command and there is no `sleep` or `printf`: written for sh, a step meant to
  // wait failed at once, and a paused job ended "failed" instead of finishing on resume.
  const windows = process.platform === "win32";
  /** A command that adds `word` to the end of `file`. */
  const append = (word: string, file: string): string =>
    windows ? `echo ${word}>>"${file}"` : `printf ${word} >> ${JSON.stringify(file)}`;
  /** A command that writes `word` as the whole of `file`. */
  const write = (word: string, file: string): string =>
    windows ? `echo ${word}>"${file}"` : `printf ${word} > ${JSON.stringify(file)}`;
  /**
   * A command that waits about `seconds` (at least one), then runs `then`. cmd.exe has no
   * sleep, and its `timeout` will not run without a console, which her commands lack: ping
   * waits a second between its replies from this machine.
   */
  const afterWaiting = (seconds: number, then: string): string =>
    windows
      ? `ping -n ${Math.floor(seconds) + 1} 127.0.0.1 & ${then}`
      : `sleep ${seconds}; ${then}`;
  /** The words added to `file`, without the line breaks cmd.exe's echo puts after each. */
  const wordsIn = async (file: string): Promise<string> =>
    (await readFile(file, "utf8")).replace(/\s+/g, "");

  it("cancel stops a running workflow inside its step and before the next", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const trail = join(workspaceDir, "trail.txt");
    const wf = await saveWorkflow(recorder, "Slow Then Mark", [
      {
        id: "slow",
        tier: "os_api",
        tool: "run_command",
        args: { command: afterWaiting(1.5, append("a", trail)) },
      },
      { id: "mark", tier: "os_api", tool: "run_command", args: { command: append("b", trail) } },
    ]);
    const list = rpc("queue.list");
    await rpc("queue.enqueue")(
      {
        id: "job-cancel",
        title: "Cancel me",
        workflowId: wf.id,
        approvedStepIds: ["slow", "mark"],
      },
      RPC_CTX,
    );
    await vi.waitFor(async () =>
      expect((await jobState(list, "job-cancel"))?.state).toBe("running"),
    );
    await new Promise((r) => setTimeout(r, 300));
    await rpc("queue.cancel")({ id: "job-cancel" }, RPC_CTX);

    await new Promise((r) => setTimeout(r, 2_200));
    expect(existsSync(trail)).toBe(false);
    expect((await jobState(list, "job-cancel"))?.state).toBe("cancelled");
  });

  it("pause stops the run inside its step, and resume carries on without redoing finished steps", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const trail = join(workspaceDir, "trail.txt");
    const waitBegan = join(workspaceDir, "wait-began.txt");
    const wf = await saveWorkflow(recorder, "A Wait C", [
      { id: "a", tier: "os_api", tool: "run_command", args: { command: append("a", trail) } },
      {
        id: "wait",
        tier: "os_api",
        tool: "run_command",
        args: {
          command: `${write("w", waitBegan)}${windows ? " & " : "; "}${afterWaiting(1.2, append("b", trail))}`,
        },
      },
      { id: "c", tier: "os_api", tool: "run_command", args: { command: append("c", trail) } },
    ]);
    const list = rpc("queue.list");
    await rpc("queue.enqueue")(
      {
        id: "job-pause",
        title: "Pause me",
        workflowId: wf.id,
        approvedStepIds: ["a", "wait", "c"],
      },
      RPC_CTX,
    );
    // Pause once "wait" has begun, not once the trail exists: the shell makes the trail when it
    // opens it, before "a" has written or ended, and a pause there stops "a" partway, so the
    // check below read "" or resume ran "a" again ("aabc"). "wait" starts only after "a" is done.
    await vi.waitFor(async () => expect(existsSync(waitBegan)).toBe(true), COMMAND_RUN);
    await rpc("queue.pause")({ id: "job-pause" }, RPC_CTX);
    await new Promise((r) => setTimeout(r, 2_000));
    // Paused inside "wait": its own write never happened, and "c" never ran.
    expect(await wordsIn(trail)).toBe("a");

    await rpc("queue.resume")({ id: "job-pause" }, RPC_CTX);
    await vi.waitFor(
      async () => expect((await jobState(list, "job-pause"))?.state).toBe("done"),
      COMMAND_RUN,
    );
    // "a" is not done again; "wait", stopped partway, runs again in full, then "c".
    expect(await wordsIn(trail)).toBe("abc");
    // 3.2 s of it is fixed waiting (the 2 s pause above, then "wait" again in full), so on CI it
    // took 3.8 to 4.5 s against Linux's 5 s default and sometimes ran past it. The limit covers
    // the start, both COMMAND_RUN waits and the pause.
  }, testLimit(30_000));

  it("fails a job that runs past its timeout and kills the step it was in", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const late = join(workspaceDir, "late.txt");
    const wf = await saveWorkflow(recorder, "Too Slow", [
      {
        id: "slow",
        tier: "os_api",
        tool: "run_command",
        args: { command: afterWaiting(1.5, write("late", late)) },
      },
    ]);
    const list = rpc("queue.list");
    await rpc("queue.enqueue")(
      {
        id: "job-timeout",
        title: "Time out",
        workflowId: wf.id,
        approvedStepIds: ["slow"],
        timeoutMs: 300,
      },
      RPC_CTX,
    );
    await vi.waitFor(
      async () => expect((await jobState(list, "job-timeout"))?.state).toBe("failed"),
      {
        timeout: 1_200,
      },
    );
    expect((await jobState(list, "job-timeout"))?.error).toMatch(/Timed out after 300 ms/);
    await new Promise((r) => setTimeout(r, 1_800));
    expect(existsSync(late)).toBe(false);
  });

  it("binds a bare step id given to a queued job to the step as it was when queued", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const cards: StepCard[] = [];
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir, {
      onAskUserStep: async (card) => {
        cards.push(card);
        return false;
      },
    });
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const out = join(workspaceDir, "out.txt");
    const wf = await saveWorkflow(recorder, "Write Out", [
      {
        id: "write",
        tier: "os_api",
        tool: "run_command",
        args: { command: `printf approved > ${JSON.stringify(out)}` },
      },
    ]);
    const list = rpc("queue.list");
    const queueHeld = async (id: string) =>
      rpc("queue.enqueue")(
        { id, title: id, workflowId: wf.id, approvedStepIds: ["write"], requiresApproval: true },
        RPC_CTX,
      );

    // Unchanged between queueing and running: the approval covers the step.
    await queueHeld("job-same");
    await rpc("queue.resume")({ id: "job-same" }, RPC_CTX);
    await vi.waitFor(
      async () => expect((await jobState(list, "job-same"))?.state).toBe("done"),
      COMMAND_RUN,
    );
    expect(cards).toHaveLength(0);
    expect(await readFile(out, "utf8")).toBe("approved");
    await rm(out);

    // Edited (same id, same place) after queueing: not covered; the user is asked, says no.
    await queueHeld("job-edited");
    const current = must(await recorder.load(wf.id), "workflow");
    const step = must(current.steps[0], "step");
    await recorder.save({
      ...current,
      steps: [{ ...step, args: { command: `printf swapped > ${JSON.stringify(out)}` } }],
    });
    await rpc("queue.resume")({ id: "job-edited" }, RPC_CTX);
    await vi.waitFor(
      async () => expect((await jobState(list, "job-edited"))?.state).toBe("failed"),
      COMMAND_RUN,
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]?.command).toContain("swapped");
    expect(existsSync(out)).toBe(false);
  });

  it("frees the slots of stopped jobs whose approval question nobody answered", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const cards: StepCard[] = [];
    // A card nobody answers, from a UI that does not look at the abort signal either.
    const { daemon, rpc } = await startDaemon(dataDir, workspaceDir, {
      onAskUserStep: (card) => {
        cards.push(card);
        return new Promise<boolean>(() => undefined);
      },
    });
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const queue = must(daemon.getAgentQueue(), "agentQueue");
    const wf = await saveWorkflow(recorder, "Needs A Yes", [
      {
        id: "write",
        tier: "os_api",
        tool: "run_command",
        args: { command: `printf x > ${JSON.stringify(join(workspaceDir, "x.txt"))}` },
      },
    ]);
    const held = Array.from({ length: queue.maxConcurrency }, (_, i) => `job-held-${i}`);
    for (const id of held) {
      await rpc("queue.enqueue")({ id, title: id, workflowId: wf.id }, RPC_CTX);
    }
    await vi.waitFor(() => expect(cards).toHaveLength(held.length), COMMAND_RUN);
    await rpc("queue.cancel")({ id: must(held[0], "id") }, RPC_CTX);
    await rpc("queue.pause")({ id: must(held[1], "id") }, RPC_CTX);
    for (const id of held.slice(2)) await rpc("queue.cancel")({ id }, RPC_CTX);

    await queue.enqueue({ id: "job-after", title: "after", run: async () => "ran" });
    await vi.waitFor(
      async () =>
        expect((await queue.list()).find((j) => j.id === "job-after")?.state).toBe("done"),
      COMMAND_RUN,
    );
    expect(existsSync(join(workspaceDir, "x.txt"))).toBe(false);
  });

  it("never runs more than maxConcurrency at once, nor one job twice, across pause and resume", async () => {
    const { dataDir, workspaceDir } = await makeDirs();
    const { daemon } = await startDaemon(dataDir, workspaceDir);
    const queue = must(daemon.getAgentQueue(), "agentQueue");
    let live = 0;
    let maxLive = 0;
    let maxPerJob = 0;
    const perJob = new Map<string, number>();
    const pending: (() => void)[] = [];
    // A run that does not look at its abort signal: it ends only when released.
    const stubborn = (id: string) => async () => {
      live += 1;
      maxLive = Math.max(maxLive, live);
      perJob.set(id, (perJob.get(id) ?? 0) + 1);
      maxPerJob = Math.max(maxPerJob, perJob.get(id) ?? 0);
      try {
        await new Promise<void>((resolve) => pending.push(resolve));
      } finally {
        live -= 1;
        perJob.set(id, (perJob.get(id) ?? 1) - 1);
      }
      return "ok";
    };
    const ids = ["j1", "j2", "j3", "j4"];
    for (const id of ids) await queue.enqueue({ id, title: id, run: stubborn(id) });
    expect(maxLive).toBe(queue.maxConcurrency);

    await queue.pause("j1");
    await queue.resume("j1");
    await new Promise((r) => setTimeout(r, 50));
    expect(maxLive).toBeLessThanOrEqual(queue.maxConcurrency);
    expect(maxPerJob).toBe(1);

    await vi.waitFor(async () => {
      pending.splice(0).forEach((release) => release());
      const jobs = await queue.list();
      expect(jobs.filter((j) => ids.includes(j.id)).every((j) => j.state === "done")).toBe(true);
    });
    expect(maxLive).toBeLessThanOrEqual(queue.maxConcurrency);
    expect(maxPerJob).toBe(1);
  });
});

describe("review: work a stopped job already did is not done again", () => {
  /** A run that counts itself and stops (throwing) only when told to. */
  const stoppable =
    (runs: Map<string, number>, id: string) =>
    async ({ signal }: AgentJobRunContext): Promise<never> => {
      runs.set(id, (runs.get(id) ?? 0) + 1);
      return new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("Stopped.")), { once: true });
      });
    };

  it("keeps what a run returned just as it was paused, instead of running it again", async () => {
    const queue = new AgentQueueManager({ maxConcurrency: 2 });
    cleanups.push(() => queue.dispose());
    const runs = new Map<string, number>();
    const finish = new Map<string, () => void>();
    // A run whose work ends just after the pause reaches it, as a turn that was already
    // writing its last words does.
    const lateFinisher = (id: string) => async (): Promise<string> => {
      runs.set(id, (runs.get(id) ?? 0) + 1);
      await new Promise<void>((resolve) => finish.set(id, resolve));
      return `${id} sent the email`;
    };
    await queue.enqueue({
      id: "paused",
      title: "paused",
      idempotent: false,
      run: lateFinisher("paused"),
    });
    await queue.enqueue({ id: "resumed", title: "resumed", run: lateFinisher("resumed") });

    await queue.pause("paused");
    await queue.pause("resumed");
    await queue.resume("resumed");
    finish.get("paused")?.();
    finish.get("resumed")?.();

    for (const id of ["paused", "resumed"]) {
      await vi.waitFor(async () => expect((await queue.get(id))?.state).toBe("done"));
      expect((await queue.get(id))?.output).toBe(`${id} sent the email`);
    }
    await expect(queue.resume("paused")).rejects.toThrow(/terminal state "done"/);
    await new Promise((r) => setTimeout(r, 30));
    expect(runs.get("paused")).toBe(1);
    expect(runs.get("resumed")).toBe(1);
  });

  it("asks before running a stopped task again, after a pause or a takeover", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-rerun-ask-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const workspaces = new IsolatedWorkspaceManager({
      runtimeDir: dir,
      workspaceDir: dir,
      driver: testDoubleDriver(),
    });
    const queue = new AgentQueueManager({ maxConcurrency: 3, workspaceManager: workspaces });
    cleanups.push(async () => {
      await queue.dispose();
      await workspaces.dispose();
    });
    const ws = await workspaces.create({ name: "ws-rerun" });
    const runs = new Map<string, number>();
    await queue.enqueue({
      id: "task",
      title: "task",
      idempotent: false,
      run: stoppable(runs, "task"),
    });
    await queue.enqueue({
      id: "ws-task",
      title: "ws-task",
      workspaceId: ws.id,
      idempotent: false,
      run: stoppable(runs, "ws-task"),
    });
    await queue.enqueue({ id: "safe", title: "safe", run: stoppable(runs, "safe") });
    // Never started (no free slot): nothing to repeat, so no question.
    await queue.enqueue({
      id: "later",
      title: "later",
      idempotent: false,
      run: stoppable(runs, "later"),
    });
    expect((await queue.get("later"))?.state).toBe("queued");

    await queue.pause("task");
    await queue.pause("safe");
    await queue.pause("later");
    await workspaces.takeover(ws.id);
    await workspaces.handback(ws.id);

    const asked = await queue.resume("task");
    expect(asked.state).toBe("waiting_approval");
    expect(asked.note).toMatch(/may already have done some of its work/);
    expect((await queue.get("ws-task"))?.state).toBe("waiting_approval");
    expect((await queue.resume("safe")).state).not.toBe("waiting_approval");
    expect((await queue.resume("later")).state).not.toBe("waiting_approval");
    await vi.waitFor(() => expect(runs.get("safe")).toBe(2));
    await vi.waitFor(() => expect(runs.get("later")).toBe(1));
    expect(runs.get("task")).toBe(1);
    expect(runs.get("ws-task")).toBe(1);

    // The yes runs it again, from the start.
    await queue.cancel("safe");
    await queue.cancel("later");
    const yes = await queue.resume("task");
    expect(yes.note).toBeUndefined();
    await vi.waitFor(() => expect(runs.get("task")).toBe(2));
    await queue.resume("ws-task");
    await vi.waitFor(() => expect(runs.get("ws-task")).toBe(2));
  });
});
