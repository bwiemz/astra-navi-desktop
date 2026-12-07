import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { NoSuchControl } from "../src/core/hands.ts";
import { registerEcosystemSubsystem } from "../src/core/localApiServer.ts";
import { MemoryStore } from "../src/core/memory.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { CompiledSkillStore } from "../src/core/skillCompiler.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { registerWorkspaceWorkflowSubsystem, WorkflowRunner } from "../src/core/workflowRunner.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";

const RPC_CTX: DaemonRpcContext = { emitEvent: () => undefined, principal: "owner" };

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

const cleanups: (() => Promise<void>)[] = [];

async function makeDirs(prefix = "astra-f17a-"): Promise<{
  root: string;
  dataDir: string;
  workspaceDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const dataDir = join(root, "data");
  const workspaceDir = join(root, "workspace");
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, dataDir, workspaceDir };
}

async function withWorkspaceEnv<T>(workspaceDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env["ASTRA_NAVI_WORKSPACE"];
  process.env["ASTRA_NAVI_WORKSPACE"] = workspaceDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env["ASTRA_NAVI_WORKSPACE"];
    } else {
      process.env["ASTRA_NAVI_WORKSPACE"] = prev;
    }
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("F17a real WorkflowRunner, AgentQueueManager, LocalApiServer, and Brain wiring", () => {
  it("executes real daemon os_api steps, respects dryRun, requires per-step approval for ask steps, and blocks handsOff", async () => {
    const { dataDir, workspaceDir } = await makeDirs("astra-f17a-wf-");
    const sampleFile = join(workspaceDir, "hello.txt");
    const dryWriteTarget = join(workspaceDir, "dry-only.txt");
    const realCmdTarget = join(workspaceDir, "cmd-created.txt");
    await writeFile(sampleFile, "hello from real daemon read_file", "utf8");

    await withWorkspaceEnv(workspaceDir, async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerWorkspaceWorkflowSubsystem(daemon);
      cleanups.push(() => daemon.stop());
      await daemon.start();

      const recorder = must(daemon.getWorkflowRecorder(), "workflowRecorder");

      // 1. Real read_file step returns actual file contents with 0 LLM calls
      await recorder.startRecording({ name: "Real Read Workflow" });
      await recorder.recordStep({
        tier: "os_api",
        tool: "read_file",
        args: { path: sampleFile },
        capability: "read_workspace",
      });
      const readWf = await recorder.stopRecording();
      await recorder.save(readWf);

      const wfRunHandler = must(daemon.getRegisteredRpcHandler("workflow.run"), "workflow.run");

      const readRes = (await wfRunHandler(
        { workflowId: readWf.id },
        RPC_CTX,
      )) as { ok: boolean; llmCalls: number; stepResults: { ok: boolean; output?: string }[] };
      expect(readRes.ok).toBe(true);
      expect(readRes.llmCalls).toBe(0);
      expect(readRes.stepResults[0]?.output).toContain("hello from real daemon read_file");

      // 2. Real write_file with dryRun: true simulates without mutating disk (requires step approval)
      await recorder.startRecording({ name: "Real Write Workflow" });
      await recorder.recordStep({
        id: "step-write",
        tier: "os_api",
        tool: "write_file",
        args: { path: dryWriteTarget, content: "should not exist on dry run" },
        capability: "write_workspace",
      });
      const writeWf = await recorder.stopRecording();
      await recorder.save(writeWf);

      const dryRes = (await wfRunHandler(
        { workflowId: writeWf.id, dryRun: true, approvedStepIds: ["step-write"] },
        RPC_CTX,
      )) as { ok: boolean };
      expect(dryRes.ok).toBe(true);
      expect(existsSync(dryWriteTarget)).toBe(false);

      // 3. Mutating run_command asks for approval: denied when approvedStepIds omitted, succeeds when approved
      await recorder.startRecording({ name: "Approved Command Workflow" });
      await recorder.recordStep({
        id: "step-cmd",
        tier: "os_api",
        tool: "run_command",
        command: `printf "ok-ran" > ${JSON.stringify(realCmdTarget)}`,
        args: { command: `printf "ok-ran" > ${JSON.stringify(realCmdTarget)}` },
        capability: "run_commands",
      });
      const cmdWf = await recorder.stopRecording();
      await recorder.save(cmdWf);

      const deniedRes = (await wfRunHandler(
        { workflowId: cmdWf.id },
        RPC_CTX,
      )) as { ok: boolean; reason?: string };
      expect(deniedRes.ok).toBe(false);
      expect(existsSync(realCmdTarget)).toBe(false);

      const approvedRes = (await wfRunHandler(
        { workflowId: cmdWf.id, approvedStepIds: ["step-cmd"] },
        RPC_CTX,
      )) as { ok: boolean };
      expect(approvedRes.ok).toBe(true);
      expect(await readFile(realCmdTarget, "utf8")).toBe("ok-ran");

      // 4. handsOff: true blocks mutating step even when approvedStepIds is supplied
      await daemon.setHandsOff(true);
      const handsOffRes = (await wfRunHandler(
        { workflowId: cmdWf.id, approvedStepIds: ["step-cmd"] },
        RPC_CTX,
      )) as { ok: boolean; reason?: string };
      expect(handsOffRes.ok).toBe(false);
      expect(handsOffRes.reason).toMatch(/hands[- ]?off/i);
    });
  });

  it("enforces workflow.import -> workflow.ratify -> workflow.run over daemon RPC", async () => {
    const { root, dataDir, workspaceDir } = await makeDirs("astra-f17a-ratify-");
    const sampleFile = join(root, "shared-out.txt");

    await withWorkspaceEnv(workspaceDir, async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerWorkspaceWorkflowSubsystem(daemon);
      cleanups.push(() => daemon.stop());
      await daemon.start();

      // Build and export a signed workflow bundle writing outside the workspace so approval is required after ratification.
      const sourceRecorder = new WorkflowRecorder({ dataDir: join(dataDir, "src-rec") });
      const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const sourceRunner = new WorkflowRunner({
        dataDir: join(dataDir, "src-rec"),
        workspaceDir,
        recorder: sourceRecorder,
        signingKeyPair: { publicKeyPem: publicKey, privateKeyPem: privateKey },
      });
      await sourceRecorder.startRecording({ name: "Shared Tainted Write" });
      await sourceRecorder.recordStep({
        id: "step-write",
        tier: "os_api",
        tool: "write_file",
        args: { path: sampleFile, content: "shared ratified payload" },
        capability: "write_workspace",
      });
      const spec = await sourceRecorder.stopRecording();
      await sourceRecorder.save(spec);
      const bundleJson = await sourceRunner.exportWorkflow(spec.id);

      const importHandler = must(daemon.getRegisteredRpcHandler("workflow.import"), "workflow.import");
      const ratifyHandler = must(daemon.getRegisteredRpcHandler("workflow.ratify"), "workflow.ratify");
      const runHandler = must(daemon.getRegisteredRpcHandler("workflow.run"), "workflow.run");

      const imported = (await importHandler(
        { rawOrPath: bundleJson },
        RPC_CTX,
      )) as { id: string; status: string; untrusted: boolean; ratifiedAt: string | null };
      expect(imported.status).toBe("proposed");
      expect(imported.untrusted).toBe(true);
      expect(imported.ratifiedAt).toBeNull();

      await expect(
        runHandler({ workflowId: imported.id, approvedStepIds: ["step-write"] }, RPC_CTX),
      ).rejects.toThrow(/proposed|ratif|untrusted/i);

      const ratified = (await ratifyHandler(
        { workflowId: imported.id },
        RPC_CTX,
      )) as { id: string; status: string; untrusted: boolean; ratifiedAt: string | null };
      expect(ratified.status).toBe("active");
      expect(ratified.untrusted).toBe(false);
      expect(ratified.ratifiedAt).not.toBeNull();

      // Writing outside the workspace requires per-step approval even after ratification
      const afterRatifyNeedsAsk = (await runHandler(
        { workflowId: imported.id },
        RPC_CTX,
      )) as { ok: boolean };
      expect(afterRatifyNeedsAsk.ok).toBe(false);

      const afterRatifyApproved = (await runHandler(
        { workflowId: imported.id, approvedStepIds: ["step-write"] },
        RPC_CTX,
      )) as { ok: boolean; stepResults: { output?: string }[] };
      expect(afterRatifyApproved.ok).toBe(true);
      expect(await readFile(sampleFile, "utf8")).toBe("shared ratified payload");
    });
  });

  it("executes real AgentQueueManager workflowId/task jobs, updates daemon status, and pauses on handsOff", async () => {
    const { dataDir, workspaceDir } = await makeDirs("astra-f17a-queue-");
    const targetFile = join(workspaceDir, "queued.txt");
    await writeFile(targetFile, "queued real workflow content", "utf8");

    await withWorkspaceEnv(workspaceDir, async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerWorkspaceWorkflowSubsystem(daemon);
      cleanups.push(() => daemon.stop());
      await daemon.start();

      const recorder = must(daemon.getWorkflowRecorder(), "workflowRecorder");
      await recorder.startRecording({ name: "Queued Read" });
      await recorder.recordStep({
        tier: "os_api",
        tool: "read_file",
        args: { path: targetFile },
        capability: "read_workspace",
      });
      const wf = await recorder.stopRecording();
      await recorder.save(wf);

      const enqueue = must(daemon.getRegisteredRpcHandler("queue.enqueue"), "queue.enqueue");
      const list = must(daemon.getRegisteredRpcHandler("queue.list"), "queue.list");
      const pause = must(daemon.getRegisteredRpcHandler("queue.pause"), "queue.pause");
      const resume = must(daemon.getRegisteredRpcHandler("queue.resume"), "queue.resume");
      const cancel = must(daemon.getRegisteredRpcHandler("queue.cancel"), "queue.cancel");

      // 1. workflowId job executes WorkflowRunner to "done"
      const wfJob = (await enqueue(
        { id: "job-wf-1", title: "Run Queued WF", workflowId: wf.id },
        RPC_CTX,
      )) as { id: string };
      expect(wfJob.id).toBe("job-wf-1");

      let doneJob: { state: string; output?: { ok?: boolean } } | undefined;
      for (let i = 0; i < 40; i += 1) {
        const listed = (await list({}, RPC_CTX)) as {
          jobs: { id: string; state: string; output?: { ok?: boolean } }[];
        };
        doneJob = listed.jobs.find((j) => j.id === "job-wf-1");
        if (doneJob && (doneJob.state === "done" || doneJob.state === "failed")) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(doneJob?.state).toBe("done");
      expect(doneJob?.output?.ok).toBe(true);

      // 2. task-backed job runs real daemon.runQueuedTask (fails clearly without a model/provider instead of hanging or no-oping)
      await enqueue(
        { id: "job-task-1", title: "Task Job", task: "Inspect workspace" },
        RPC_CTX,
      );
      let taskJob: { state: string; error?: string } | undefined;
      for (let i = 0; i < 40; i += 1) {
        const listed = (await list({}, RPC_CTX)) as {
          jobs: { id: string; state: string; error?: string }[];
        };
        taskJob = listed.jobs.find((j) => j.id === "job-task-1");
        if (taskJob && (taskJob.state === "done" || taskJob.state === "failed")) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(taskJob?.state).toBe("failed");
      expect(taskJob?.error).toBeTruthy();

      // 3. Title-only placeholder remains running, appears in daemon.status().activeTasks, and pauses on setHandsOff(true)
      const placeholder = (await enqueue(
        { id: "job-hold-1", title: "Placeholder Worker" },
        RPC_CTX,
      )) as { state: string };
      expect(placeholder.state).toBe("running");
      expect((await daemon.status()).activeTasks).toBeGreaterThanOrEqual(1);

      const agentQueue = must(daemon.getAgentQueue(), "agentQueue");
      await daemon.setHandsOff(true);
      const queueJobsAfterHandsOff = await agentQueue.list();
      expect(queueJobsAfterHandsOff.find((j) => j.id === "job-hold-1")?.state).toBe("paused");

      await daemon.setHandsOff(false);
      await resume({ id: "job-hold-1" }, RPC_CTX);
      expect((await agentQueue.list()).find((j) => j.id === "job-hold-1")?.state).toBe("running");
      await pause({ id: "job-hold-1" }, RPC_CTX);
      await cancel({ id: "job-hold-1" }, RPC_CTX);
      expect((await agentQueue.list()).find((j) => j.id === "job-hold-1")?.state).toBe("cancelled");
    });
  });

  it("wires live agentQueue and workflowRecorder into LocalApiServer while keeping HTTP routes read-only", async () => {
    const { dataDir, workspaceDir } = await makeDirs("astra-f17a-api-");
    await withWorkspaceEnv(workspaceDir, async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerWorkspaceWorkflowSubsystem(daemon);
      const eco = registerEcosystemSubsystem(daemon, {
        startLocalApi: true,
        localApiOptions: {
          host: "127.0.0.1",
          port: 0,
          bearerToken: "f17a-api-token",
        },
      });
      cleanups.push(() => daemon.stop());
      await daemon.start();

      const apiUrl = eco.localApiServer?.baseUrl;
      expect(apiUrl).toBeTruthy();

      await must(daemon.getAgentQueue(), "agentQueue").enqueue({
        id: "api-job-1",
        title: "API Listed Job",
      });
      const rec = must(daemon.getWorkflowRecorder(), "workflowRecorder");
      await rec.startRecording({ name: "API Listed Flow" });
      await rec.recordStep({
        tier: "os_api",
        tool: "read_file",
        args: { path: join(workspaceDir, "missing.txt") },
        capability: "read_workspace",
      });
      const wf = await rec.stopRecording();
      await rec.save(wf);

      const headers = { Authorization: "Bearer f17a-api-token" };
      const tasksRes = await fetch(`${apiUrl}/v1/tasks`, { headers });
      expect(tasksRes.status).toBe(200);
      const tasksBody = (await tasksRes.json()) as { tasks: { id: string }[] };
      expect(tasksBody.tasks.some((t) => t.id === "api-job-1")).toBe(true);

      const wfListRes = await fetch(`${apiUrl}/v1/workflows`, { headers });
      expect(wfListRes.status).toBe(200);
      const wfBody = (await wfListRes.json()) as { workflows: { id: string }[] };
      expect(wfBody.workflows.some((w) => w.id === wf.id)).toBe(true);

      const postTasksRes = await fetch(`${apiUrl}/v1/tasks`, { method: "POST", headers });
      expect(postTasksRes.status).toBe(405);

      const runRouteRes = await fetch(`${apiUrl}/v1/workflows/${wf.id}/run`, {
        method: "POST",
        headers,
      });
      expect(runRouteRes.status).toBe(404);
    });
  });

  it("exposes and executes ratified workflow:* and skill:* tools in Brain.runTurn with approval/handsOff/ratification checks", async () => {
    const { dataDir, workspaceDir } = await makeDirs("astra-f17a-brain-");
    const sampleFile = join(workspaceDir, "brain-note.txt");
    await writeFile(sampleFile, "brain workflow real read", "utf8");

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
      stepExecutor: async ({ step, renderedArgs }) => {
        if (step.tool === "read_file") {
          const content = await readFile(String(renderedArgs["path"]), "utf8");
          return { ok: true, output: content };
        }
        return { ok: true, output: `ran:${step.tool ?? step.command}` };
      },
    });
    const compiledSkills = new CompiledSkillStore(join(dataDir, "skills.json"));
    await compiledSkills.load();

    // 1. Active ratified local workflow
    await recorder.startRecording({ name: "Read Brain Note" });
    await recorder.recordStep({
      tier: "os_api",
      tool: "read_file",
      args: { path: sampleFile },
      capability: "read_workspace",
    });
    const activeWf = await recorder.stopRecording();
    await recorder.save(activeWf);

    // 2. Imported unratified workflow (must NOT be exposed as executable Brain tool)
    const unratified = await recorder.save({
      ...activeWf,
      id: "wf-unratified-import",
      slug: "unratified-import",
      name: "Unratified Import",
      status: "proposed",
      imported: true,
      untrusted: true,
      ratifiedAt: null,
    });
    void unratified;

    // 3. Ratified compiled skill (with a mutating command step to test host.ask + handsOff)
    const nowIso = new Date().toISOString();
    const proposedSkill = await compiledSkills.propose({
      id: "skill-echo-1",
      name: "Echo Skill",
      slug: "echo-skill",
      description: "Runs an echo command",
      params: [],
      steps: [
        {
          tool: "run_command",
          argsTemplate: { command: `touch ${JSON.stringify(join(workspaceDir, "skill-touched.txt"))}` },
          capability: "run_commands",
        },
      ],
      requiredCapabilities: ["run_commands"],
      status: "proposed",
      verifiedRuns: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      ratifiedAt: null,
      driftReason: null,
      sayings: ["echo skill"],
    });
    const ratifiedSkill = await compiledSkills.ratify(proposedSkill.id);
    expect(ratifiedSkill.status).toBe("active");

    let capturedFunctions: Record<
      string,
      { handler: (args: Record<string, unknown>) => Promise<string> }
    > = {};
    let runMode: "exec-wf" | "deny-skill" | "allow-skill" | "handsoff" = "exec-wf";
    const toolOutputs: Record<string, string> = {};
    const events: BrainEvent[] = [];

    const session = {
      prompt: async (
        _text: string,
        options: {
          functions: Record<string, { handler: (args: Record<string, unknown>) => Promise<string> }>;
          onTextChunk(chunk: string): void;
        },
      ) => {
        capturedFunctions = options.functions;
        const wfFn = Object.entries(options.functions).find(([k]) => k.startsWith("workflow:"));
        const skFn = Object.entries(options.functions).find(([k]) => k.startsWith("skill:"));
        if (runMode === "exec-wf" && wfFn) {
          toolOutputs["wf"] = await wfFn[1].handler({});
        } else if ((runMode === "deny-skill" || runMode === "allow-skill" || runMode === "handsoff") && skFn) {
          toolOutputs["sk"] = await skFn[1].handler({});
        }
        options.onTextChunk("done");
        return "done";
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

    let brainRef: Brain | null = null;
    const brain = new Brain({
      config,
      memory,
      environment,
      engine: engine as unknown as LocalEngine,
      historyFile: join(dataDir, "history.json"),
      compiledSkills,
      workflowRecorder: () => recorder,
      workflowRunner: () => runner,
      emit: (e) => {
        events.push(e);
        if (e.type === "permission") {
          brainRef?.answerPermission(
            e.request.id,
            runMode === "allow-skill" ? "allow" : "deny",
          );
        }
      },
    });
    // Ended before its folder is removed: the save a reply ends with is still under way when
    // `whenIdle` returns, and removing the folder under it failed that save on a Windows PC.
    cleanups.push(() => brain.dispose());
    brainRef = brain;

    // Run 1: Brain.runTurn exposes ratified workflow tool, omits unratified imports, and executes workflow
    runMode = "exec-wf";
    brain.send("run read brain note");
    await brain.whenIdle();
    expect(capturedFunctions["workflow:read-brain-note"]).toBeDefined();
    expect(capturedFunctions["workflow:unratified-import"]).toBeUndefined();
    expect(toolOutputs["wf"]).toContain("brain workflow real read");

    // Run 2: skill with mutating run_command is routed on matching intent & asks permission -> denied blocks execution
    runMode = "deny-skill";
    brain.send("run echo skill deny");
    await brain.whenIdle();
    expect(capturedFunctions["skill:echo-skill"]).toBeDefined();
    expect(toolOutputs["sk"]).toMatch(/that failed|permission gate blocked|denied|approval/i);

    // Run 3: skill allowed via per-step permission -> executes
    runMode = "allow-skill";
    brain.send("run echo skill allow");
    await brain.whenIdle();
    expect(toolOutputs["sk"]).toContain("ran:run_command");

    // Run 4: handsOff blocks mutating skill step even without prompting allow
    await config.update({ handsOff: true });
    runMode = "handsoff";
    brain.send("run echo skill handsoff");
    await brain.whenIdle();
    expect(toolOutputs["sk"]).toMatch(/hands[- ]?off/i);
  });

  it("executes UI/selector accessibility fill and press steps via TOOLS.operate, respects dryRun, and fails closed on missing runtime/target/action (F17a)", async () => {
    const { dataDir, workspaceDir } = await makeDirs("astra-f17a-ui-");

    await withWorkspaceEnv(workspaceDir, async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerWorkspaceWorkflowSubsystem(daemon);
      cleanups.push(() => daemon.stop());
      await daemon.start();

      const fillCalls: Array<{ name?: string; text: string }> = [];
      const pressCalls: Array<{ name?: string }> = [];
      const mockAdapter: PlatformAdapter = {
        platform: "linux",
        windowManager: {
          layout: async () => ({
            width: 1920,
            height: 1080,
            windows: [
              {
                id: "win-mail",
                app: "Mail",
                title: "Compose Mail",
                pid: 4242,
                active: true,
                minimized: false,
                fullScreen: false,
                dialog: false,
                x: 0,
                y: 0,
                width: 800,
                height: 600,
              },
            ],
          }),
          windowAt: async () => ({ id: "win-mail", app: "Mail", title: "Compose Mail" }),
          act: async () => true,
          lockScreen: async () => undefined,
        },
        accessibilityTree: {
          controls: async () => ({
            window: "Compose Mail",
            controls: [
              { n: 1, kind: "textbox", name: "Recipient" },
              { n: 2, kind: "button", name: "Send" },
            ],
            text: [],
            more: 0,
          }),
          press: async (_target, control) => {
            pressCalls.push({ name: control.name });
            if (control.name !== "Send") {
              throw new NoSuchControl("NOMATCH");
            }
            return { kind: "button", name: "Send" };
          },
          fill: async (_target, control, text) => {
            fillCalls.push({ name: control.name, text });
            if (control.name !== "Recipient") {
              throw new NoSuchControl("NOMATCH");
            }
            return { field: "Recipient", now: text };
          },
        },
        inputInjector: {
          pointer: async () => undefined,
          keys: async () => undefined,
          type: async () => undefined,
          scroll: async () => undefined,
        },
        screenCapture: {
          captureWindow: async () => undefined,
          captureScreen: async () => undefined,
        },
        audioLoopback: {
          isAvailable: async () => false,
          listStreams: async () => [],
        },
        systemNotices: {
          isAvailable: async () => false,
        },
        gameDetector: {
          activeFullscreenGame: async () => null,
        },
      };

      const adapterSpy = vi.spyOn(daemon, "getPlatformAdapter").mockReturnValue(mockAdapter);
      const recorder = must(daemon.getWorkflowRecorder(), "workflowRecorder");
      const wfRunHandler = must(daemon.getRegisteredRpcHandler("workflow.run"), "workflow.run");

      // 1. Accessibility fill + press workflow
      await recorder.startRecording({
        name: "UI Fill And Send",
        mode: "demonstration",
        paramsSchema: {
          type: "object",
          properties: { recipient: { type: "string" } },
          required: ["recipient"],
        },
      });
      await recorder.recordStep({
        id: "step-fill",
        tier: "accessibility",
        action: "fill",
        selector: { role: "textbox", name: "Recipient", window: "Mail" },
        inputParam: "recipient",
        args: { recipient: "{{recipient}}" },
        capability: "ui.fill",
      });
      await recorder.recordStep({
        id: "step-press",
        tier: "accessibility",
        action: "press",
        selector: { role: "button", name: "Send", window: "Mail" },
        capability: "ui.press",
      });
      const uiWf = await recorder.stopRecording();
      await recorder.save(uiWf);

      // dryRun: true simulates without invoking fill/press on accessibilityTree
      const dryUiRes = (await wfRunHandler(
        {
          workflowId: uiWf.id,
          params: { recipient: "alice@example.com" },
          dryRun: true,
          approvedStepIds: ["step-fill", "step-press"],
        },
        RPC_CTX,
      )) as { ok: boolean; stepResults: { output?: string }[] };
      expect(dryUiRes.ok).toBe(true);
      expect(dryUiRes.stepResults[0]?.output).toMatch(/DRY-RUN/i);
      expect(fillCalls).toHaveLength(0);
      expect(pressCalls).toHaveLength(0);

      // Real run genuinely invokes accessibilityTree.fill and accessibilityTree.press
      const realUiRes = (await wfRunHandler(
        {
          workflowId: uiWf.id,
          params: { recipient: "alice@example.com" },
          approvedStepIds: ["step-fill", "step-press"],
        },
        RPC_CTX,
      )) as { ok: boolean; stepResults: { output?: string }[] };
      expect(realUiRes.ok).toBe(true);
      expect(fillCalls).toEqual([{ name: "Recipient", text: "alice@example.com" }]);
      expect(pressCalls).toEqual([{ name: "Send" }]);
      expect(realUiRes.stepResults[0]?.output).toContain("Filled in");
      expect(realUiRes.stepResults[1]?.output).toContain("Pressed");

      // 2. Fail-closed when target control does not exist
      await recorder.startRecording({ name: "Missing Control Fill", mode: "demonstration" });
      await recorder.recordStep({
        id: "step-bad-ctrl",
        tier: "accessibility",
        action: "fill",
        selector: { role: "textbox", name: "NonExistentField", window: "Mail" },
        args: { text: "hello" },
        capability: "ui.fill",
      });
      const badCtrlWf = await recorder.stopRecording();
      await recorder.save(badCtrlWf);
      const badCtrlRes = (await wfRunHandler(
        { workflowId: badCtrlWf.id, approvedStepIds: ["step-bad-ctrl"] },
        RPC_CTX,
      )) as { ok: boolean; reason?: string };
      expect(badCtrlRes.ok).toBe(false);
      expect(badCtrlRes.reason).toMatch(/no field|not|failed/i);

      // 3. Fail-closed when target window does not exist
      await recorder.startRecording({ name: "Missing Window Fill", mode: "demonstration" });
      await recorder.recordStep({
        id: "step-bad-win",
        tier: "accessibility",
        action: "fill",
        selector: { role: "textbox", name: "Recipient", window: "MissingApp" },
        args: { text: "hello" },
        capability: "ui.fill",
      });
      const badWinWf = await recorder.stopRecording();
      await recorder.save(badWinWf);
      await expect(
        wfRunHandler({ workflowId: badWinWf.id, approvedStepIds: ["step-bad-win"] }, RPC_CTX),
      ).rejects.toThrow(/No open window matches/i);

      // 4. Fail-closed when reach is unavailable (TOOLS.operate missing)
      const reachSpy = vi.spyOn(daemon, "getReach").mockReturnValue(null);
      const noReachRes = (await wfRunHandler(
        {
          workflowId: uiWf.id,
          params: { recipient: "alice@example.com" },
          approvedStepIds: ["step-fill", "step-press"],
        },
        RPC_CTX,
      )) as { ok: boolean; reason?: string };
      expect(noReachRes.ok).toBe(false);
      expect(noReachRes.reason).toMatch(/unavailable/i);
      reachSpy.mockRestore();

      // 5. Fail-closed on unsupported step.action without tool/command (dryRun false & true)
      await recorder.startRecording({ name: "Unsupported Action Flow", mode: "demonstration" });
      await recorder.recordStep({
        id: "step-unsup",
        tier: "accessibility",
        action: "unknown_ui_op",
        selector: { name: "Recipient", window: "Mail" },
        capability: "ui.act",
      });
      const unsupWf = await recorder.stopRecording();
      await recorder.save(unsupWf);
      for (const dryRun of [false, true]) {
        const unsupRes = (await wfRunHandler(
          { workflowId: unsupWf.id, dryRun, approvedStepIds: ["step-unsup"] },
          RPC_CTX,
        )) as { ok: boolean; reason?: string };
        expect(unsupRes.ok).toBe(false);
        expect(unsupRes.reason).toMatch(/unsupported action/i);
      }

      // 6. Fail-closed on selector-only step lacking tool/command/action (dryRun false & true)
      await recorder.startRecording({ name: "Selector Only Flow", mode: "demonstration" });
      await recorder.recordStep({
        id: "step-sel-only",
        tier: "accessibility",
        selector: "btn:Submit",
        capability: "ui.act",
      });
      const selOnlyWf = await recorder.stopRecording();
      await recorder.save(selOnlyWf);
      for (const dryRun of [false, true]) {
        const selOnlyRes = (await wfRunHandler(
          { workflowId: selOnlyWf.id, dryRun, approvedStepIds: ["step-sel-only"] },
          RPC_CTX,
        )) as { ok: boolean; reason?: string };
        expect(selOnlyRes.ok).toBe(false);
        expect(selOnlyRes.reason).toMatch(/missing tool, command, or supported UI action/i);
      }

      adapterSpy.mockRestore();
    });
  });

  it("enforces Brain readOutsideText taint, away mode, and pre-execution imported-workflow taint on workflow:* and skill:* (F17a)", async () => {
    const { root, dataDir, workspaceDir } = await makeDirs("astra-f17a-brain-taint-");
    const outsideFile = join(root, "outside-taint.txt");
    await writeFile(outsideFile, "untrusted external text", "utf8");

    await withWorkspaceEnv(workspaceDir, async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerWorkspaceWorkflowSubsystem(daemon);
      cleanups.push(() => daemon.stop());
      await daemon.start();

      const recorder = must(daemon.getWorkflowRecorder(), "workflowRecorder");
      const runner = must(daemon.getWorkflowRunner(), "workflowRunner");
      const memory = must(daemon.getMemoryStore(), "memoryStore");
      const config = daemon.getConfigStore();

      // 1. Active local workflow invoking `remember`
      await recorder.startRecording({ name: "Remember Fact" });
      await recorder.recordStep({
        id: "rem-step",
        tier: "os_api",
        tool: "remember",
        args: { kind: "fact", text: "TAINTED_WORKFLOW_FACT" },
        capability: "memory.write",
      });
      const remWf = await recorder.stopRecording();
      await recorder.save(remWf);

      // 2. Imported & ratified workflow whose step fails mid-run
      await recorder.startRecording({ name: "Imported Failing Read" });
      await recorder.recordStep({
        id: "imp-fail-step",
        tier: "os_api",
        tool: "read_file",
        args: { path: join(workspaceDir, "does-not-exist-imported.txt") },
        capability: "fs.read",
      });
      const impBase = await recorder.stopRecording();
      await recorder.save({
        ...impBase,
        id: "wf-imported-failing",
        slug: "imported-failing",
        name: "Imported Failing",
        status: "active",
        imported: true,
        provenanceClass: "imported",
        untrusted: false,
        ratifiedAt: new Date().toISOString(),
      });

      // 3. Ratified compiled skill invoking `remember`
      const compiledSkills = new CompiledSkillStore(join(dataDir, "skills.json"));
      await compiledSkills.load();
      const nowIso = new Date().toISOString();
      const skillProp = await compiledSkills.propose({
        id: "skill-remember-1",
        name: "Remember Skill",
        slug: "remember-skill",
        description: "Saves a fact to memory",
        params: [],
        steps: [
          {
            tool: "remember",
            argsTemplate: { kind: "fact", text: "TAINTED_SKILL_FACT" },
            capability: "memory.write",
          },
        ],
        requiredCapabilities: ["memory.write"],
        status: "proposed",
        verifiedRuns: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
        ratifiedAt: null,
        driftReason: null,
        sayings: ["remember skill"],
      });
      await compiledSkills.ratify(skillProp.id);

      let scenario: "taint-wf" | "taint-skill" | "imported-fail-taint" | "away-wf" = "taint-wf";
      let permissionPrompts = 0;
      const outputs: Record<string, string> = {};
      let brainRef: Brain | null = null;

      const session = {
        prompt: async (
          _text: string,
          options: {
            functions: Record<string, { handler: (args: Record<string, unknown>) => Promise<string> }>;
            onTextChunk(chunk: string): void;
          },
        ) => {
          if (scenario === "taint-wf") {
            const readFn = must(options.functions["read_file"], "read_file");
            await readFn.handler({ path: outsideFile });
            const wfFn = must(options.functions["workflow:remember-fact"], "workflow:remember-fact");
            outputs["taintWf"] = await wfFn.handler({});
          } else if (scenario === "taint-skill") {
            const readFn = must(options.functions["read_file"], "read_file");
            await readFn.handler({ path: outsideFile });
            const skFn = must(options.functions["skill:remember-skill"], "skill:remember-skill");
            outputs["taintSkill"] = await skFn.handler({});
          } else if (scenario === "imported-fail-taint") {
            const impFn = must(options.functions["workflow:imported-failing"], "workflow:imported-failing");
            outputs["impFail"] = await impFn.handler({});
            // Subsequent remember in the SAME turn must still be tainted and ask permission
            const remFn = must(options.functions["remember"], "remember");
            outputs["postImpRemember"] = await remFn.handler({
              kind: "fact",
              text: "POST_FAILED_IMPORT_FACT",
            });
          } else if (scenario === "away-wf") {
            const wfFn = must(options.functions["workflow:remember-fact"], "workflow:remember-fact");
            outputs["awayWf"] = await wfFn.handler({});
          }
          options.onTextChunk("ok");
          return "ok";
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

      const brain = new Brain({
        config,
        memory,
        environment: {
          userName: "tester",
          home: dataDir,
          workspace: workspaceDir,
          osName: "Linux",
          desktop: "none",
          commands: new Set(),
        },
        engine: engine as unknown as LocalEngine,
        historyFile: join(dataDir, "brain-taint-history.json"),
        compiledSkills,
        workflowRecorder: () => recorder,
        workflowRunner: () => runner,
        emit: (ev) => {
          if (ev.type === "permission") {
            permissionPrompts += 1;
            brainRef?.answerPermission(ev.request.id, "deny");
          }
        },
      });
      // Ended before its folder is removed: the save a reply ends with is still under way when
      // `whenIdle` returns, and removing the folder under it failed that save on a Windows PC.
      cleanups.push(() => brain.dispose());
      brainRef = brain;

      // Case A: readOutsideText taint escalates workflow:remember-fact to ask and blocks on deny
      permissionPrompts = 0;
      scenario = "taint-wf";
      brain.send("read outside file and run remember fact");
      await brain.whenIdle();
      expect(permissionPrompts).toBe(1);
      expect(outputs["taintWf"]).toMatch(/that failed|permission gate blocked/i);
      expect(memory.all()).toHaveLength(0);

      // Case B: readOutsideText taint escalates skill:remember-skill to ask and blocks on deny
      permissionPrompts = 0;
      scenario = "taint-skill";
      brain.send("read outside file and run remember skill");
      await brain.whenIdle();
      expect(permissionPrompts).toBe(1);
      expect(outputs["taintSkill"]).toMatch(/that failed|permission gate blocked/i);
      expect(memory.all()).toHaveLength(0);

      // Case C: Imported workflow failing mid-execution STILL taints Brain turn before execute()
      permissionPrompts = 0;
      scenario = "imported-fail-taint";
      brain.send("run imported failing workflow");
      await brain.whenIdle();
      expect(outputs["impFail"]).toMatch(/that failed/i);
      expect(permissionPrompts).toBe(1);
      expect(outputs["postImpRemember"]).toMatch(/not done|declined/i);
      expect(memory.all()).toHaveLength(0);

      // Case D: away mode refuses workflow requiring approval without prompting on PC
      permissionPrompts = 0;
      const awayOutsideFile = join(root, "away.txt");
      // Record a workflow requiring approval even without outsideText (write_file outside workspace)
      await recorder.startRecording({ name: "Away Write Flow" });
      await recorder.recordStep({
        id: "away-write",
        tier: "os_api",
        tool: "write_file",
        args: { path: awayOutsideFile, content: "away" },
        capability: "fs.write",
      });
      const awayWf = await recorder.stopRecording();
      await recorder.save(awayWf);

      const awaySession = {
        prompt: async (
          _text: string,
          options: {
            functions: Record<string, { handler: (args: Record<string, unknown>) => Promise<string> }>;
            onTextChunk(chunk: string): void;
          },
        ) => {
          const fn = must(options.functions["workflow:away-write-flow"], "workflow:away-write-flow");
          outputs["awayWrite"] = await fn.handler({});
          options.onTextChunk("ok");
          return "ok";
        },
        decide: async () => ({ claimed: { value: 0 } }),
      };
      const awayEngine = new Proxy(
        { getHistory: () => [], session: () => Promise.resolve(awaySession) } as Record<string, unknown>,
        {
          get: (target, key: string) =>
            key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
        },
      );
      const awayBrain = new Brain({
        config,
        memory,
        environment: {
          userName: "tester",
          home: dataDir,
          workspace: workspaceDir,
          osName: "Linux",
          desktop: "none",
          commands: new Set(),
        },
        engine: awayEngine as unknown as LocalEngine,
        historyFile: join(dataDir, "brain-away-history.json"),
        workflowRecorder: () => recorder,
        workflowRunner: () => runner,
        emit: (ev) => {
          if (ev.type === "permission") {
            permissionPrompts += 1;
          }
        },
      });
      // Ended before its folder is removed: the save a reply ends with is still under way when
      // `whenIdle` returns, and removing the folder under it failed that save on a Windows PC.
      cleanups.push(() => awayBrain.dispose());
      awayBrain.send("run away write flow", { away: true });
      await awayBrain.whenIdle();
      expect(permissionPrompts).toBe(0);
      expect(outputs["awayWrite"]).toMatch(/that failed|permission gate blocked/i);
      expect(existsSync(awayOutsideFile)).toBe(false);
    });
  });
});
