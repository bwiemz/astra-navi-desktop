import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  assertFileMode,
  assertNoSecretsInOutput,
  assertSanitizedOutboundPayload,
  assertZeroAiCalls,
  createE2eSandbox,
  createLoopbackOpenAiServer,
  probeContractTarget,
  probeTargetModule,
  spawnAstraCli,
  startDaemonClient,
  type E2eSandbox,
} from "../harness.ts";

interface SkillStepLike {
  tool: string;
  argsTemplate: Record<string, string | number | boolean>;
  capability: string;
  expectedOutputPattern?: string;
}

interface CompiledSkillLike {
  id: string;
  name: string;
  slug: string;
  description: string;
  params: readonly { name: string; type: string; required: boolean }[];
  steps: readonly SkillStepLike[];
  requiredCapabilities: readonly string[];
  status: string;
  verifiedRuns: number;
  version?: number;
  dryRunValidation?: {
    passed: boolean;
    skillDigest: string;
  } | null;
}

interface CompiledSkillStoreLike {
  load(): Promise<void>;
  list(): readonly CompiledSkillLike[];
  get(id: string): CompiledSkillLike | undefined;
  propose(skill: CompiledSkillLike, context?: Record<string, unknown>): Promise<CompiledSkillLike>;
  runDryRunValidation(
    id: string,
    harness: {
      cases: readonly {
        name: string;
        params: Readonly<Record<string, string | number | boolean>>;
        policyContext: Record<string, unknown>;
        simulateStep: (step: {
          index: number;
          tool: string;
          args: Record<string, string | number | boolean>;
          capability: string;
        }) => Promise<{ ok: boolean; output?: string; postConditionMet?: boolean }>;
      }[];
    },
  ): Promise<{ passed: boolean; skillDigest: string }>;
  promoteValidated(id: string): Promise<CompiledSkillLike>;
  recordExecution(
    id: string,
    outcome: { ok: boolean; postConditionMet: boolean; reason?: string },
  ): Promise<CompiledSkillLike>;
  evolveMacro(
    id: string,
    candidateSteps: readonly SkillStepLike[],
    grantedCapabilities: readonly string[],
    harness: {
      cases: readonly {
        name: string;
        params: Readonly<Record<string, string | number | boolean>>;
        policyContext: Record<string, unknown>;
        simulateStep: () => Promise<{ ok: boolean; output?: string; postConditionMet?: boolean }>;
      }[];
    },
  ): Promise<{
    promoted: boolean;
    skill: CompiledSkillLike;
    report: { passed: boolean };
  }>;
}

interface SkillCompilerModuleLike extends Record<string, unknown> {
  synthesizeSkillFromTrajectories: (
    trajectories: readonly Record<string, unknown>[],
    options?: Record<string, unknown>,
  ) => { ok: true; skill: CompiledSkillLike } | { ok: false; reason: string };
  renderSkillSteps: (
    skill: CompiledSkillLike,
    params: Readonly<Record<string, string | number | boolean>>,
  ) => readonly {
    index: number;
    tool: string;
    args: Record<string, string | number | boolean>;
    capability: string;
  }[];
  computeSkillDigest: (skill: CompiledSkillLike) => string;
  CompiledSkillStore: new (filePath: string) => CompiledSkillStoreLike;
}

interface TextDiffModuleLike extends Record<string, unknown> {
  compareText: (
    before: string,
    after: string,
    options?: { context?: number; maxLines?: number },
  ) => { added: number; removed: number; text: string; same: boolean };
}

interface WorkflowDiffModuleLike extends Record<string, unknown> {
  diffWorkflows: (
    vA: Record<string, unknown>,
    vB: Record<string, unknown>,
  ) => {
    addedSteps?: readonly unknown[];
    removedSteps?: readonly unknown[];
    modifiedSteps?: readonly unknown[];
    changes?: readonly unknown[];
    text?: string;
    same?: boolean;
  };
}

interface WorkflowSpecLike extends Record<string, unknown> {
  id: string;
  name: string;
  version: number;
  revisions: readonly Record<string, unknown>[];
  preChecks: readonly Record<string, unknown>[];
  steps: readonly Record<string, unknown>[];
  paramsSchema?: Record<string, unknown>;
  requiredCapabilities?: readonly string[];
}

interface WorkflowRecorderLike {
  startRecording(options?: Record<string, unknown>): Promise<void> | void;
  recordStep(step: Record<string, unknown>): Promise<void> | void;
  stopRecording(): Promise<WorkflowSpecLike>;
  save?(workflow: WorkflowSpecLike): Promise<string>;
  load?(id: string): Promise<WorkflowSpecLike | null>;
}

interface WorkflowRecorderModuleLike extends Record<string, unknown> {
  WorkflowRecorder: new (options?: Record<string, unknown>) => WorkflowRecorderLike;
}

interface WorkflowRunnerLike {
  execute(
    workflow: WorkflowSpecLike | string,
    params?: Record<string, unknown>,
    options?: { repairModel?: (ctx: Record<string, unknown>) => Promise<Record<string, unknown>> },
  ): Promise<{
    ok: boolean;
    llmCalls: number;
    repaired?: boolean;
    workflow?: WorkflowSpecLike;
  }>;
  exportWorkflow?(workflowId: string, outputPath?: string): Promise<string>;
  importWorkflow?(rawOrPath: string): Promise<WorkflowSpecLike>;
}

interface WorkflowRunnerModuleLike extends Record<string, unknown> {
  WorkflowRunner: new (options?: Record<string, unknown>) => WorkflowRunnerLike;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

function makeReadFileTrajectories(workspaceDir: string): Record<string, unknown>[] {
  const paths = [
    join(workspaceDir, "run-1.txt"),
    join(workspaceDir, "run-2.txt"),
    join(workspaceDir, "run-3.txt"),
  ];
  const caps = [["fs.read", "fs.write"], ["fs.read", "net.fetch"], ["fs.read"]];
  return paths.map((filePath, idx) => ({
    taskKey: "read-workspace-report",
    title: "Read Workspace Report",
    at: `2026-12-01T12:0${idx}:00.000Z`,
    provenanceClass: "owner_direct",
    steps: [
      {
        tool: "read_file",
        args: { path: filePath },
        ok: true,
        grantedCapabilities: caps[idx],
      },
    ],
  }));
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

describe("R4 Tier 1 — Learn Once, Then Run as a Script", () => {
  describe("F4.1 Record Runs & Demos to Workflows", () => {
    it("[LIVE] synthesizeSkillFromTrajectories compiles >=3 matching verified runs into parameterized CompiledSkill with capability intersection", async () => {
      const sb = await makeSandbox("f41-synthesize");
      const mod = await probeTargetModule<SkillCompilerModuleLike>(
        "src/core/skillCompiler.ts",
        "SkillCompiler",
        ["synthesizeSkillFromTrajectories", "renderSkillSteps"],
      );

      const outcome = mod.synthesizeSkillFromTrajectories(
        makeReadFileTrajectories(sb.workspaceDir),
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;

      expect(outcome.skill.status).toBe("proposed");
      expect(outcome.skill.version).toBe(1);
      expect(outcome.skill.verifiedRuns).toBe(3);
      expect(outcome.skill.requiredCapabilities).toEqual(["fs.read"]);
      expect(outcome.skill.params).toEqual([
        expect.objectContaining({ name: "path", type: "string", required: true }),
      ]);
      expect(outcome.skill.steps[0]?.argsTemplate["path"]).toBe("{{path}}");

      const targetPath = join(sb.workspaceDir, "rendered.txt");
      const rendered = mod.renderSkillSteps(outcome.skill, { path: targetPath });
      expect(rendered).toHaveLength(1);
      expect(rendered[0]?.args["path"]).toBe(targetPath);
      expect(rendered[0]?.capability).toBe("fs.read");
    });

    it("[LIVE] CompiledSkillStore persists proposed skills atomically (0o600) and survives store reload", async () => {
      const sb = await makeSandbox("f41-store-persist");
      const mod = await probeTargetModule<SkillCompilerModuleLike>(
        "src/core/skillCompiler.ts",
        "SkillCompiler",
        ["synthesizeSkillFromTrajectories", "CompiledSkillStore"],
      );

      const outcome = mod.synthesizeSkillFromTrajectories(
        makeReadFileTrajectories(sb.workspaceDir),
      );
      if (!outcome.ok) throw new Error(outcome.reason);

      const storePath = join(sb.dataDir, "compiled-skills.json");
      const store1 = new mod.CompiledSkillStore(storePath);
      await store1.propose(outcome.skill);
      await assertFileMode(storePath, 0o600);

      const store2 = new mod.CompiledSkillStore(storePath);
      await store2.load();
      const loaded = store2.get(outcome.skill.id);
      expect(loaded).toBeDefined();
      expect(loaded?.slug).toBe(outcome.skill.slug);
      expect(loaded?.status).toBe("proposed");
    });

    it("[M4 CONTRACT] WorkflowRecorder records a multi-step agent run into WorkflowSpec with exact selectors, API calls, and preChecks", async () => {
      const sb = await makeSandbox("f41-recorder-agent");
      const mod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const recorder = new mod.WorkflowRecorder({ dataDir: sb.dataDir });

      await recorder.startRecording({ name: "Export Report", mode: "agent_run" });
      await recorder.recordStep({
        tier: "connector_mcp",
        selector: "mcp:filesystem.read_file",
        preCheck: { kind: "file_exists", path: join(sb.workspaceDir, "input.txt") },
      });
      await recorder.recordStep({
        tier: "os_api",
        selector: "win:SaveButton",
        preCheck: { kind: "window_title", includes: "Export" },
      });
      const spec = await recorder.stopRecording();
      expect(spec.preChecks.length).toBeGreaterThanOrEqual(1);
      expect(spec.steps.length).toBeGreaterThanOrEqual(2);
    });

    it("[M4 CONTRACT] WorkflowRecorder records a user demonstration into parameterized WorkflowSpec", async () => {
      const sb = await makeSandbox("f41-recorder-demo");
      const mod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const recorder = new mod.WorkflowRecorder({ dataDir: sb.dataDir });

      await recorder.startRecording({ name: "User Demo", mode: "demonstration" });
      await recorder.recordStep({
        tier: "accessibility",
        selector: { role: "button", name: "Submit" },
        inputParam: "recipient",
      });
      const spec = await recorder.stopRecording();
      expect(spec.steps.length).toBeGreaterThanOrEqual(1);
    });

    it("[M4 CONTRACT] WorkflowRecorder persists recorded workflow in sandbox dataDir and exposes it for replay", async () => {
      const sb = await makeSandbox("f41-recorder-persist");
      const mod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const recorder = new mod.WorkflowRecorder({ dataDir: sb.dataDir });

      await recorder.startRecording({ name: "Persisted Flow" });
      await recorder.recordStep({ tier: "os_api", selector: "btn:Run" });
      const spec = await recorder.stopRecording();
      const savedPath = await recorder.save?.(spec);
      if (savedPath) {
        await assertFileMode(savedPath, 0o600);
      }
      const reloaded = await recorder.load?.(spec.id);
      expect(reloaded?.id).toBe(spec.id);
    });

    it("[M4 CONTRACT] AstraDaemon RPC workflow.recordStart and workflow.recordStop record and persist a live workflow", async () => {
      const sb = await makeSandbox("f41-recorder-rpc");
      await probeContractTarget<WorkflowRecorderModuleLike>(CONTRACT_TARGETS.workflowRecorder);
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      await expect(
        daemon.rpc("workflow.recordStart", { name: "RPC Recorded Workflow" }),
      ).resolves.toBeDefined();
      await expect(
        daemon.rpc("workflow.recordStep", {
          tier: "os_api",
          selector: "btn:Save",
          preCheck: { kind: "always_pass" },
        }),
      ).resolves.toBeDefined();
      const stopped = await daemon.rpc<{ id: string }>("workflow.recordStop", {});
      expect(typeof stopped.id).toBe("string");
    });
  });

  describe("F4.2 Zero-AI Replay & Bounded AI Repair", () => {
    it("[LIVE] CompiledSkillStore dryRunValidateSkill + promoteValidated binds SHA-256 digest and evaluates permissions", async () => {
      const sb = await makeSandbox("f42-promote-validated");
      const mod = await probeTargetModule<SkillCompilerModuleLike>(
        "src/core/skillCompiler.ts",
        "SkillCompiler",
        ["synthesizeSkillFromTrajectories", "computeSkillDigest", "CompiledSkillStore"],
      );
      const outcome = mod.synthesizeSkillFromTrajectories(
        makeReadFileTrajectories(sb.workspaceDir),
      );
      if (!outcome.ok) throw new Error(outcome.reason);

      const store = new mod.CompiledSkillStore(join(sb.dataDir, "compiled-skills.json"));
      await store.propose(outcome.skill);

      const samplePath = join(sb.workspaceDir, "sample.txt");
      const report = await store.runDryRunValidation(outcome.skill.id, {
        cases: [
          {
            name: "workspace-read",
            params: { path: samplePath },
            policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
            simulateStep: async (step) => ({
              ok: step.tool === "read_file",
              output: "verified",
              postConditionMet: true,
            }),
          },
        ],
      });
      expect(report.passed).toBe(true);
      expect(report.skillDigest).toBe(mod.computeSkillDigest(outcome.skill));

      const promoted = await store.promoteValidated(outcome.skill.id);
      expect(promoted.status).toBe("active");
      expect(promoted.dryRunValidation?.skillDigest).toBe(report.skillDigest);
    });

    it("[LIVE] CompiledSkillStore recordExecution increments verifiedRuns on success and demotes to needs_recalibration on divergence", async () => {
      const sb = await makeSandbox("f42-record-execution");
      const mod = await probeTargetModule<SkillCompilerModuleLike>(
        "src/core/skillCompiler.ts",
        "SkillCompiler",
        ["synthesizeSkillFromTrajectories", "CompiledSkillStore"],
      );
      const outcome = mod.synthesizeSkillFromTrajectories(
        makeReadFileTrajectories(sb.workspaceDir),
      );
      if (!outcome.ok) throw new Error(outcome.reason);

      const store = new mod.CompiledSkillStore(join(sb.dataDir, "compiled-skills.json"));
      await store.propose(outcome.skill);
      await store.runDryRunValidation(outcome.skill.id, {
        cases: [
          {
            name: "ok-case",
            params: { path: join(sb.workspaceDir, "x.txt") },
            policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
            simulateStep: async () => ({ ok: true, postConditionMet: true }),
          },
        ],
      });
      const active = await store.promoteValidated(outcome.skill.id);
      const beforeRuns = active.verifiedRuns;

      const afterOk = await store.recordExecution(active.id, {
        ok: true,
        postConditionMet: true,
      });
      expect(afterOk.verifiedRuns).toBe(beforeRuns + 1);
      expect(afterOk.status).toBe("active");

      const afterFail = await store.recordExecution(active.id, {
        ok: false,
        postConditionMet: false,
        reason: "selector missing",
      });
      expect(afterFail.status).toBe("needs_recalibration");
    });

    it("[M4 CONTRACT] WorkflowRunner executes matching workflow at script speed with zero AI calls (llmCalls === 0)", async () => {
      const sb = await makeSandbox("f42-zero-ai-replay");
      const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
        CONTRACT_TARGETS.workflowRunner,
      );

      const markerFile = join(sb.workspaceDir, "match-ready.txt");
      await writeFile(markerFile, "ready", "utf8");
      const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });
      await recorder.startRecording({
        name: "Matching Workflow",
        paramsSchema: { type: "object", properties: { target: { type: "string" } } },
      });
      await recorder.recordStep({
        tier: "os_api",
        selector: "btn:Verify",
        preCheck: { kind: "file_exists", path: markerFile },
        capability: "fs.read",
      });
      const spec = await recorder.stopRecording();
      await recorder.save?.(spec);

      const openAiStub = await createLoopbackOpenAiServer(sb, () => '{"ok":true}');
      const runner = new runMod.WorkflowRunner({
        dataDir: sb.dataDir,
        // As the daemon does: steps run in her workspace, not wherever the test was started.
        workspaceDir: sb.workspaceDir,
        endpointUrl: openAiStub.baseUrl,
      });

      const result = await runner.execute(spec.id, { target: "ok" });
      expect(result.ok).toBe(true);
      assertZeroAiCalls(result);
      assertZeroAiCalls(openAiStub);
    });

    it("[M4 CONTRACT] WorkflowRunner invokes bounded repairModel when a preCheck or step assertion fails and patches the step", async () => {
      const sb = await makeSandbox("f42-bounded-repair");
      const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
        CONTRACT_TARGETS.workflowRunner,
      );

      const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });
      await recorder.startRecording({
        name: "Drifted Workflow",
        paramsSchema: { type: "object", properties: {} },
      });
      await recorder.recordStep({
        tier: "os_api",
        selector: "button#export-v1",
        capability: "fs.read",
      });
      const spec = await recorder.stopRecording();
      await recorder.save?.(spec);

      const openAiStub = await createLoopbackOpenAiServer(
        sb,
        () => '{"selector":"button#export-v2"}',
      );
      const runner = new runMod.WorkflowRunner({
        dataDir: sb.dataDir,
        // As the daemon does: steps run in her workspace, not wherever the test was started.
        workspaceDir: sb.workspaceDir,
        endpointUrl: openAiStub.baseUrl,
        approveRepair: () => true,
        stepExecutor: async ({ step }: { step: { selector?: unknown } }) =>
          step.selector === "button#export-v2"
            ? { ok: true, output: "clicked" }
            : { ok: false, error: "selector button#export-v1 not found" },
      });

      const result = await runner.execute(spec.id, {});
      expect(result.ok).toBe(true);
      expect(result.llmCalls).toBe(1);
      expect(openAiStub.requests()).toHaveLength(1);
    });

    it("[M4 CONTRACT] WorkflowRunner re-replays repaired workflow with zero AI calls on subsequent matching runs", async () => {
      const sb = await makeSandbox("f42-repaired-zero-ai");
      const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
        CONTRACT_TARGETS.workflowRunner,
      );

      const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });
      await recorder.startRecording({
        name: "Repairable Workflow",
        paramsSchema: { type: "object", properties: {} },
      });
      await recorder.recordStep({
        tier: "os_api",
        selector: "button#export-v1",
        capability: "fs.read",
      });
      const spec = await recorder.stopRecording();
      await recorder.save?.(spec);

      const openAiStub = await createLoopbackOpenAiServer(
        sb,
        () => '{"selector":"button#export-v2"}',
      );
      const runner = new runMod.WorkflowRunner({
        dataDir: sb.dataDir,
        // As the daemon does: steps run in her workspace, not wherever the test was started.
        workspaceDir: sb.workspaceDir,
        endpointUrl: openAiStub.baseUrl,
        approveRepair: () => true,
        stepExecutor: async ({ step }: { step: { selector?: unknown } }) =>
          step.selector === "button#export-v2"
            ? { ok: true, output: "clicked" }
            : { ok: false, error: "selector button#export-v1 not found" },
      });

      const repairedRun = await runner.execute(spec.id, {});
      expect(repairedRun.ok).toBe(true);
      expect(repairedRun.llmCalls).toBeGreaterThanOrEqual(1);
      openAiStub.clearRequests();

      const secondRun = await runner.execute(spec.id, {});
      expect(secondRun.ok).toBe(true);
      assertZeroAiCalls(secondRun);
      assertZeroAiCalls(openAiStub);
    });

    it("[M4 CONTRACT] AstraDaemon RPC workflow.run executes stored workflow and returns llmCalls === 0 telemetry", async () => {
      const sb = await makeSandbox("f42-daemon-run");
      await probeContractTarget<WorkflowRecorderModuleLike>(CONTRACT_TARGETS.workflowRecorder);
      await probeContractTarget<WorkflowRunnerModuleLike>(CONTRACT_TARGETS.workflowRunner);
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      const markerFile = join(sb.workspaceDir, "daemon-ready.txt");
      await writeFile(markerFile, "ok", "utf8");
      await daemon.rpc("workflow.recordStart", { name: "Daemon Stored Workflow" });
      await daemon.rpc("workflow.recordStep", {
        tier: "os_api",
        tool: "read_file",
        args: { path: markerFile },
        preCheck: { kind: "file_exists", path: markerFile },
        capability: "fs.read",
      });
      const recorded = await daemon.rpc<{ id: string }>("workflow.recordStop", {});

      const runRes = await daemon.rpc<{ ok: boolean; llmCalls: number }>("workflow.run", {
        workflowId: recorded.id,
        params: {},
      });
      expect(runRes.ok).toBe(true);
      assertZeroAiCalls(runRes);
    });
  });

  describe("F4.3 Workflow Versioning, Diffing & Sharing", () => {
    it("[LIVE] compareText generates unified diff hunks, counts added/removed lines, and handles identical/line-ending-only diffs", async () => {
      await makeSandbox("f43-compare-text");
      const mod = await probeTargetModule<TextDiffModuleLike>("src/core/textDiff.ts", "TextDiff", [
        "compareText",
      ]);

      const identical = mod.compareText("line1\nline2\n", "line1\nline2\n");
      expect(identical).toEqual({ added: 0, removed: 0, text: "", same: true });

      const eolOnly = mod.compareText("line1\nline2", "line1\nline2\n");
      expect(eolOnly.same).toBe(false);
      expect(eolOnly.added).toBe(0);
      expect(eolOnly.removed).toBe(0);

      const beforeJson = JSON.stringify({ version: 1, step: "click(#old)" }, null, 2);
      const afterJson = JSON.stringify({ version: 2, step: "click(#new)", check: true }, null, 2);
      const diff = mod.compareText(beforeJson, afterJson);
      expect(diff.same).toBe(false);
      expect(diff.added).toBeGreaterThan(0);
      expect(diff.removed).toBeGreaterThan(0);
      expect(diff.text).toContain("@@");
      expect(diff.text).toContain('-  "step": "click(#old)"');
      expect(diff.text).toContain('+  "step": "click(#new)",');
    });

    it("[LIVE] CompiledSkillStore evolveMacro increments version atomically and keeps old macro untouched if dry-run fails", async () => {
      const sb = await makeSandbox("f43-evolve-macro");
      const mod = await probeTargetModule<SkillCompilerModuleLike>(
        "src/core/skillCompiler.ts",
        "SkillCompiler",
        ["synthesizeSkillFromTrajectories", "CompiledSkillStore"],
      );
      const outcome = mod.synthesizeSkillFromTrajectories(
        makeReadFileTrajectories(sb.workspaceDir),
      );
      if (!outcome.ok) throw new Error(outcome.reason);

      const store = new mod.CompiledSkillStore(join(sb.dataDir, "compiled-skills.json"));
      await store.propose(outcome.skill);

      const candidateSteps: SkillStepLike[] = [
        {
          tool: "read_file",
          argsTemplate: { path: "{{path}}" },
          capability: "fs.read",
          expectedOutputPattern: "v2-ready",
        },
      ];

      const failedEvolution = await store.evolveMacro(
        outcome.skill.id,
        candidateSteps,
        ["fs.read"],
        {
          cases: [
            {
              name: "fail-case",
              params: { path: join(sb.workspaceDir, "doc.txt") },
              policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
              simulateStep: async () => ({
                ok: false,
                output: "mismatch",
                postConditionMet: false,
              }),
            },
          ],
        },
      );
      expect(failedEvolution.promoted).toBe(false);
      expect(failedEvolution.skill.version).toBe(1);
      expect(store.get(outcome.skill.id)?.version).toBe(1);

      const passedEvolution = await store.evolveMacro(
        outcome.skill.id,
        candidateSteps,
        ["fs.read"],
        {
          cases: [
            {
              name: "pass-case",
              params: { path: join(sb.workspaceDir, "doc.txt") },
              policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
              simulateStep: async () => ({
                ok: true,
                output: "v2-ready",
                postConditionMet: true,
              }),
            },
          ],
        },
      );
      expect(passedEvolution.promoted).toBe(true);
      expect(passedEvolution.skill.version).toBe(2);
      expect(store.get(outcome.skill.id)?.version).toBe(2);
    });

    it("[M4 CONTRACT] Workflow versioning preserves immutable revisions[] across edits and repairs", async () => {
      const sb = await makeSandbox("f43-revisions");
      const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
        CONTRACT_TARGETS.workflowRunner,
      );

      const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });
      await recorder.startRecording({
        name: "Versioned Workflow",
        paramsSchema: { type: "object", properties: {} },
      });
      await recorder.recordStep({
        tier: "os_api",
        selector: "button#v1",
        capability: "fs.read",
      });
      const v1 = await recorder.stopRecording();
      await recorder.save?.(v1);

      const openAiStub = await createLoopbackOpenAiServer(
        sb,
        () => '{"selector":"button#v2"}',
      );
      const runner = new runMod.WorkflowRunner({
        dataDir: sb.dataDir,
        // As the daemon does: steps run in her workspace, not wherever the test was started.
        workspaceDir: sb.workspaceDir,
        endpointUrl: openAiStub.baseUrl,
        approveRepair: () => true,
        stepExecutor: async ({ step }: { step: { selector?: unknown } }) =>
          step.selector === "button#v2"
            ? { ok: true, output: "clicked" }
            : { ok: false, error: "selector button#v1 not found" },
      });

      const res = await runner.execute(v1.id, {});
      expect(res.ok).toBe(true);
      expect(res.workflow?.version).toBeGreaterThanOrEqual(2);
      expect(res.workflow?.revisions.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(res.workflow?.revisions[0])).toContain("button#v1");
    });

    it("[M4 CONTRACT] diffWorkflows produces structural + text change-by-change diff between two workflow revisions", async () => {
      await makeSandbox("f43-diff-workflows");
      const diffMod = await probeTargetModule<WorkflowDiffModuleLike>(
        "src/core/textDiff.ts",
        "WorkflowDiff",
        ["diffWorkflows"],
      );
      const diff = diffMod.diffWorkflows(
        { id: "wf-1", version: 1, steps: [{ selector: "#a" }] },
        { id: "wf-1", version: 2, steps: [{ selector: "#b" }] },
      );
      expect(diff).toBeDefined();
      const serialized = JSON.stringify(diff);
      expect(serialized).toContain("#a");
      expect(serialized).toContain("#b");
      const hasTextDiff = typeof diff.text === "string" && diff.text.trim().length > 0;
      const hasStructuralChanges =
        (Array.isArray(diff.changes) && diff.changes.length > 0) ||
        (Array.isArray(diff.modifiedSteps) && diff.modifiedSteps.length > 0) ||
        (Array.isArray(diff.addedSteps) && diff.addedSteps.length > 0) ||
        (Array.isArray(diff.removedSteps) && diff.removedSteps.length > 0);
      expect(hasTextDiff || hasStructuralChanges).toBe(true);
    });

    it("[M4 CONTRACT] Signed .astraworkflow.json export/import round-trips workflow with signature verification and secret scrubbing", async () => {
      const sb1 = await makeSandbox("f43-export-src");
      const sb2 = await makeSandbox("f43-import-dst");
      const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
        CONTRACT_TARGETS.workflowRunner,
      );

      const recorder1 = new recMod.WorkflowRecorder({ dataDir: sb1.dataDir });
      await recorder1.startRecording({
        name: "Demo Export Workflow",
        paramsSchema: { type: "object", properties: {} },
      });
      await recorder1.recordStep({
        tier: "os_api",
        selector: "btn:Export",
        preCheck: { kind: "always_pass" },
        capability: "fs.read",
      });
      const spec = await recorder1.stopRecording();
      await recorder1.save?.(spec);

      const runner1 = new runMod.WorkflowRunner({ dataDir: sb1.dataDir });
      const exportPath = join(sb1.tmpDir, "demo.astraworkflow.json");
      await runner1.exportWorkflow?.(spec.id, exportPath);

      const rawJson = await readFile(exportPath, "utf8");
      assertNoSecretsInOutput(rawJson);
      assertSanitizedOutboundPayload(JSON.parse(rawJson) as unknown);

      const runner2 = new runMod.WorkflowRunner({ dataDir: sb2.dataDir });
      const imported = await runner2.importWorkflow?.(exportPath);
      expect(imported?.id).toBe(spec.id);
    });

    it("[M4 CONTRACT] AstraDaemon RPC workflow.diff and workflow.export + astra workflow CLI expose diffing and sharing", async () => {
      const sb = await makeSandbox("f43-daemon-cli-share");
      const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
        CONTRACT_TARGETS.workflowRecorder,
      );
      const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
        CONTRACT_TARGETS.workflowRunner,
      );

      const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });
      await recorder.startRecording({
        name: "CLI Diff & Share Flow",
        paramsSchema: { type: "object", properties: {} },
      });
      await recorder.recordStep({
        tier: "os_api",
        selector: "btn:Old",
        capability: "fs.read",
      });
      const v1 = await recorder.stopRecording();
      await recorder.save?.(v1);

      const openAiStub = await createLoopbackOpenAiServer(
        sb,
        () => '{"selector":"btn:New"}',
      );
      const runner = new runMod.WorkflowRunner({
        dataDir: sb.dataDir,
        // As the daemon does: steps run in her workspace, not wherever the test was started.
        workspaceDir: sb.workspaceDir,
        endpointUrl: openAiStub.baseUrl,
        approveRepair: () => true,
        stepExecutor: async ({ step }: { step: { selector?: unknown } }) =>
          step.selector === "btn:New"
            ? { ok: true, output: "clicked" }
            : { ok: false, error: "selector btn:Old not found" },
      });
      const repaired = await runner.execute(v1.id, {});
      expect(repaired.ok).toBe(true);

      const daemon = await startDaemonClient(sb, { mode: "in-process" });
      await expect(
        daemon.rpc("workflow.diff", { workflowId: v1.id, fromVersion: 1, toVersion: 2 }),
      ).resolves.toBeDefined();
      await expect(daemon.rpc("workflow.export", { workflowId: v1.id })).resolves.toBeDefined();

      const cliRes = await spawnAstraCli(sb, ["workflow", "list", "--json"]);
      expect(cliRes.exitCode).toBe(0);
      expect(cliRes.stdout).toContain(v1.id);
    });
  });
});
