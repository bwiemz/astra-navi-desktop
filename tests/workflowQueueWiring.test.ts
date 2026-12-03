import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { registerEcosystemSubsystem } from "../src/core/localApiServer.ts";
import { MemoryStore } from "../src/core/memory.ts";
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
  const prev = process.env["ASTRA_NAVI_WORKSPACE_DIR"];
  process.env["ASTRA_NAVI_WORKSPACE_DIR"] = workspaceDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env["ASTRA_NAVI_WORKSPACE_DIR"];
    } else {
      process.env["ASTRA_NAVI_WORKSPACE_DIR"] = prev;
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
      daemon.setHandsOff(true);
      const handsOffRes = (await wfRunHandler(
        { workflowId: cmdWf.id, approvedStepIds: ["step-cmd"] },
        RPC_CTX,
      )) as { ok: boolean; reason?: string };
      expect(handsOffRes.ok).toBe(false);
      expect(handsOffRes.reason).toMatch(/hands[- ]?off/i);
    });
  });

  it("enforces workflow.import -> workflow.ratify -> workflow.run over daemon RPC", async () => {
    const { dataDir, workspaceDir } = await makeDirs("astra-f17a-ratify-");
    const sampleFile = join(workspaceDir, "shared-out.txt");

    await withWorkspaceEnv(workspaceDir, async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerWorkspaceWorkflowSubsystem(daemon);
      cleanups.push(() => daemon.stop());
      await daemon.start();

      // Build and export a signed workflow bundle (using a read-only command that still asks under readOutsideText taint!)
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

      // Imported workflow marks readOutsideText tainted -> requires approval on step-write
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
      daemon.setHandsOff(true);
      await new Promise((r) => setTimeout(r, 20));
      const queueJobsAfterHandsOff = await agentQueue.list();
      expect(queueJobsAfterHandsOff.find((j) => j.id === "job-hold-1")?.state).toBe("paused");

      daemon.setHandsOff(false);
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
});
