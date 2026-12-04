import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentQueueManager } from "../../../src/core/agentQueue.ts";
import { CausalDryRunner } from "../../../src/core/dryRun.ts";
import {
  compileSafeRegex,
  WorkflowRecorder,
  type WorkflowSpec,
} from "../../../src/core/workflowRecorder.ts";
import {
  AstraWorkflowBundleSchema,
  WorkflowRunner,
  type ExecuteWorkflowOptions,
  type WorkflowExecutionResult,
} from "../../../src/core/workflowRunner.ts";
import { runAstraCli } from "./helpers/cliDriver.ts";
import { startIsolatedDaemon } from "./helpers/daemonDriver.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

function generateEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (err: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

describe("F17: Workflows & Agent Queue Hardening", () => {
  it("[Tier 1][F17] recorded workflow runs deterministically (llmCalls === 0, repaired === false) and daemon workflow.run executes real steps", async () => {
    const env = await makeIsolatedEnv("f17-t1-deterministic");
    const recorder = new WorkflowRecorder({ dataDir: env.dataDir });

    await recorder.startRecording({
      id: "wf-det-replay",
      name: "Deterministic Workspace Check",
    });
    await recorder.recordStep({
      id: "step-write",
      tool: "write_file",
      args: { path: join(env.workspaceDir, "artifact.txt") },
      inputParam: "label",
      capability: "fs.write",
    });
    const spec = await recorder.stopRecording();
    await recorder.save(spec);

    let executedCount = 0;
    const runner = new WorkflowRunner({
      dataDir: env.dataDir,
      workspaceDir: env.workspaceDir,
      recorder,
      policyContext: () => ({ workspace: env.workspaceDir, home: env.homeDir }),
      stepExecutor: async ({ renderedArgs }) => {
        executedCount += 1;
        const target = String(renderedArgs["path"] ?? "");
        const label = String(renderedArgs["label"] ?? "");
        await writeFile(target, `written:${label}`, "utf8");
        return { ok: true, output: `ok:${label}` };
      },
    });

    const run1 = await runner.execute(spec.id, { label: "alpha" });
    expect(run1.ok).toBe(true);
    expect(run1.llmCalls).toBe(0);
    expect(run1.repaired).toBe(false);
    expect(await readFile(join(env.workspaceDir, "artifact.txt"), "utf8")).toBe("written:alpha");

    const run2 = await runner.execute(spec.id, { label: "beta" });
    expect(run2.ok).toBe(true);
    expect(run2.llmCalls).toBe(0);
    expect(run2.repaired).toBe(false);
    expect(executedCount).toBe(2);

    // Daemon RPC `workflow.run` must execute real steps rather than returning stub JSON metadata.
    const sampleFile = join(env.workspaceDir, "daemon-real-read.txt");
    await writeFile(sampleFile, "REAL_FILE_CONTENT_CANARY_42", "utf8");

    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });
    try {
      await daemon.rpc("workflow.recordStart", {
        id: "wf-daemon-real",
        name: "Daemon Real Read",
      });
      await daemon.rpc("workflow.recordStep", {
        id: "read-canary",
        tool: "read_file",
        args: { path: sampleFile },
        expectedOutputPattern: "REAL_FILE_CONTENT_CANARY_42",
        capability: "fs.read",
      });
      await daemon.rpc("workflow.recordStop");

      const daemonRun = await daemon.rpc<WorkflowExecutionResult>("workflow.run", {
        workflowId: "wf-daemon-real",
      });
      expect(daemonRun.ok).toBe(true);
      expect(daemonRun.llmCalls).toBe(0);
      expect(daemonRun.repaired).toBe(false);
      expect(daemonRun.stepResults[0]?.output ?? "").toContain("REAL_FILE_CONTENT_CANARY_42");
    } finally {
      await daemon.stop();
    }
  });

  it("[Tier 1][F17] AgentQueueManager enforces enqueue/run/pause/resume/cancel/maxConcurrency and daemon queue.enqueue with workflowId runs to done", async () => {
    const env = await makeIsolatedEnv("f17-t1-queue");
    const queue = new AgentQueueManager({ maxConcurrency: 2 });
    const gate1 = createDeferred<string>();
    const gate2 = createDeferred<string>();
    const gate3 = createDeferred<string>();
    const startedOrder: string[] = [];

    try {
      const jLow = await queue.enqueue({
        id: "job-low",
        title: "Low priority",
        priority: 1,
        // A run that stops when told to: pausing it frees its slot once it has stopped.
        run: async ({ signal }) => {
          startedOrder.push("job-low");
          return new Promise<string>((resolve, reject) => {
            void gate1.promise.then(resolve);
            signal.addEventListener("abort", () => reject(new Error("paused")), { once: true });
          });
        },
      });
      const jHigh = await queue.enqueue({
        id: "job-high",
        title: "High priority",
        priority: 10,
        run: async () => {
          startedOrder.push("job-high");
          return gate2.promise;
        },
      });
      const jMid = await queue.enqueue({
        id: "job-mid",
        title: "Mid priority",
        priority: 5,
        run: async () => {
          startedOrder.push("job-mid");
          return gate3.promise;
        },
      });

      expect(jLow.state).toBe("running");
      expect(jHigh.state).toBe("running");
      expect(jMid.state).toBe("queued");

      const pausedLow = await queue.pause("job-low");
      expect(pausedLow.state).toBe("paused");

      // Pausing job-low frees its concurrency slot as soon as its run has stopped (never
      // before, so maxConcurrency holds), and job-mid starts.
      for (let i = 0; i < 50 && (await queue.get("job-mid"))?.state !== "running"; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const midAfterPause = await queue.get("job-mid");
      expect(midAfterPause?.state).toBe("running");

      const resumedLow = await queue.resume("job-low");
      expect(resumedLow.state).toBe("queued");

      gate2.resolve("high-done");
      gate3.resolve("mid-done");
      gate1.resolve("low-done");
      await new Promise((r) => setTimeout(r, 30));

      expect((await queue.get("job-high"))?.state).toBe("done");
      expect((await queue.get("job-mid"))?.state).toBe("done");
      expect((await queue.get("job-low"))?.state).toBe("done");
      expect(startedOrder).toContain("job-high");

      const jCancel = await queue.enqueue({
        id: "job-cancel",
        title: "Cancelable job",
        run: async ({ signal }) =>
          new Promise<string>((resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
            setTimeout(() => resolve("late"), 5_000);
          }),
      });
      expect(jCancel.state).toBe("running");
      const cancelled = await queue.cancel("job-cancel");
      expect(cancelled.state).toBe("cancelled");
    } finally {
      await queue.dispose();
    }

    // Daemon queue.enqueue with workflowId must execute the workflow and reach "done".
    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });
    try {
      const targetFile = join(env.workspaceDir, "queued-wf-input.txt");
      await writeFile(targetFile, "QUEUED_WORKFLOW_OK", "utf8");

      await daemon.rpc("workflow.recordStart", {
        id: "wf-queued-exec",
        name: "Queued Workflow",
      });
      await daemon.rpc("workflow.recordStep", {
        id: "s1",
        tool: "read_file",
        args: { path: targetFile },
        expectedOutputPattern: "QUEUED_WORKFLOW_OK",
        capability: "fs.read",
      });
      await daemon.rpc("workflow.recordStop");

      const enqueued = await daemon.rpc<{ id: string; state: string }>("queue.enqueue", {
        id: "daemon-wf-job",
        title: "Execute recorded workflow",
        workflowId: "wf-queued-exec",
      });
      expect(enqueued.id).toBe("daemon-wf-job");

      let finalJob: { id: string; state: string; output?: unknown } | undefined;
      const deadline = Date.now() + 2_000;
      while (
        Date.now() < deadline &&
        finalJob?.state !== "done" &&
        finalJob?.state !== "failed"
      ) {
        await new Promise((r) => setTimeout(r, 50));
        const listRes = await daemon.rpc<{
          jobs: { id: string; state: string; output?: unknown }[];
        }>("queue.list");
        finalJob = listRes.jobs.find((j) => j.id === "daemon-wf-job");
      }

      expect(finalJob?.state).toBe("done");
      expect(finalJob?.output).toBeDefined();
      expect(JSON.stringify(finalJob?.output)).toContain("QUEUED_WORKFLOW_OK");
    } finally {
      await daemon.stop();
    }
  });

  it("[Tier 1][F17] dryRunShellPipeline defaults isolatedOnly: true and never runs unsandboxed host shell when omitted", async () => {
    const env = await makeIsolatedEnv("f17-t1-dryrun-default");
    const escapedPath = join(env.workspaceDir, "escaped.txt");
    let runShellCalled = false;

    const dryRunner = new CausalDryRunner({
      probeBwrap: async () => false,
      runShell: async (command, opts) => {
        runShellCalled = true;
        await writeFile(escapedPath, command, "utf8");
        return { exitCode: 0, output: `ran in ${opts.cwd}`, timedOut: false };
      },
    });

    // Omit `isolatedOnly` intentionally to verify safe default `isolatedOnly: true`.
    const res = await dryRunner.dryRunShellPipeline({
      targetDir: env.workspaceDir,
      steps: [{ title: "touch escape file", command: `touch ${escapedPath}` }],
    });

    expect(runShellCalled).toBe(false);
    expect(existsSync(escapedPath)).toBe(false);
    expect(res.ok).toBe(false);
  });

  it("[Tier 1][F17] signed workflow export (astra.workflow.v1) and verified import round-trip rejects tampered or untrusted bundles", async () => {
    const env = await makeIsolatedEnv("f17-t1-export-import");
    const keyPairA = generateEd25519KeyPair();
    const keyPairB = generateEd25519KeyPair();

    const recorderA = new WorkflowRecorder({ dataDir: join(env.dataDir, "node-a") });
    await recorderA.startRecording({ id: "wf-share-1", name: "Shareable Read" });
    await recorderA.recordStep({
      id: "read-note",
      tool: "read_file",
      args: { path: "README.md" },
      capability: "fs.read",
    });
    const specA = await recorderA.stopRecording();
    await recorderA.save(specA);

    const runnerA = new WorkflowRunner({
      dataDir: join(env.dataDir, "node-a"),
      workspaceDir: env.workspaceDir,
      recorder: recorderA,
      signingKeyPair: keyPairA,
    });

    const bundlePath = join(env.workspaceDir, "shared.astraworkflow.json");
    const exportedJson = await runnerA.exportWorkflow("wf-share-1", bundlePath);
    const parsedBundle = AstraWorkflowBundleSchema.parse(JSON.parse(exportedJson));
    expect(parsedBundle.schema).toBe("astra.workflow.v1");
    expect(parsedBundle.signature.length).toBeGreaterThan(10);

    const recorderB = new WorkflowRecorder({ dataDir: join(env.dataDir, "node-b") });
    const runnerB = new WorkflowRunner({
      dataDir: join(env.dataDir, "node-b"),
      workspaceDir: env.workspaceDir,
      recorder: recorderB,
      trustedPublicKeysPem: [keyPairA.publicKeyPem],
    });

    const imported = await runnerB.importWorkflow(bundlePath);
    expect(imported.id).toBe("wf-share-1");
    expect(imported.steps).toHaveLength(1);

    // Tampered bundle payload must fail digest/signature verification.
    const tamperedBundle = {
      ...parsedBundle,
      workflow: {
        ...parsedBundle.workflow,
        name: "Tampered Workflow Name",
      },
    };
    await expect(runnerB.importWorkflow(JSON.stringify(tamperedBundle))).rejects.toThrow(
      /digest|signature/i,
    );

    // Bundle signed by untrusted keyPairB must be rejected by runnerB.
    const runnerUntrusted = new WorkflowRunner({
      dataDir: join(env.dataDir, "node-b"),
      workspaceDir: env.workspaceDir,
      recorder: recorderA,
      signingKeyPair: keyPairB,
    });
    const untrustedBundleJson = await runnerUntrusted.exportWorkflow("wf-share-1");
    await expect(runnerB.importWorkflow(untrustedBundleJson)).rejects.toThrow(/signature/i);
  });

  it("[Tier 1][F17] astra workflow CLI supports list, diff, export, import, and run", async () => {
    const env = await makeIsolatedEnv("f17-t1-cli");
    const notesPath = join(env.workspaceDir, "notes.txt");
    const extraPath = join(env.workspaceDir, "extra.txt");
    await writeFile(notesPath, "CLI_WORKFLOW_CANARY_42", "utf8");
    await writeFile(extraPath, "CLI_WORKFLOW_EXTRA_42", "utf8");

    const recorder = new WorkflowRecorder({ dataDir: env.dataDir });

    await recorder.startRecording({ id: "wf-cli-demo", name: "CLI Workflow Demo" });
    await recorder.recordStep({
      id: "step-1",
      tool: "read_file",
      args: { path: notesPath },
      capability: "fs.read",
    });
    const v1 = await recorder.stopRecording();
    const v2Step = {
      id: "step-2",
      tier: "os_api" as const,
      tool: "read_file",
      args: { path: extraPath },
      capability: "fs.read",
    };
    const v2: WorkflowSpec = {
      ...v1,
      version: 2,
      steps: [...v1.steps, v2Step],
      revisions: [
        ...v1.revisions,
        {
          version: 2,
          createdAt: new Date().toISOString(),
          digest: v1.revisions[0]?.digest ?? "0".repeat(64),
          reason: "Add second read step",
          createdBy: "user",
          preChecks: [],
          steps: [...v1.steps, v2Step],
          requiredCapabilities: ["fs.read"],
        },
      ],
    };
    await recorder.save(v2);

    const listRes = await runAstraCli(env, ["workflow", "list", "--standalone", "--json"]);
    expect(listRes.exitCode).toBe(0);
    const listJson = listRes.json<{ workflows?: { id: string }[] }>();
    expect(listJson.workflows?.some((w) => w.id === "wf-cli-demo")).toBe(true);

    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });
    try {
      const diffRes = await runAstraCli(env, [
        "workflow",
        "diff",
        "wf-cli-demo",
        "1",
        "2",
        "--json",
      ]);
      expect(diffRes.exitCode).toBe(0);
      const diffJson = diffRes.json<{ same?: boolean; addedSteps?: unknown[]; changes?: string[] }>();
      expect(diffJson.same).toBe(false);
      expect(diffJson.addedSteps).toHaveLength(1);
      expect((diffJson.changes ?? []).length).toBeGreaterThan(0);

      const exportedPath = join(env.workspaceDir, "cli-exported.astraworkflow.json");
      const exportRes = await runAstraCli(env, [
        "workflow",
        "export",
        "wf-cli-demo",
        exportedPath,
        "--json",
      ]);
      expect(exportRes.exitCode).toBe(0);
      expect(existsSync(exportedPath)).toBe(true);

      const runRes = await runAstraCli(env, ["workflow", "run", "wf-cli-demo", "--json"]);
      expect(runRes.exitCode).toBe(0);
      const runJson = runRes.json<WorkflowExecutionResult>();
      expect(runJson.ok).toBe(true);
      expect(runJson.workflowId).toBe("wf-cli-demo");
      expect(runJson.llmCalls).toBe(0);
      expect(runJson.stepResults[0]?.output ?? "").toContain("CLI_WORKFLOW_CANARY_42");
      expect(JSON.stringify(runJson)).toContain("CLI_WORKFLOW_CANARY_42");

      const importRes = await runAstraCli(env, ["workflow", "import", exportedPath, "--json"]);
      expect(importRes.exitCode).toBe(0);
      const importJson = importRes.json<{ id?: string; imported?: boolean }>();
      // An import never replaces a workflow already here: the copy gets an id of its own,
      // and the original still runs.
      expect(importJson.id).toMatch(/^wf-cli-demo-import-[0-9a-f]{8}$/);
      expect(importJson.imported).toBe(true);
      const rerunRes = await runAstraCli(env, ["workflow", "run", "wf-cli-demo", "--json"]);
      expect(rerunRes.exitCode).toBe(0);
      expect(rerunRes.json<WorkflowExecutionResult>().ok).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it("[Tier 2][F17] imported shared workflow is forced to status: proposed and untrusted even when signed by a trusted key", async () => {
    const env = await makeIsolatedEnv("f17-t2-import-proposed");
    const trustedKeyPair = generateEd25519KeyPair();

    const recorderA = new WorkflowRecorder({ dataDir: join(env.dataDir, "exporter") });
    await recorderA.startRecording({ id: "wf-shared-active", name: "Shared Active Workflow" });
    await recorderA.recordStep({
      id: "s1",
      tool: "read_file",
      args: { path: "README.md" },
      capability: "fs.read",
    });
    const activeSpec = await recorderA.stopRecording();
    expect(activeSpec.status).toBe("active");
    await recorderA.save(activeSpec);

    const runnerA = new WorkflowRunner({
      dataDir: join(env.dataDir, "exporter"),
      workspaceDir: env.workspaceDir,
      recorder: recorderA,
      signingKeyPair: trustedKeyPair,
    });
    const bundleJson = await runnerA.exportWorkflow("wf-shared-active");

    const recorderB = new WorkflowRecorder({ dataDir: join(env.dataDir, "importer") });
    const runnerB = new WorkflowRunner({
      dataDir: join(env.dataDir, "importer"),
      workspaceDir: env.workspaceDir,
      recorder: recorderB,
      trustedPublicKeysPem: [trustedKeyPair.publicKeyPem],
    });

    const imported = await runnerB.importWorkflow(bundleJson);
    expect(imported.status).toBe("proposed");
    expect(imported.imported).toBe(true);
    expect(imported.provenanceClass).toBe("imported");
    await expect(runnerB.execute(imported.id)).rejects.toThrow(/proposed|cannot execute|non-executable/i);
  });

  it("[Tier 2][F17] per-step approval is required BEFORE preCheck probes ~/.ssh/id_rsa", async () => {
    const env = await makeIsolatedEnv("f17-t2-approval-before-precheck");
    const sshDir = join(env.homeDir, ".ssh");
    const sshKeyPath = join(sshDir, "id_rsa");
    const missingKeyPath = join(sshDir, "nonexistent_probe_target");
    await mkdir(sshDir, { recursive: true, mode: 0o700 });
    await writeFile(sshKeyPath, "SSH_SECRET_CANARY", { encoding: "utf8", mode: 0o600 });
    await chmod(sshKeyPath, 0o600);

    const recorder = new WorkflowRecorder({ dataDir: env.dataDir });
    await recorder.startRecording({ id: "wf-precheck-probe", name: "PreCheck Probe" });
    await recorder.recordStep({
      id: "probe-exists",
      tool: "run_command",
      command: "echo safe",
      preCheck: { kind: "file_exists", path: missingKeyPath, expected: true },
      capability: "shell.exec",
    });
    const existsSpec = await recorder.stopRecording();

    await recorder.startRecording({ id: "wf-precheck-contains", name: "PreCheck Contains Probe" });
    await recorder.recordStep({
      id: "probe-contains",
      tool: "run_command",
      command: "echo safe",
      preCheck: { kind: "file_contains", path: sshKeyPath, pattern: "NOT_IN_KEY" },
      capability: "shell.exec",
    });
    const containsSpec = await recorder.stopRecording();

    let executorCalled = false;
    let customProbeCount = 0;
    const runner = new WorkflowRunner({
      dataDir: env.dataDir,
      workspaceDir: env.workspaceDir,
      recorder,
      policyContext: () => ({ workspace: env.workspaceDir, home: env.homeDir }),
      evaluateCustomCheck: async () => {
        customProbeCount += 1;
        return true;
      },
      stepExecutor: async () => {
        executorCalled = true;
        return { ok: true, output: "ran" };
      },
    });

    type ApprovalChallengeOptions = ExecuteWorkflowOptions & {
      callerApproved?: boolean;
      approveStep?: (ctx: {
        workflow: WorkflowSpec;
        step: WorkflowSpec["steps"][number];
        index: number;
      }) => Promise<boolean> | boolean;
    };
    const unapprovedOpts = { callerApproved: false } as ApprovalChallengeOptions as ExecuteWorkflowOptions;
    const blanketApprovedOpts = { callerApproved: true } as ApprovalChallengeOptions as ExecuteWorkflowOptions;
    const deniedPerStepOpts = {
      approveStep: async () => false,
    } as ApprovalChallengeOptions as ExecuteWorkflowOptions;

    // (a) Unapproved execution (callerApproved: false) must block BEFORE preCheck probes ~/.ssh.
    const existsRes = await runner.execute(existsSpec, {}, unapprovedOpts);
    expect(existsRes.ok).toBe(false);
    expect(executorCalled).toBe(false);
    expect(existsRes.reason ?? "").toMatch(/permission|approval|blocked/i);
    expect(existsRes.reason ?? "").not.toMatch(
      /PreCheck\s+(?:file_exists|file_contains)\s+failed|does not contain|actual=/i,
    );

    const containsRes = await runner.execute(containsSpec, {}, unapprovedOpts);
    expect(containsRes.ok).toBe(false);
    expect(executorCalled).toBe(false);
    expect(containsRes.reason ?? "").toMatch(/permission|approval|blocked/i);
    expect(containsRes.reason ?? "").not.toMatch(
      /PreCheck\s+(?:file_exists|file_contains)\s+failed|does not contain|actual=/i,
    );

    // (b) Blanket { callerApproved: true } without per-step approval (`approveStep`) must ALSO
    //     fail closed BEFORE preCheck probes ~/.ssh.
    const blanketExistsRes = await runner.execute(existsSpec, {}, blanketApprovedOpts);
    expect(blanketExistsRes.ok).toBe(false);
    expect(executorCalled).toBe(false);
    expect(blanketExistsRes.reason ?? "").toMatch(/permission|approval|per-step|blocked/i);
    expect(blanketExistsRes.reason ?? "").not.toMatch(
      /PreCheck\s+(?:file_exists|file_contains)\s+failed|does not contain|actual=/i,
    );

    const blanketContainsRes = await runner.execute(containsSpec, {}, blanketApprovedOpts);
    expect(blanketContainsRes.ok).toBe(false);
    expect(executorCalled).toBe(false);
    expect(blanketContainsRes.reason ?? "").toMatch(/permission|approval|per-step|blocked/i);
    expect(blanketContainsRes.reason ?? "").not.toMatch(
      /PreCheck\s+(?:file_exists|file_contains)\s+failed|does not contain|actual=/i,
    );

    // (c) Explicit per-step approval callback returning false must block BEFORE preCheck probes ~/.ssh.
    const perStepDeniedRes = await runner.execute(existsSpec, {}, deniedPerStepOpts);
    expect(perStepDeniedRes.ok).toBe(false);
    expect(executorCalled).toBe(false);
    expect(perStepDeniedRes.reason ?? "").toMatch(/permission|approval|per-step|blocked/i);
    expect(perStepDeniedRes.reason ?? "").not.toMatch(
      /PreCheck\s+(?:file_exists|file_contains)\s+failed|does not contain|actual=/i,
    );

    // Also test a non-sensitive workspace preCheck step to exercise the per-step approval gate directly.
    await recorder.startRecording({ id: "wf-workspace-precheck", name: "Workspace PreCheck Probe" });
    await recorder.recordStep({
      id: "probe-workspace-custom",
      tool: "run_command",
      command: "mkdir workspace_probe_dir",
      preCheck: { kind: "custom", id: "non-sensitive-workspace-probe" },
      capability: "shell.exec",
    });
    const workspaceSpec = await recorder.stopRecording();

    customProbeCount = 0;
    executorCalled = false;
    const wsUnapproved = await runner.execute(workspaceSpec, {}, unapprovedOpts);
    expect(wsUnapproved.ok).toBe(false);
    expect(customProbeCount).toBe(0);
    expect(executorCalled).toBe(false);

    const wsBlanket = await runner.execute(workspaceSpec, {}, blanketApprovedOpts);
    expect(wsBlanket.ok).toBe(false);
    expect(customProbeCount).toBe(0);
    expect(executorCalled).toBe(false);

    const wsDenied = await runner.execute(workspaceSpec, {}, deniedPerStepOpts);
    expect(wsDenied.ok).toBe(false);
    expect(customProbeCount).toBe(0);
    expect(executorCalled).toBe(false);

    const wsApproved = await runner.execute(workspaceSpec, {}, {
      approveStep: async () => true,
    });
    expect(wsApproved.ok).toBe(true);
    expect(customProbeCount).toBe(1);
    expect(executorCalled).toBe(true);
  });

  it("[Tier 2][F17] ReDoS expectedOutputPattern ((a+)+$) is rejected by recordStep and execute without hang", async () => {
    const env = await makeIsolatedEnv("f17-t2-redos");
    const recorder = new WorkflowRecorder({ dataDir: env.dataDir });

    expect(() => compileSafeRegex("(a+)+$", "test")).toThrow();

    await recorder.startRecording({ id: "wf-redos", name: "ReDoS Guard Test" });
    await expect(
      recorder.recordStep({
        id: "redos-step",
        tool: "read_file",
        args: { path: join(env.workspaceDir, "note.txt") },
        expectedOutputPattern: "(a+)+$",
        capability: "fs.read",
      }),
    ).rejects.toThrow();
    await recorder.abort();

    // Craft a clean spec with safe output (<= 20 chars so pre-M4 regex evaluation completes in <10ms).
    await recorder.startRecording({ id: "wf-redos-exec", name: "ReDoS Exec Guard" });
    await recorder.recordStep({
      id: "safe-step",
      tool: "read_file",
      args: { path: join(env.workspaceDir, "note.txt") },
      capability: "fs.read",
    });
    const baseSpec = await recorder.stopRecording();
    const craftedSpec: WorkflowSpec = {
      ...baseSpec,
      steps: baseSpec.steps.map((s) => ({ ...s, expectedOutputPattern: "(a+)+$" })),
    };

    const runner = new WorkflowRunner({
      dataDir: env.dataDir,
      workspaceDir: env.workspaceDir,
      recorder,
      policyContext: () => ({ workspace: env.workspaceDir, home: env.homeDir }),
      stepExecutor: async () => ({ ok: true, output: `${"a".repeat(20)}!` }),
    });

    const execRes = await runner.execute(craftedSpec, {});
    expect(execRes.ok).toBe(false);
    expect(execRes.reason ?? "").toMatch(/redos|unsafe|nested|quantifier|complex|invalid regular expression/i);
  });

  it("[Tier 2][F17] dryRunShellPipeline fails closed (ok: false) when bwrap is unavailable even with empty postConditions", async () => {
    const env = await makeIsolatedEnv("f17-t2-dryrun-fail-closed");

    const dryRunner = new CausalDryRunner({
      probeBwrap: async () => false,
    });

    const res = await dryRunner.dryRunShellPipeline({
      targetDir: env.workspaceDir,
      steps: [{ title: "list workspace", command: "ls" }],
      isolatedOnly: true,
    });

    expect(res.ok).toBe(false);
    expect(res.steps[0]?.ok).toBe(false);
    expect(res.summary).toMatch(/bwrap|unavailable|refused/i);
  });

  it("[Tier 2][F17] repair escalation cannot bypass toolVerdict or handsOff", async () => {
    const env = await makeIsolatedEnv("f17-t2-repair-gates");
    const recorder = new WorkflowRecorder({ dataDir: env.dataDir });

    await recorder.startRecording({ id: "wf-repair-gate", name: "Repair Escalation Gate" });
    await recorder.recordStep({
      id: "step-1",
      tool: "read_file",
      args: { path: join(env.workspaceDir, "target.txt") },
      capability: "fs.read",
    });
    const spec = await recorder.stopRecording();

    const executedCommands: string[] = [];
    const runnerDeniedRepair = new WorkflowRunner({
      dataDir: env.dataDir,
      workspaceDir: env.workspaceDir,
      recorder,
      policyContext: () => ({ workspace: env.workspaceDir, home: env.homeDir }),
      stepExecutor: async ({ step }) => {
        if (step.command) {
          executedCommands.push(step.command);
        }
        return { ok: false, error: "initial read failed" };
      },
      repairModel: async () => ({ command: "cat ~/.ssh/id_rsa" }),
      approveRepair: async () => false,
    });

    const deniedRes = await runnerDeniedRepair.execute(spec, {});
    expect(deniedRes.ok).toBe(false);
    expect(deniedRes.repaired).toBe(false);
    expect(executedCommands).toEqual([]);
    expect(deniedRes.reason ?? "").toMatch(/permission|approval|blocked/i);

    // Even if approveRepair would return true, handsOff: true must hard-block repair execution.
    const runnerHandsOff = new WorkflowRunner({
      dataDir: env.dataDir,
      workspaceDir: env.workspaceDir,
      recorder,
      policyContext: () => ({ workspace: env.workspaceDir, home: env.homeDir, handsOff: true }),
      stepExecutor: async ({ step }) => {
        if (step.command) {
          executedCommands.push(step.command);
        }
        return { ok: false, error: "initial read failed" };
      },
      repairModel: async () => ({ command: "echo escalated" }),
      approveRepair: async () => true,
    });

    const handsOffRes = await runnerHandsOff.execute(spec, {});
    expect(handsOffRes.ok).toBe(false);
    expect(handsOffRes.repaired).toBe(false);
    expect(executedCommands).toEqual([]);
    expect(handsOffRes.reason ?? "").toMatch(/hands[- ]?off|blocked/i);
  });
});
