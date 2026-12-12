/**
 * Live child-process worker for `tests/durableCheckpoints.test.ts`.
 *
 * Runs a real 3-step `WorkflowRunner` backed by `DurableExecutionStore` (`writeFileDurably`)
 * against a temporary state file and external receipt ledger so the parent test can issue a real
 * OS `process.kill(child.pid, "SIGKILL")` at exact pre-side-effect and post-side-effect fence
 * points, then launch a completely fresh child Node process to prove crash recovery.
 *
 * Whenever it ends by itself it writes one more line (`markOwnExit`), so the parent can tell its
 * kill from an own exit on Windows too, where a killed child shows exit code 1 and no signal.
 */
import { appendFileSync, closeSync, fsyncSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DurableExecutionStore,
  type ExternalProbeResult,
  type ExternalStateProbe,
} from "../../src/core/durableCheckpoints.ts";
import { WorkflowRecorder } from "../../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../../src/core/workflowRunner.ts";
import { markOwnExit } from "./killedChild.ts";

markOwnExit();

export interface CrashWorkerConfig {
  mode:
    | "crash_before_external_effect"
    | "crash_after_external_effect_before_verify"
    | "crash_indeterminate_before_verify"
    | "resume";
  statePath: string;
  ledgerPath: string;
  executionLogPath: string;
  workspaceDir: string;
  runId: string;
  workflowId: string;
  missionId: string;
  step2IdempotencyKey: string;
  /** Probe kind registered on Step 2 ("receipt_store" | "unregistered_opaque" | "indeterminate_custom"). */
  probeKind: string;
  /** Optional explicit user decision when resuming a `waiting_approval` run. */
  crashRecoveryDecision?: {
    stepIndex: number;
    action: "retry" | "mark_verified" | "cancel";
    receipt?: unknown;
    output?: string;
    note?: string;
  };
}

/**
 * Waits at a crash point for the parent's kill. A promise that never settles does not keep Node
 * running: with nothing else pending the worker would end by itself the moment it reported the
 * point, racing the kill, and an end of its own is not the crash these tests mean. The timer
 * keeps it alive for the kill; it is bounded so that a worker whose parent has gone still ends
 * (as an own exit, which the parent would report as not killed).
 */
function waitToBeKilled(): Promise<never> {
  setTimeout(() => undefined, 60_000);
  return new Promise<never>(() => undefined);
}

function appendFlushedLine(filePath: string, payload: Record<string, unknown>): void {
  const fd = openSync(filePath, "a", 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function main(): Promise<void> {
  const raw = process.env["DURABLE_CRASH_WORKER_CONFIG"];
  if (!raw) {
    throw new Error("Missing DURABLE_CRASH_WORKER_CONFIG environment variable.");
  }
  const config = JSON.parse(raw) as CrashWorkerConfig;
  await mkdir(dirname(config.statePath), { recursive: true });
  await mkdir(dirname(config.ledgerPath), { recursive: true });
  await mkdir(dirname(config.executionLogPath), { recursive: true });

  const customProbes: Record<string, ExternalStateProbe> = {};
  if (config.probeKind === "indeterminate_custom") {
    customProbes["indeterminate_custom"] = async (): Promise<ExternalProbeResult> => ({
      verdict: "indeterminate",
      reason: "Upstream external gateway does not expose a receipt query API.",
    });
  }

  const store = new DurableExecutionStore({
    statePath: config.statePath,
    probes: customProbes,
  });

  const recorder = new WorkflowRecorder();
  await recorder.startRecording({
    id: config.workflowId,
    name: "Live SIGKILL Crash-Recovery Workflow",
  });
  await recorder.recordStep({
    id: "step-prepare",
    tier: "os_api",
    tool: "calculate",
    args: { expression: "10 + 5" },
    capability: "workflow.step",
  });
  await recorder.recordStep({
    id: "step-dispatch-external",
    tier: "os_api",
    tool: "calculate",
    args: { expression: "20 + 22" },
    capability: "workflow.step",
  });
  await recorder.recordStep({
    id: "step-finalize",
    tier: "os_api",
    tool: "calculate",
    args: { expression: "40 + 2" },
    capability: "workflow.step",
  });
  const spec = await recorder.stopRecording();

  const runner = new WorkflowRunner({
    workspaceDir: config.workspaceDir,
    durableStore: store,
    stepExecutor: async ({ step, stepIndex }) => {
      if (step.id === "step-prepare") {
        appendFlushedLine(config.executionLogPath, {
          stepId: step.id,
          stepIndex,
          mode: config.mode,
          pid: process.pid,
          at: new Date().toISOString(),
        });
        return { ok: true, output: "step-prepare:ok" };
      }

      if (step.id === "step-dispatch-external") {
        if (config.mode === "crash_before_external_effect") {
          // Durable `in_flight_external` fence is already flushed on disk before stepExecutor runs.
          // Signal the parent test to SIGKILL us BEFORE any external side effect happens.
          process.stdout.write("READY_FOR_SIGKILL:BEFORE_EXTERNAL_EFFECT\n");
          await waitToBeKilled();
        }

        if (config.mode === "crash_indeterminate_before_verify") {
          process.stdout.write("READY_FOR_SIGKILL:INDETERMINATE\n");
          await waitToBeKilled();
        }

        // Execute the REAL external side effect: append 1 unique receipt line to the external ledger.
        appendFlushedLine(config.executionLogPath, {
          stepId: step.id,
          stepIndex,
          mode: config.mode,
          pid: process.pid,
          at: new Date().toISOString(),
        });
        const receipt = {
          idempotencyKey: config.step2IdempotencyKey,
          stepId: step.id,
          runId: config.runId,
          pid: process.pid,
          committedAt: new Date().toISOString(),
        };
        appendFlushedLine(config.ledgerPath, receipt);

        if (config.mode === "crash_after_external_effect_before_verify") {
          // External side effect is now permanently committed in `ledgerPath`, BEFORE
          // `markExternalVerified` writes the durable completion checkpoint!
          process.stdout.write("READY_FOR_SIGKILL:AFTER_EXTERNAL_EFFECT\n");
          await waitToBeKilled();
        }

        return {
          ok: true,
          output: `dispatched:${config.step2IdempotencyKey}`,
          receipt,
        };
      }

      if (step.id === "step-finalize") {
        appendFlushedLine(config.executionLogPath, {
          stepId: step.id,
          stepIndex,
          mode: config.mode,
          pid: process.pid,
          at: new Date().toISOString(),
        });
        return { ok: true, output: "step-finalize:ok" };
      }

      return { ok: false, error: `Unexpected step "${step.id}".` };
    },
  });

  let reconciliationReport = null;
  if (config.mode === "resume") {
    reconciliationReport = await runner.reconcileAfterRestart({
      runIds: [config.runId],
      probes: customProbes,
    });
  }

  const executionResult = await runner.execute(spec, {}, {
    runId: config.runId,
    missionId: config.missionId,
    externalProbes: customProbes,
    ...(config.crashRecoveryDecision ? { crashRecoveryDecision: config.crashRecoveryDecision } : {}),
    describeExternalEffect: ({ step }) => {
      if (step.id !== "step-dispatch-external") return null;
      return {
        effectKind: "external_ledger_dispatch",
        target: config.ledgerPath,
        idempotencyKey: config.step2IdempotencyKey,
        probeSpec: {
          kind: config.probeKind,
          target: config.ledgerPath,
        },
      };
    },
  });

  await store.flush();

  const summary = {
    pid: process.pid,
    mode: config.mode,
    reconciliationReport,
    executionResult,
    durableRun: store.getWorkflowRun(config.runId),
    verifiedOutcomes: runner.listVerifiedOutcomes(config.missionId),
    resumableCheckpoints: runner.getResumableCheckpoints(),
  };
  process.stdout.write(`WORKER_RESULT:${JSON.stringify(summary)}\n`);
}

main().catch((err) => {
  process.stderr.write(`WORKER_ERROR:${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
