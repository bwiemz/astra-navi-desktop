import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQueueManager } from "../src/core/agentQueue.ts";
import {
  buildArtifactProbe,
  DurableExecutionStore,
  fileStateProbe,
  getResumableCheckpoints,
  gitStatusProbe,
  listVerifiedOutcomes,
  receiptStoreProbe,
  SEALED_DURABLE_EXECUTION_FILE,
  setDefaultDurableExecutionStore,
  type DurableWorkflowRunCheckpoint,
  type ReconciliationReport,
  type ResumableCheckpointSummary,
  type VerifiedOutcome,
} from "../src/core/durableCheckpoints.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import {
  WorkflowRunner,
  type WorkflowExecutionResult,
  type WorkflowRunCheckpoint,
} from "../src/core/workflowRunner.ts";
import type { CrashWorkerConfig } from "./helpers/durableCrashWorker.ts";
import { howItEnded, type ChildEnd } from "./helpers/killedChild.ts";
import { testLimit } from "./helpers/testLimit.ts";

const execFileAsync = promisify(execFile);
const WORKER_SCRIPT = join(import.meta.dirname, "helpers", "durableCrashWorker.ts");

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setDefaultDurableExecutionStore(null);
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface WorkerSummary {
  pid: number;
  mode: CrashWorkerConfig["mode"];
  reconciliationReport: ReconciliationReport | null;
  executionResult: WorkflowExecutionResult;
  durableRun: DurableWorkflowRunCheckpoint | undefined;
  verifiedOutcomes: VerifiedOutcome[];
  resumableCheckpoints: ResumableCheckpointSummary[];
}

/**
 * Spawns a real child Node subprocess executing the crash worker, waits until stdout emits
 * `waitForMarker`, and then immediately kills the child with a real OS `SIGKILL`. `howItEnded`
 * on the result says "killed" only for that kill: on Windows a kill shows exit code 1 and no
 * signal, and the worker marks every end of its own.
 */
async function spawnAndSigkillAtMarker(
  config: CrashWorkerConfig,
  waitForMarker: string,
): Promise<ChildEnd & { pid: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_SCRIPT], {
      env: {
        ...process.env,
        DURABLE_CRASH_WORKER_CONFIG: JSON.stringify(config),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (!pid) {
      reject(new Error("Failed to spawn crash worker subprocess."));
      return;
    }

    let stdout = "";
    let stderr = "";
    let killed = false;

    const timeout = setTimeout(() => {
      if (!killed) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
        reject(
          new Error(
            `Timed out waiting for marker "${waitForMarker}". stdout=${stdout} stderr=${stderr}`,
          ),
        );
      }
    }, 20_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (!killed && stdout.includes(waitForMarker)) {
        killed = true;
        process.kill(pid, "SIGKILL");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    child.on("exit", (code, signal) => {
      clearTimeout(timeout);
      resolve({ pid, signal, code, stdout, stderr });
    });
  });
}

/**
 * Spawns a completely fresh child Node subprocess in `resume` mode and parses its structured output.
 */
async function spawnResumeWorker(config: CrashWorkerConfig): Promise<WorkerSummary> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_SCRIPT], {
      env: {
        ...process.env,
        DURABLE_CRASH_WORKER_CONFIG: JSON.stringify(config),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      if (child.pid) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      reject(new Error(`Resume worker timed out. stdout=${stdout} stderr=${stderr}`));
    }, 20_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(
          new Error(
            `Resume worker exited with code=${String(code)} signal=${String(signal)} stderr=${stderr}`,
          ),
        );
        return;
      }
      const line = stdout
        .split(/\r?\n/)
        .find((entry) => entry.startsWith("WORKER_RESULT:"));
      if (!line) {
        reject(new Error(`Missing WORKER_RESULT in resume worker stdout: ${stdout}`));
        return;
      }
      resolve(JSON.parse(line.slice("WORKER_RESULT:".length)) as WorkerSummary);
    });
  });
}

async function readJsonLines(filePath: string): Promise<Record<string, unknown>[]> {
  if (!existsSync(filePath)) return [];
  const raw = await readFile(filePath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("Live SIGKILL crash-recovery physical tests (real Node subprocesses)", () => {
  it("Case A: SIGKILL after Step 1, mid-Step 2 BEFORE external side effect -> probes not_applied, retries Step 2 & 3, Step 1 not repeated, 1 ledger entry", async () => {
    const dir = await makeTempDir("astra-sigkill-case-a-");
    const statePath = join(dir, "durable-execution.json");
    const ledgerPath = join(dir, "external-ledger.jsonl");
    const executionLogPath = join(dir, "step-executions.jsonl");
    const runId = "wfrun-sigkill-case-a";
    const step2Key = "idem-case-a-receipt-001";

    const crash = await spawnAndSigkillAtMarker(
      {
        mode: "crash_before_external_effect",
        statePath,
        ledgerPath,
        executionLogPath,
        workspaceDir: dir,
        runId,
        workflowId: "wf-sigkill-case-a",
        missionId: "mission-case-a",
        step2IdempotencyKey: step2Key,
        probeKind: "receipt_store",
      },
      "READY_FOR_SIGKILL:BEFORE_EXTERNAL_EFFECT",
    );

    expect(howItEnded(crash)).toBe("killed");

    // Inspect raw durable state file immediately after SIGKILL:
    // Step 0 must be `verified_done`, Step 1 must ALREADY be fenced as `in_flight_external`,
    // and external ledger must still be empty.
    const postCrashStore = new DurableExecutionStore({ statePath });
    await postCrashStore.load();
    const crashedRun = postCrashStore.getWorkflowRun(runId);
    expect(crashedRun?.status).toBe("in_flight_external");
    expect(crashedRun?.stepStates[0]?.status).toBe("verified_done");
    expect(crashedRun?.stepStates[1]?.status).toBe("in_flight_external");
    expect(crashedRun?.stepStates[1]?.idempotencyKey).toBe(step2Key);
    expect(await readJsonLines(ledgerPath)).toHaveLength(0);

    // Restart a completely fresh OS process against the same state directory.
    const resumed = await spawnResumeWorker({
      mode: "resume",
      statePath,
      ledgerPath,
      executionLogPath,
      workspaceDir: dir,
      runId,
      workflowId: "wf-sigkill-case-a",
      missionId: "mission-case-a",
      step2IdempotencyKey: step2Key,
      probeKind: "receipt_store",
    });

    expect(resumed.pid).not.toBe(crash.pid);
    expect(resumed.reconciliationReport?.items).toEqual([
      expect.objectContaining({
        entityType: "workflow_step",
        id: runId,
        stepIndex: 1,
        previousStatus: "in_flight_external",
        intermediateStatus: "unknown_after_crash",
        finalStatus: "pending",
        probeVerdict: "not_applied",
        action: "scheduled_safe_retry",
      }),
    ]);

    expect(resumed.executionResult.ok).toBe(true);
    expect(resumed.durableRun?.status).toBe("verified_done");
    expect(resumed.durableRun?.currentStepIndex).toBe(3);

    // Verify exact step execution counts across BOTH processes:
    const executions = await readJsonLines(executionLogPath);
    const step1Runs = executions.filter((e) => e["stepId"] === "step-prepare");
    const step2Runs = executions.filter((e) => e["stepId"] === "step-dispatch-external");
    const step3Runs = executions.filter((e) => e["stepId"] === "step-finalize");

    expect(step1Runs).toHaveLength(1);
    expect(step1Runs[0]?.["pid"]).toBe(crash.pid);
    expect(step2Runs).toHaveLength(1);
    expect(step2Runs[0]?.["pid"]).toBe(resumed.pid);
    expect(step3Runs).toHaveLength(1);
    expect(step3Runs[0]?.["pid"]).toBe(resumed.pid);

    // External side-effect ledger has EXACTLY 1 entry.
    const ledger = await readJsonLines(ledgerPath);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.["idempotencyKey"]).toBe(step2Key);
    expect(ledger[0]?.["pid"]).toBe(resumed.pid);
  }, testLimit(30_000));

  it("Case B: SIGKILL AFTER Step 2 wrote external side effect, BEFORE durable verification -> probe discovers receipt, skips re-execution (ZERO duplicates!), finishes Step 3", async () => {
    const dir = await makeTempDir("astra-sigkill-case-b-");
    const statePath = join(dir, "durable-execution.json");
    const ledgerPath = join(dir, "external-ledger.jsonl");
    const executionLogPath = join(dir, "step-executions.jsonl");
    const runId = "wfrun-sigkill-case-b";
    const step2Key = "idem-case-b-receipt-002";

    const crash = await spawnAndSigkillAtMarker(
      {
        mode: "crash_after_external_effect_before_verify",
        statePath,
        ledgerPath,
        executionLogPath,
        workspaceDir: dir,
        runId,
        workflowId: "wf-sigkill-case-b",
        missionId: "mission-case-b",
        step2IdempotencyKey: step2Key,
        probeKind: "receipt_store",
      },
      "READY_FOR_SIGKILL:AFTER_EXTERNAL_EFFECT",
    );

    expect(howItEnded(crash)).toBe("killed");

    // Immediately after SIGKILL: external ledger ALREADY has 1 receipt from Child 1,
    // while durable checkpoint STILL shows Step 2 as `in_flight_external` (unverified!).
    const ledgerBeforeResume = await readJsonLines(ledgerPath);
    expect(ledgerBeforeResume).toHaveLength(1);
    expect(ledgerBeforeResume[0]?.["idempotencyKey"]).toBe(step2Key);
    expect(ledgerBeforeResume[0]?.["pid"]).toBe(crash.pid);

    const postCrashStore = new DurableExecutionStore({ statePath });
    await postCrashStore.load();
    expect(postCrashStore.getWorkflowRun(runId)?.stepStates[1]?.status).toBe("in_flight_external");

    // Restart a completely fresh OS process against the same state directory.
    const resumed = await spawnResumeWorker({
      mode: "resume",
      statePath,
      ledgerPath,
      executionLogPath,
      workspaceDir: dir,
      runId,
      workflowId: "wf-sigkill-case-b",
      missionId: "mission-case-b",
      step2IdempotencyKey: step2Key,
      probeKind: "receipt_store",
    });

    expect(resumed.pid).not.toBe(crash.pid);
    expect(resumed.reconciliationReport?.items).toEqual([
      expect.objectContaining({
        entityType: "workflow_step",
        id: runId,
        stepIndex: 1,
        previousStatus: "in_flight_external",
        intermediateStatus: "unknown_after_crash",
        finalStatus: "verified_done",
        probeVerdict: "already_applied",
        action: "recovered_already_applied",
        receipt: expect.objectContaining({
          idempotencyKey: step2Key,
          pid: crash.pid,
        }),
      }),
    ]);

    expect(resumed.executionResult.ok).toBe(true);
    expect(resumed.durableRun?.status).toBe("verified_done");
    expect(resumed.executionResult.stepResults[1]).toMatchObject({
      stepId: "step-dispatch-external",
      ok: true,
      recoveredByProbe: true,
      receipt: expect.objectContaining({ idempotencyKey: step2Key, pid: crash.pid }),
    });

    // ZERO duplicate execution: Step 1 & Step 2 ran ONLY in Child 1; Step 3 ran ONLY in Child 2!
    const executions = await readJsonLines(executionLogPath);
    const step1Runs = executions.filter((e) => e["stepId"] === "step-prepare");
    const step2Runs = executions.filter((e) => e["stepId"] === "step-dispatch-external");
    const step3Runs = executions.filter((e) => e["stepId"] === "step-finalize");

    expect(step1Runs).toHaveLength(1);
    expect(step1Runs[0]?.["pid"]).toBe(crash.pid);
    expect(step2Runs).toHaveLength(1);
    expect(step2Runs[0]?.["pid"]).toBe(crash.pid);
    expect(step3Runs).toHaveLength(1);
    expect(step3Runs[0]?.["pid"]).toBe(resumed.pid);

    // External side-effect ledger has EXACTLY 1 entry — ZERO duplicate external execution!
    const ledgerAfterResume = await readJsonLines(ledgerPath);
    expect(ledgerAfterResume).toHaveLength(1);
    expect(ledgerAfterResume[0]?.["idempotencyKey"]).toBe(step2Key);
    expect(ledgerAfterResume[0]?.["pid"]).toBe(crash.pid);

    // Verified outcomes include the recovered probe outcome for Mission Inbox / Character State!
    const recoveredOutcome = resumed.verifiedOutcomes.find(
      (o) => o.stepId === "step-dispatch-external",
    );
    expect(recoveredOutcome).toMatchObject({
      missionId: "mission-case-b",
      status: "recovered_verified",
      recoveredByProbe: true,
      idempotencyKey: step2Key,
    });
  }, testLimit(30_000));

  it("Case C: SIGKILL mid-external action with no probe or indeterminate probe -> transitions to waiting_approval instead of blind retry, then honors explicit user decision", async () => {
    const dir = await makeTempDir("astra-sigkill-case-c-");
    const statePath = join(dir, "durable-execution.json");
    const ledgerPath = join(dir, "external-ledger.jsonl");
    const executionLogPath = join(dir, "step-executions.jsonl");
    const runId = "wfrun-sigkill-case-c";
    const step2Key = "idem-case-c-opaque-003";

    const crash = await spawnAndSigkillAtMarker(
      {
        mode: "crash_indeterminate_before_verify",
        statePath,
        ledgerPath,
        executionLogPath,
        workspaceDir: dir,
        runId,
        workflowId: "wf-sigkill-case-c",
        missionId: "mission-case-c",
        step2IdempotencyKey: step2Key,
        probeKind: "unregistered_opaque_provider",
      },
      "READY_FOR_SIGKILL:INDETERMINATE",
    );

    expect(howItEnded(crash)).toBe("killed");

    // Restart with no probe registered for `unregistered_opaque_provider`:
    // MUST escalate to `waiting_approval` and NEVER blindly retry!
    const resumed = await spawnResumeWorker({
      mode: "resume",
      statePath,
      ledgerPath,
      executionLogPath,
      workspaceDir: dir,
      runId,
      workflowId: "wf-sigkill-case-c",
      missionId: "mission-case-c",
      step2IdempotencyKey: step2Key,
      probeKind: "unregistered_opaque_provider",
    });

    expect(resumed.reconciliationReport?.items).toEqual([
      expect.objectContaining({
        entityType: "workflow_step",
        id: runId,
        stepIndex: 1,
        previousStatus: "in_flight_external",
        intermediateStatus: "unknown_after_crash",
        finalStatus: "waiting_approval",
        probeVerdict: "indeterminate",
        action: "escalated_waiting_approval",
      }),
    ]);
    expect(resumed.executionResult.ok).toBe(false);
    expect(resumed.executionResult.waitingApproval).toBe(true);
    expect(resumed.executionResult.crashRecoveryWarning).toMatch(/NOT automatically retried/i);
    expect(resumed.durableRun?.status).toBe("waiting_approval");
    expect(resumed.durableRun?.stepStates[1]?.status).toBe("waiting_approval");
    expect(resumed.resumableCheckpoints).toEqual([
      expect.objectContaining({
        entityType: "workflow_run",
        id: runId,
        status: "waiting_approval",
        waitingApproval: true,
      }),
    ]);

    // Confirm ZERO blind retry happened: Step 2 and Step 3 did NOT execute!
    const executionsBeforeDecision = await readJsonLines(executionLogPath);
    expect(executionsBeforeDecision.map((e) => e["stepId"])).toEqual(["step-prepare"]);
    expect(await readJsonLines(ledgerPath)).toHaveLength(0);

    // Explicit user decision `retry`: safely runs Step 2 & Step 3 without repeating Step 1!
    const resolved = await spawnResumeWorker({
      mode: "resume",
      statePath,
      ledgerPath,
      executionLogPath,
      workspaceDir: dir,
      runId,
      workflowId: "wf-sigkill-case-c",
      missionId: "mission-case-c",
      step2IdempotencyKey: step2Key,
      probeKind: "unregistered_opaque_provider",
      crashRecoveryDecision: {
        stepIndex: 1,
        action: "retry",
      },
    });

    expect(resolved.executionResult.ok).toBe(true);
    expect(resolved.durableRun?.status).toBe("verified_done");
    const finalExecs = await readJsonLines(executionLogPath);
    expect(finalExecs.map((e) => e["stepId"])).toEqual([
      "step-prepare",
      "step-dispatch-external",
      "step-finalize",
    ]);
    expect(await readJsonLines(ledgerPath)).toHaveLength(1);
  }, testLimit(30_000));

  it("Case C (indeterminate custom probe) -> escalates to waiting_approval and honors mark_verified without re-running Step 2", async () => {
    const dir = await makeTempDir("astra-sigkill-case-c2-");
    const statePath = join(dir, "durable-execution.json");
    const ledgerPath = join(dir, "external-ledger.jsonl");
    const executionLogPath = join(dir, "step-executions.jsonl");
    const runId = "wfrun-sigkill-case-c2";
    const step2Key = "idem-case-c2-indet-004";

    const crash = await spawnAndSigkillAtMarker(
      {
        mode: "crash_indeterminate_before_verify",
        statePath,
        ledgerPath,
        executionLogPath,
        workspaceDir: dir,
        runId,
        workflowId: "wf-sigkill-case-c2",
        missionId: "mission-case-c2",
        step2IdempotencyKey: step2Key,
        probeKind: "indeterminate_custom",
      },
      "READY_FOR_SIGKILL:INDETERMINATE",
    );
    expect(howItEnded(crash)).toBe("killed");

    const waiting = await spawnResumeWorker({
      mode: "resume",
      statePath,
      ledgerPath,
      executionLogPath,
      workspaceDir: dir,
      runId,
      workflowId: "wf-sigkill-case-c2",
      missionId: "mission-case-c2",
      step2IdempotencyKey: step2Key,
      probeKind: "indeterminate_custom",
    });
    expect(waiting.executionResult.ok).toBe(false);
    expect(waiting.executionResult.waitingApproval).toBe(true);
    expect(waiting.executionResult.crashRecoveryWarning).toMatch(/receipt query API/i);

    // User manually checked upstream and chooses `mark_verified`: Step 2 is NOT re-run; Step 3 runs!
    const finished = await spawnResumeWorker({
      mode: "resume",
      statePath,
      ledgerPath,
      executionLogPath,
      workspaceDir: dir,
      runId,
      workflowId: "wf-sigkill-case-c2",
      missionId: "mission-case-c2",
      step2IdempotencyKey: step2Key,
      probeKind: "indeterminate_custom",
      crashRecoveryDecision: {
        stepIndex: 1,
        action: "mark_verified",
        receipt: { confirmedByUser: true, externalRef: "ext-999" },
        note: "User verified receipt ext-999 manually.",
      },
    });

    expect(finished.executionResult.ok).toBe(true);
    expect(finished.durableRun?.status).toBe("verified_done");
    const finalExecs = await readJsonLines(executionLogPath);
    expect(finalExecs.map((e) => e["stepId"])).toEqual(["step-prepare", "step-finalize"]);
    expect(finished.durableRun?.stepStates[1]?.receipt).toEqual({
      confirmedByUser: true,
      externalRef: "ext-999",
    });
  }, testLimit(30_000));
});

describe("Durable AgentQueueManager persistence & crash-safe recovery", () => {
  it("persists queue state across restarts, resumes pure running jobs, and probes in_flight_external jobs without duplicate side effects", async () => {
    const dir = await makeTempDir("astra-durable-queue-");
    const statePath = join(dir, "queue-state.json");
    const ledgerPath = join(dir, "sent-receipts.jsonl");

    // Process 1: seed a pure running job, an already-applied in_flight_external job,
    // a not-applied in_flight_external job, and an indeterminate in_flight_external job.
    const store1 = new DurableExecutionStore({ statePath });
    const nowIso = "2026-12-07T10:00:00.000Z";
    await store1.upsertJob({
      jobId: "job-pure",
      missionId: "mission-q",
      kind: "analysis",
      payload: { task: "Pure idempotent work" },
      status: "running",
      attempt: 1,
      idempotencyKey: "idem-job-pure",
      createdAt: nowIso,
      updatedAt: nowIso,
      verifiedOutcomes: [],
      title: "Pure Running Job",
      idempotent: true,
    });
    await store1.upsertJob({
      jobId: "job-ext-applied",
      missionId: "mission-q",
      kind: "dispatch",
      payload: { task: "Send message" },
      status: "in_flight_external",
      attempt: 1,
      idempotencyKey: "idem-ext-applied",
      createdAt: nowIso,
      updatedAt: nowIso,
      verifiedOutcomes: [],
      title: "Already Applied External Job",
      externalEffectKind: "send_webhook",
      externalEffectTarget: ledgerPath,
      probeSpec: { kind: "receipt_store", target: ledgerPath },
    });
    await store1.upsertJob({
      jobId: "job-ext-missing",
      missionId: "mission-q",
      kind: "dispatch",
      payload: { task: "Send webhook 2" },
      status: "in_flight_external",
      attempt: 1,
      idempotencyKey: "idem-ext-missing",
      createdAt: nowIso,
      updatedAt: nowIso,
      verifiedOutcomes: [],
      title: "Not Applied External Job",
      externalEffectKind: "send_webhook",
      externalEffectTarget: ledgerPath,
      probeSpec: { kind: "receipt_store", target: ledgerPath },
    });
    await store1.upsertJob({
      jobId: "job-ext-indet",
      missionId: "mission-q",
      kind: "dispatch",
      payload: { task: "Opaque API call" },
      status: "in_flight_external",
      attempt: 1,
      idempotencyKey: "idem-ext-indet",
      createdAt: nowIso,
      updatedAt: nowIso,
      verifiedOutcomes: [],
      title: "Indeterminate External Job",
      externalEffectKind: "opaque_api",
    });

    // External ledger proves ONLY `idem-ext-applied` actually committed before crash.
    await writeFile(
      ledgerPath,
      `${JSON.stringify({ idempotencyKey: "idem-ext-applied", delivered: true })}\n`,
      "utf8",
    );

    // Process 2: fresh AgentQueueManager recovers against the same `statePath`.
    const executedIds: string[] = [];
    const queue2 = new AgentQueueManager({
      statePath,
      recoverRunner: (record) => async () => {
        executedIds.push(record.jobId);
        return `ran:${record.jobId}`;
      },
    });
    cleanups.push(() => queue2.dispose());

    const report = await queue2.recover();
    expect(report.recoveredVerifiedIds).toContain("job-ext-applied");
    expect(report.resumableJobIds).toEqual(expect.arrayContaining(["job-pure", "job-ext-missing"]));
    expect(report.waitingApprovalIds).toContain("job-ext-indet");

    // Each resumed job is done only after the queue has written its whole state to disk, flushed,
    // a few times over, one write after another. On a busy Windows runner those writes took more
    // than vitest's default 1 s wait (job 151961319017); slowed to 250 ms each here, they do too.
    await vi.waitFor(
      async () => {
        expect((await queue2.get("job-pure"))?.state).toBe("done");
        expect((await queue2.get("job-ext-missing"))?.state).toBe("done");
      },
      { timeout: 20_000 },
    );

    // `job-ext-applied` must NEVER have been re-executed!
    expect(executedIds.sort()).toEqual(["job-ext-missing", "job-pure"]);
    expect((await queue2.get("job-ext-applied"))?.state).toBe("done");
    expect((await queue2.get("job-ext-applied"))?.verifiedOutcomes?.[0]).toMatchObject({
      status: "recovered_verified",
      recoveredByProbe: true,
      idempotencyKey: "idem-ext-applied",
    });

    // `job-ext-indet` must wait for explicit approval with an explicit crash warning.
    const indetJob = await queue2.get("job-ext-indet");
    expect(indetJob?.state).toBe("waiting_approval");
    expect(indetJob?.crashRecoveryWarning).toMatch(/NOT automatically retried/i);

    // Explicitly resolve `job-ext-indet` with `mark_verified` -> completes without re-execution!
    const resolved = await queue2.resolveCrashApproval("job-ext-indet", {
      action: "mark_verified",
      receipt: { manualCheck: "confirmed" },
    });
    expect(resolved.state).toBe("done");
    expect(executedIds).not.toContain("job-ext-indet");

    // Verify mission summary helpers filter cleanly by missionId.
    const missionOutcomes = queue2.listVerifiedOutcomes("mission-q");
    expect(missionOutcomes.length).toBeGreaterThanOrEqual(4);
    expect(queue2.listVerifiedOutcomes("other-mission")).toEqual([]);
  }, testLimit(30_000));

  it("preserves paused jobs and unfinished queued jobs across graceful dispose + restart", async () => {
    const dir = await makeTempDir("astra-durable-pause-");
    const statePath = join(dir, "queue-state.json");

    const q1 = new AgentQueueManager({ statePath, maxConcurrency: 1 });
    await q1.enqueue({ id: "j-paused", title: "Paused Job" });
    await q1.pause("j-paused");
    await q1.enqueue({ id: "j-approval", title: "Approval Job", requiresApproval: true });
    await q1.dispose();

    const q2 = new AgentQueueManager({ statePath, maxConcurrency: 1 });
    cleanups.push(() => q2.dispose());
    await q2.recover();

    expect((await q2.get("j-paused"))?.state).toBe("paused");
    expect((await q2.get("j-approval"))?.state).toBe("waiting_approval");
    expect(q2.getResumableCheckpoints().map((c) => c.id).sort()).toEqual(["j-approval", "j-paused"]);
  });
});

describe("Built-in ExternalStateProbes, taint preservation, SealedDocument & summary helpers", () => {
  it("verifies file_sha256, receipt_store, build_artifact, git_status probes and fail-closed throwing probes", async () => {
    const dir = await makeTempDir("astra-probes-");
    const samplePath = join(dir, "output.txt");
    const content = "verified-payload-123\n";
    const expectedHash = createHash("sha256").update(content, "utf8").digest("hex");

    // fileStateProbe: missing -> not_applied
    expect(
      (
        await fileStateProbe({
          entityType: "workflow_step",
          idempotencyKey: "k1",
          effectKind: "file_write",
          target: samplePath,
          probeSpec: { kind: "file_sha256", target: samplePath, params: { expectedSha256: expectedHash } },
        })
      ).verdict,
    ).toBe("not_applied");

    // fileStateProbe: matching sha256 -> already_applied
    await writeFile(samplePath, content, "utf8");
    const matchRes = await fileStateProbe({
      entityType: "workflow_step",
      idempotencyKey: "k1",
      effectKind: "file_write",
      target: samplePath,
      probeSpec: { kind: "file_sha256", target: samplePath, params: { expectedSha256: expectedHash } },
    });
    expect(matchRes.verdict).toBe("already_applied");
    expect(matchRes.receipt).toMatchObject({ sha256: expectedHash });

    // fileStateProbe: wrong sha256 -> indeterminate
    expect(
      (
        await fileStateProbe({
          entityType: "workflow_step",
          idempotencyKey: "k1",
          effectKind: "file_write",
          target: samplePath,
          probeSpec: {
            kind: "file_sha256",
            target: samplePath,
            params: { expectedSha256: "0".repeat(64) },
          },
        })
      ).verdict,
    ).toBe("indeterminate");

    // receiptStoreProbe: JSON array support
    const jsonReceiptPath = join(dir, "receipts.json");
    await writeFile(jsonReceiptPath, JSON.stringify([{ idempotencyKey: "rk-99", ok: true }]), "utf8");
    expect(
      (
        await receiptStoreProbe({
          entityType: "job",
          idempotencyKey: "rk-99",
          effectKind: "send",
          probeSpec: { kind: "receipt_store", target: jsonReceiptPath },
        })
      ).verdict,
    ).toBe("already_applied");

    // buildArtifactProbe: fresh artifact -> already_applied
    const artifactRes = await buildArtifactProbe({
      entityType: "workflow_step",
      idempotencyKey: "bk-1",
      effectKind: "build",
      probeSpec: { kind: "build_artifact", target: samplePath, params: { minBytes: 5 } },
      startedAt: new Date(Date.now() - 5000).toISOString(),
    });
    expect(artifactRes.verdict).toBe("already_applied");

    // gitStatusProbe: real temporary git repo
    const repoDir = join(dir, "repo");
    await execFileAsync("git", ["init", repoDir]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@astranavi.local"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Astra Test"]);
    await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
    await execFileAsync("git", ["-C", repoDir, "add", "README.md"]);
    await execFileAsync("git", ["-C", repoDir, "commit", "-m", "feat: commit-idem-777"]);

    expect(
      (
        await gitStatusProbe({
          entityType: "workflow_step",
          idempotencyKey: "gk-1",
          effectKind: "git_commit",
          probeSpec: { kind: "git_status", target: repoDir, params: { expectedMessage: "commit-idem-777" } },
        })
      ).verdict,
    ).toBe("already_applied");
    expect(
      (
        await gitStatusProbe({
          entityType: "workflow_step",
          idempotencyKey: "gk-2",
          effectKind: "git_commit",
          probeSpec: { kind: "git_status", target: repoDir, params: { expectedMessage: "nonexistent-999" } },
        })
      ).verdict,
    ).toBe("not_applied");

    // Throwing custom probe fails closed to `indeterminate` -> `waiting_approval`
    const statePath = join(dir, "fail-closed.json");
    const store = new DurableExecutionStore({ statePath });
    await store.initWorkflowRun({ runId: "r-throw", workflowId: "wf-throw", totalSteps: 1 });
    await store.markExternalInFlight("r-throw", 0, {
      idempotencyKey: "k-throw",
      effectKind: "flaky_api",
      probeSpec: { kind: "flaky_probe" },
    });
    const report = await store.reconcileAfterRestart({
      probes: {
        flaky_probe: () => {
          throw new Error("ECONNREFUSED");
        },
      },
    });
    expect(report.items[0]).toMatchObject({
      finalStatus: "waiting_approval",
      probeVerdict: "indeterminate",
      action: "escalated_waiting_approval",
    });
  });

  it("preserves outsideText taint across durable crash-restart and seals cleanly with EncryptedStore (zero plaintext)", async () => {
    const dir = await makeTempDir("astra-sealed-taint-");
    const dataDir = join(dir, "data");
    const workspaceDir = join(dir, "workspace");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });

    // Record a 2-step workflow: Step 1 reads outside text, Step 2 calls `remember` (which asks ONLY after outsideText!).
    const recorder = new WorkflowRecorder({ dataDir, encryptedStore: enc });
    await recorder.startRecording({ id: "wf-taint-crash", name: "Taint Crash Flow" });
    await recorder.recordStep({
      id: "read-ext",
      tool: "calculate",
      args: { expression: "1 + 1" },
      capability: "workflow.step",
    });
    await recorder.recordStep({
      id: "keep-note",
      tool: "remember",
      args: { kind: "fact", text: "Durable note" },
      capability: "workflow.step",
    });
    const spec = await recorder.stopRecording();
    await recorder.save(spec);

    const store1 = new DurableExecutionStore({
      statePath: join(dataDir, "durable-execution.json"),
      encryptedStore: enc,
    });
    // Simulate Step 0 having completed & tainted the turn, then crashing before Step 1 ran.
    await store1.initWorkflowRun({
      runId: "wfrun-taint-1",
      workflowId: spec.id,
      totalSteps: 2,
      missionId: "mission-taint",
    });
    await store1.markStepRunning("wfrun-taint-1", 0, {
      stepId: "read-ext",
      idempotencyKey: "idem-taint-0",
    });
    await store1.markStepVerified("wfrun-taint-1", 0, {
      output: "read outside file",
      outsideText: true,
    });

    // Zero plaintext check: `durable-execution.json` must NOT exist; only sealed `durable-execution.enc` exists!
    expect(existsSync(join(dataDir, "durable-execution.json"))).toBe(false);
    expect(existsSync(join(dataDir, SEALED_DURABLE_EXECUTION_FILE))).toBe(true);

    // Fresh store + runner on restart:
    const store2 = new DurableExecutionStore({
      statePath: join(dataDir, "durable-execution.json"),
      encryptedStore: enc,
    });
    setDefaultDurableExecutionStore(store2);

    const askedSteps: string[] = [];
    const executedSteps: string[] = [];
    const runner2 = new WorkflowRunner({
      dataDir,
      encryptedStore: enc,
      workspaceDir,
      recorder,
      durableStore: store2,
      approveStep: async (ctx) => {
        askedSteps.push(ctx.step.id);
        return true;
      },
      stepExecutor: async ({ step }) => {
        executedSteps.push(step.id);
        return { ok: true, output: `ok:${step.id}` };
      },
    });

    const res = await runner2.execute(spec.id, {}, { runId: "wfrun-taint-1" });
    expect(res.ok).toBe(true);
    // Step 0 was NOT re-executed; Step 1 ran AND triggered the approval gate because `outsideText` survived restart!
    expect(executedSteps).toEqual(["keep-note"]);
    expect(askedSteps).toEqual(["keep-note"]);

    // Default top-level summary helpers return verified outcomes cleanly!
    expect(listVerifiedOutcomes("mission-taint")).toHaveLength(2);
    expect(getResumableCheckpoints()).toEqual([]);
  });

  it("distinguishes orderly pause/takeover mid-in_flight_external step from a crash and resumes cleanly without false waiting_approval", async () => {
    const dir = await makeTempDir("astra-orderly-pause-");
    const statePath = join(dir, "durable-execution.json");
    const store = new DurableExecutionStore({ statePath });

    const recorder = new WorkflowRecorder();
    await recorder.startRecording({
      id: "wf-pause-mid-external",
      name: "Pause Mid External Step",
    });
    await recorder.recordStep({
      id: "step-a",
      tier: "os_api",
      tool: "run_command",
      args: { command: "echo a" },
      capability: "run_commands",
    });
    await recorder.recordStep({
      id: "step-wait",
      tier: "os_api",
      tool: "run_command",
      args: { command: "echo b" },
      capability: "run_commands",
    });
    await recorder.recordStep({
      id: "step-c",
      tier: "os_api",
      tool: "run_command",
      args: { command: "echo c" },
      capability: "run_commands",
    });
    const spec = await recorder.stopRecording();

    for (const [label, abortReason] of [
      ["pause", "The job was paused."],
      ["takeover", "The user took over this workspace."],
    ] as const) {
      const runId = `wfrun-orderly-${label}`;
      const executed: string[] = [];
      let sawInFlightOnDisk = false;
      const ac = new AbortController();

      const runner = new WorkflowRunner({
        workspaceDir: dir,
        durableStore: store,
        approveStep: () => true,
        stepExecutor: async ({ step, signal }) => {
          executed.push(step.id);
          if (step.id === "step-wait" && executed.filter((id) => id === "step-wait").length === 1) {
            // Confirm Phase-1 durable fence wrote `in_flight_external` BEFORE stepExecutor ran!
            const diskCheck = new DurableExecutionStore({ statePath });
            await diskCheck.load();
            sawInFlightOnDisk =
              diskCheck.getWorkflowRun(runId)?.stepStates[1]?.status === "in_flight_external";
            // Simulate orderly user pause or workspace takeover cleanly aborting the step.
            ac.abort(new Error(abortReason));
            if (signal?.aborted) {
              return { ok: false, error: `Stopped: ${abortReason}` };
            }
          }
          return { ok: true, output: `done:${step.id}` };
        },
      });

      let lastCheckpoint: WorkflowRunCheckpoint | undefined;
      const pausedRes = await runner.execute(spec, {}, {
        runId,
        signal: ac.signal,
        onCheckpoint: (cp) => {
          lastCheckpoint = cp;
        },
      });

      expect(sawInFlightOnDisk).toBe(true);
      expect(pausedRes.ok).toBe(false);
      expect(pausedRes.cancelled).toBe(true);
      expect(pausedRes.waitingApproval).toBeUndefined();

      // Orderly pause/takeover must clear `in_flight_external` -> `pending` and `run.status` -> `queued`
      // while preserving Step 0 as `verified_done`.
      const pausedRun = store.getWorkflowRun(runId);
      expect(pausedRun?.status).toBe("queued");
      expect(pausedRun?.currentStepIndex).toBe(1);
      expect(pausedRun?.stepStates[0]?.status).toBe("verified_done");
      expect(pausedRun?.stepStates[1]?.status).toBe("pending");

      // Resume: MUST NOT misclassify as crash / waiting_approval; must skip step-a and finish step-wait & step-c!
      const resumedRes = await runner.execute(spec, {}, {
        runId,
        ...(lastCheckpoint ? { resumeFrom: lastCheckpoint } : {}),
      });
      expect(resumedRes.ok).toBe(true);
      expect(resumedRes.waitingApproval).toBeUndefined();
      expect(store.getWorkflowRun(runId)?.status).toBe("verified_done");
      expect(executed).toEqual(["step-a", "step-wait", "step-wait", "step-c"]);
    }
  });

  it("receiptStoreProbe avoids JSON substring false-positives, rejects failed JSON receipts, and keeps plain-text fallback", async () => {
    const dir = await makeTempDir("astra-receipt-probe-");
    const key = "idem_receipt_key_42";

    // 1. Valid NDJSON where key only appears inside an unrelated field or failed receipt -> NOT applied!
    const ndjsonLedger = join(dir, "ndjson.jsonl");
    await writeFile(
      ndjsonLedger,
      [
        JSON.stringify({ idempotencyKey: "other_key", note: `retried after ${key}` }),
        JSON.stringify({ idempotencyKey: key, ok: false, error: "500 upstream error" }),
        JSON.stringify({ receiptId: key, status: "failed", message: "aborted" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const badNdjson = await receiptStoreProbe({
      entityType: "workflow_step",
      idempotencyKey: key,
      effectKind: "send_email",
      probeSpec: { kind: "receipt_store", target: ndjsonLedger },
    });
    expect(badNdjson.verdict).toBe("not_applied");

    // 2. Whole-file JSON array with a failed match -> NOT applied; with succeeded match -> already_applied
    const jsonArrLedger = join(dir, "array.json");
    await writeFile(
      jsonArrLedger,
      JSON.stringify(
        [
          { idempotencyKey: "other", note: `mentions ${key}` },
          { idempotencyKey: key, status: "failed" },
        ],
        null,
        2,
      ),
      "utf8",
    );
    const badArr = await receiptStoreProbe({
      entityType: "workflow_step",
      idempotencyKey: key,
      effectKind: "send_email",
      probeSpec: { kind: "receipt_store", target: jsonArrLedger },
    });
    expect(badArr.verdict).toBe("not_applied");

    // 3. Plain-text non-JSON ledger line STILL matches cleanly inside catch branch
    const plainLedger = join(dir, "plain.log");
    await writeFile(plainLedger, `2026-12-07 SENT ${key} msg_ok_1\n`, "utf8");
    const okPlain = await receiptStoreProbe({
      entityType: "workflow_step",
      idempotencyKey: key,
      effectKind: "send_email",
      probeSpec: { kind: "receipt_store", target: plainLedger },
    });
    expect(okPlain.verdict).toBe("already_applied");
  });

  it("scrubs secrets from DurableExecutionStore persisted fields and WorkflowRunner results while preserving hashes", async () => {
    const dir = await makeTempDir("astra-durable-scrub-");
    const statePath = join(dir, "durable-execution.json");
    const store = new DurableExecutionStore({ statePath });

    const bearerSecret = "sk-proj-VerySecretToken1234567890abcdef";
    const googleApiKey = "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234567";
    const urlPassword = "hunter2SuperSecret";
    const integritySha = createHash("sha256").update("clean-payload").digest("hex");

    await store.upsertJob({
      jobId: "job-scrub-1",
      title: "Webhook dispatch",
      kind: "webhook",
      payload: {
        endpoint: `https://admin:${urlPassword}@hooks.example.com/run?token=${bearerSecret}`,
        apiKey: googleApiKey,
      },
      status: "queued",
      attempt: 0,
      idempotencyKey: "idem_scrub_1",
      createdAt: "2026-12-07T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
      verifiedOutcomes: [],
    });
    await store.markJobExternalInFlight("job-scrub-1", {
      idempotencyKey: "idem_scrub_1",
      effectKind: "http_post",
      target: `https://user:${urlPassword}@api.example.com/v1?api_key=${googleApiKey}`,
    });

    // Reconcile with an indeterminate probe whose error leaks a token -> crashRecoveryWarning must be scrubbed!
    const report = await store.reconcileAfterRestart({
      jobIds: ["job-scrub-1"],
      fallbackProbe: async () => ({
        verdict: "indeterminate",
        reason: `Upstream rejected Authorization: Bearer ${bearerSecret}`,
      }),
    });
    expect(report.items[0]?.warning).toBeDefined();
    expect(report.items[0]?.warning).not.toContain(urlPassword);
    expect(report.items[0]?.warning).not.toContain(googleApiKey);
    expect(report.items[0]?.warning).not.toContain(bearerSecret);

    // Verify receipt + output scrubbing while preserving integrity sha256!
    await store.markJobExternalVerified("job-scrub-1", {
      output: `Sent with Authorization: Bearer ${bearerSecret} and ${googleApiKey}`,
      receipt: {
        sha256: integritySha,
        token: "raw-inline-secret-token",
        url: `https://u:${urlPassword}@example.com/ok`,
      },
    });

    const rawOnDisk = await readFile(statePath, "utf8");
    expect(rawOnDisk).not.toContain(bearerSecret);
    expect(rawOnDisk).not.toContain(googleApiKey);
    expect(rawOnDisk).not.toContain(urlPassword);
    expect(rawOnDisk).not.toContain("raw-inline-secret-token");
    expect(rawOnDisk).toContain(integritySha);

    const jobAfter = store.getJob("job-scrub-1");
    expect(jobAfter?.verifiedOutcomes[0]?.receipt).toMatchObject({
      sha256: integritySha,
      token: "[hidden]",
    });
  });

  it("gitStatusProbe rejects leading '-' flag injection on expectedRef and verifies valid refs with --end-of-options", async () => {
    const repoDir = await makeTempDir("astra-git-probe-");
    await execFileAsync("git", ["init", "-q"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await writeFile(join(repoDir, "hello.txt"), "hi\n", "utf8");
    await execFileAsync("git", ["add", "hello.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });

    // Flag injection attempt MUST be rejected as indeterminate (never treated as applied)
    const injected = await gitStatusProbe({
      entityType: "workflow_step",
      idempotencyKey: "idem_git_flag_inj",
      effectKind: "git_commit",
      probeSpec: {
        kind: "git_status",
        target: repoDir,
        params: { expectedRef: "--git-dir" },
      },
    });
    expect(injected.verdict).toBe("indeterminate");
    expect(injected.reason).toMatch(/leading "-"/i);

    // Legitimate ref verifies cleanly with --end-of-options
    const valid = await gitStatusProbe({
      entityType: "workflow_step",
      idempotencyKey: "idem_git_valid",
      effectKind: "git_commit",
      probeSpec: {
        kind: "git_status",
        target: repoDir,
        params: { expectedRef: "HEAD" },
      },
    });
    expect(valid.verdict).toBe("already_applied");
  });

  it("pausing mid-in_flight_external on a probed step runs ExternalStateProbe on resume (skips when already_applied, retries when not_applied)", async () => {
    const dir = await makeTempDir("astra-pause-probed-");
    const statePath = join(dir, "durable-execution.json");
    const store = new DurableExecutionStore({ statePath });

    const recorder = new WorkflowRecorder();
    await recorder.startRecording({ id: "wf-pause-probed", name: "Pause Probed External" });
    await recorder.recordStep({
      id: "step-ext",
      tier: "os_api",
      tool: "run_command",
      args: { command: "echo deploy" },
      capability: "run_commands",
    });
    await recorder.recordStep({
      id: "step-after",
      tier: "os_api",
      tool: "run_command",
      args: { command: "echo after" },
      capability: "run_commands",
    });
    const spec = await recorder.stopRecording();

    // Case A: External action WAS already applied before pause took effect -> probe confirms
    //         already_applied on resume and NEVER re-executes step-ext!
    const executedA: string[] = [];
    const acA = new AbortController();
    let probeCallsA = 0;
    const runnerA = new WorkflowRunner({
      workspaceDir: dir,
      durableStore: store,
      approveStep: () => true,
      stepExecutor: async ({ step }) => {
        executedA.push(step.id);
        if (step.id === "step-ext") {
          acA.abort(new Error("The job was paused."));
          return { ok: false, error: "Stopped: The job was paused." };
        }
        return { ok: true, output: `done:${step.id}` };
      },
    });

    const describeProbedDeploy = (target: string) => ({
      describeExternalEffect: ({ step }: { step: { id: string } }) =>
        step.id === "step-ext"
          ? {
              effectKind: "deploy_release",
              target,
              probeSpec: { kind: "custom_deploy_probe", target },
            }
          : null,
    });

    const pausedA = await runnerA.execute(spec, {}, {
      runId: "wfrun-probed-applied",
      signal: acA.signal,
      ...describeProbedDeploy("prod"),
    });
    expect(pausedA.ok).toBe(false);
    expect(pausedA.cancelled).toBe(true);
    // Step retains in_flight_external because it has a probeSpec
    expect(store.getWorkflowRun("wfrun-probed-applied")?.stepStates[0]?.status).toBe("in_flight_external");

    const resumedA = await runnerA.execute(spec, {}, {
      runId: "wfrun-probed-applied",
      ...describeProbedDeploy("prod"),
      externalProbes: {
        custom_deploy_probe: async () => {
          probeCallsA += 1;
          return {
            verdict: "already_applied",
            reason: "Deployment already live on prod.",
            receipt: { deployId: "dep-99" },
          };
        },
      },
    });
    expect(probeCallsA).toBe(1);
    expect(resumedA.ok).toBe(true);
    expect(executedA).toEqual(["step-ext", "step-after"]);
    expect(resumedA.stepResults.find((r) => r.stepId === "step-ext")?.recoveredByProbe).toBe(true);

    // Case B: External action was NOT applied -> probe returns not_applied -> safely retries step-ext!
    const executedB: string[] = [];
    const acB = new AbortController();
    let probeCallsB = 0;
    const runnerB = new WorkflowRunner({
      workspaceDir: dir,
      durableStore: store,
      approveStep: () => true,
      stepExecutor: async ({ step }) => {
        executedB.push(step.id);
        if (step.id === "step-ext" && executedB.length === 1) {
          acB.abort(new Error("The user took over this workspace."));
          return { ok: false, error: "Stopped: The user took over this workspace." };
        }
        return { ok: true, output: `done:${step.id}` };
      },
    });

    const pausedB = await runnerB.execute(spec, {}, {
      runId: "wfrun-probed-retry",
      signal: acB.signal,
      ...describeProbedDeploy("staging"),
    });
    expect(pausedB.ok).toBe(false);

    const resumedB = await runnerB.execute(spec, {}, {
      runId: "wfrun-probed-retry",
      ...describeProbedDeploy("staging"),
      externalProbes: {
        custom_deploy_probe: async () => {
          probeCallsB += 1;
          return { verdict: "not_applied", reason: "No deployment recorded on staging." };
        },
      },
    });
    expect(probeCallsB).toBe(1);
    expect(resumedB.ok).toBe(true);
    expect(executedB).toEqual(["step-ext", "step-ext", "step-after"]);
  });

  it("AgentQueueManager.settle awaits durable verification and persist before emitting done", async () => {
    const dir = await makeTempDir("astra-queue-settle-order-");
    const statePath = join(dir, "durable-execution.json");
    const store = new DurableExecutionStore({ statePath });
    const queue = new AgentQueueManager({ durableStore: store });
    cleanups.push(() => queue.dispose());

    let diskStatusWhenDoneEmitted: string | undefined;
    let verifiedCountWhenDoneEmitted = 0;
    const donePromise = new Promise<void>((resolve) => {
      queue.onEvent((ev) => {
        if (ev.type !== "done") return;
        verifiedCountWhenDoneEmitted = ev.job.verifiedOutcomes?.length ?? 0;
        const fresh = new DurableExecutionStore({ statePath });
        void fresh.load().then(() => {
          diskStatusWhenDoneEmitted = fresh.getJob(ev.job.id)?.status;
          resolve();
        });
      });
    });

    await queue.enqueue({
      id: "job-settle-order",
      title: "External settle order",
      externalEffect: { effectKind: "send_notice", target: "channel-1" },
      run: async () => "dispatched",
    });

    await donePromise;
    expect(verifiedCountWhenDoneEmitted).toBeGreaterThanOrEqual(1);
    expect(diskStatusWhenDoneEmitted).toBe("verified_done");
  });
});
