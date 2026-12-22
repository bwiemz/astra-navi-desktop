import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { LocalDecodeSemaphore } from "./decodeSemaphore.ts";
import {
  clampToolBudget,
  createCleanSubWorkerTaint,
  extractTaintFromToolOutput,
  filterSubWorkerReadOnlyTools,
  MAX_SUBWORKER_TOOL_CALLS_VAL,
  mergeSubWorkerTaint,
  raceWithAbort,
  SubWorkerAbortedError,
  SubWorkerBudgetExhaustedError,
  SubWorkerToolRefusedError,
  toDreamingEligibilityRecord,
  TOOL_AUTO_TAINT,
  validateSubWorkerToolName,
} from "./taintAndTools.ts";
import type {
  SubWorkerContext,
  SubWorkerDecodeAcquireLike,
  SubWorkerRefusalCode,
  SubWorkerRefusedToolRecord,
  SubWorkerResult,
  SubWorkerRunnerOptions,
  SubWorkerStatus,
  SubWorkerTaintFlags,
  SubWorkerTaintPropagationEvent,
  SubWorkerTaintState,
  SubWorkerTask,
  SubWorkerToolCallRecord,
  SubWorkerToolHandler,
} from "./types.ts";

/**
 * Executes a single bounded read-only sub-worker with hard `<= 8` tool calls, `0` write tools,
 * local GPU decode serialization, monotonic taint latching, and instant abort settlement.
 */
export class SubWorkerRunner {
  private readonly defaultTools: ReadonlyMap<string, SubWorkerToolHandler>;
  private readonly decodeSemaphore: SubWorkerDecodeAcquireLike;
  private readonly defaultMaxToolCalls: number;
  private readonly onTaint?: (event: SubWorkerTaintPropagationEvent) => void;

  constructor(options: SubWorkerRunnerOptions = {}) {
    this.defaultTools = filterSubWorkerReadOnlyTools(options.tools).allowedTools;
    this.decodeSemaphore = options.decodeSemaphore ?? new LocalDecodeSemaphore(1);
    this.defaultMaxToolCalls = clampToolBudget(options.maxToolCalls, MAX_SUBWORKER_TOOL_CALLS_VAL);
    this.onTaint = options.onTaint;
  }

  async run<TResult = unknown>(
    task: SubWorkerTask<TResult>,
    externalController?: AbortController,
  ): Promise<SubWorkerResult<TResult>> {
    const workerId = task.id?.trim() || `sw-${randomBytes(4).toString("hex")}`;
    const title = task.title.replace(/\s+/g, " ").trim().slice(0, 120) || "Read-only sub-worker";
    const maxToolCalls = clampToolBudget(task.maxToolCalls, this.defaultMaxToolCalls);
    const controller = externalController ?? new AbortController();
    const signal = controller.signal;

    const startedMs = performance.now();
    const startedAt = new Date().toISOString();

    const mergedTools = new Map<string, SubWorkerToolHandler>(this.defaultTools);
    const taskFilter = filterSubWorkerReadOnlyTools(task.tools);
    for (const [k, v] of taskFilter.allowedTools.entries()) {
      mergedTools.set(k, v);
    }

    const toolHistory: SubWorkerToolCallRecord[] = [];
    const refusedToolCalls: SubWorkerRefusedToolRecord[] = [];
    const collectedToolOutputs: Array<{ toolName: string; output: unknown }> = [];
    let toolCallsUsed = 0;
    let budgetExhausted = false;
    let explicitPartialResult: unknown = undefined;
    let taint: SubWorkerTaintState = createCleanSubWorkerTaint();

    const latchTaint = (
      flags: SubWorkerTaintFlags | null | undefined,
      source: string,
    ): SubWorkerTaintState => {
      if (!flags) return taint;
      const next = mergeSubWorkerTaint(taint, flags, source);
      const changed =
        next.tainted !== taint.tainted ||
        next.readOutsideText !== taint.readOutsideText ||
        next.audioTaint !== taint.audioTaint ||
        next.visualTaint !== taint.visualTaint ||
        next.contextPulseTaint !== taint.contextPulseTaint ||
        next.vaultRagTaint !== taint.vaultRagTaint ||
        next.sources.length !== taint.sources.length;
      taint = next;
      if (changed && taint.tainted) {
        this.onTaint?.({
          workerId,
          ...(task.parentMissionId ? { parentMissionId: task.parentMissionId } : {}),
          source,
          taint,
          dreamingRecord: toDreamingEligibilityRecord(taint),
        });
      }
      return taint;
    };

    if (task.initialTaint) {
      latchTaint(task.initialTaint, "initial-taint");
    }

    const getPartialSnapshot = (): unknown => {
      if (explicitPartialResult !== undefined) return explicitPartialResult;
      if (collectedToolOutputs.length > 0) return collectedToolOutputs.slice();
      return null;
    };

    const finish = (params: {
      status: SubWorkerStatus;
      output: TResult | null;
      error?: string;
      abortReason?: string;
    }): SubWorkerResult<TResult> => {
      const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
      return {
        workerId,
        ...(task.parentMissionId ? { parentMissionId: task.parentMissionId } : {}),
        title,
        status: params.status,
        output: params.output,
        partialResult: params.status === "succeeded" ? params.output : getPartialSnapshot(),
        toolCallsUsed,
        maxToolCalls,
        budgetExhausted,
        aborted: params.status === "aborted",
        ...(params.abortReason ? { abortReason: params.abortReason } : {}),
        ...(params.error ? { error: params.error } : {}),
        toolHistory: toolHistory.slice(),
        refusedToolCalls: refusedToolCalls.slice(),
        taint,
        dreamingRecord: toDreamingEligibilityRecord(taint),
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs,
      };
    };

    if (signal.aborted) {
      const reason =
        signal.reason instanceof SubWorkerAbortedError
          ? signal.reason.reason
          : typeof signal.reason === "string"
            ? signal.reason
            : "aborted-before-start";
      return finish({ status: "aborted", output: null, abortReason: reason });
    }

    const ctx: SubWorkerContext = {
      workerId,
      ...(task.parentMissionId ? { parentMissionId: task.parentMissionId } : {}),
      title,
      signal,
      maxToolCalls,
      get toolCallsUsed(): number {
        return toolCallsUsed;
      },
      get remainingToolCalls(): number {
        return Math.max(0, maxToolCalls - toolCallsUsed);
      },
      allowedTools: Object.freeze([...mergedTools.keys()].sort()),
      get taint(): SubWorkerTaintState {
        return taint;
      },
      setPartialResult: (value: unknown): void => {
        explicitPartialResult = value;
      },
      markTainted: (flags: SubWorkerTaintFlags, source = "subworker-explicit"): SubWorkerTaintState =>
        latchTaint(flags, source),
      runLocalDecode: async <T>(fn: (decodeSignal: AbortSignal) => Promise<T> | T): Promise<T> => {
        const release = await this.decodeSemaphore.acquire(signal);
        try {
          return await raceWithAbort(Promise.resolve().then(() => fn(signal)), signal);
        } finally {
          release();
        }
      },
      callTool: async (toolName: string, input?: unknown): Promise<unknown> => {
        if (signal.aborted) {
          const reason =
            signal.reason instanceof SubWorkerAbortedError
              ? signal.reason.reason
              : typeof signal.reason === "string"
                ? signal.reason
                : "aborted";
          throw new SubWorkerAbortedError(reason);
        }

        const verdict = validateSubWorkerToolName(toolName);
        if (!verdict.allowed) {
          const code: SubWorkerRefusalCode =
            verdict.code === "write-tool-refused"
              ? "write-tool-refused"
              : "non-allowlisted-tool-refused";
          refusedToolCalls.push({
            toolName: verdict.normalizedToolName || String(toolName),
            code,
            reason: verdict.reason,
          });
          throw new SubWorkerToolRefusedError(
            code,
            verdict.normalizedToolName || String(toolName),
            verdict.reason,
          );
        }

        if (toolCallsUsed >= maxToolCalls) {
          budgetExhausted = true;
          throw new SubWorkerBudgetExhaustedError(
            toolCallsUsed,
            maxToolCalls,
            verdict.normalizedToolName,
          );
        }

        const handler = mergedTools.get(verdict.normalizedToolName);
        if (!handler) {
          const reason = `Read-only tool "${verdict.normalizedToolName}" is not registered on this sub-worker pool.`;
          refusedToolCalls.push({
            toolName: verdict.normalizedToolName,
            code: "tool-not-registered",
            reason,
          });
          throw new SubWorkerToolRefusedError(
            "tool-not-registered",
            verdict.normalizedToolName,
            reason,
          );
        }

        toolCallsUsed += 1;
        const callIndex = toolCallsUsed;
        const callStart = performance.now();

        const autoTaint = TOOL_AUTO_TAINT[verdict.normalizedToolName];
        if (autoTaint) {
          latchTaint(autoTaint, `tool:${verdict.normalizedToolName}`);
        }

        const rawResult = await raceWithAbort(
          Promise.resolve().then(() =>
            handler(input, {
              workerId,
              toolName: verdict.normalizedToolName,
              signal,
            }),
          ),
          signal,
        );

        const extracted = extractTaintFromToolOutput(rawResult);
        if (extracted.taint) {
          latchTaint(extracted.taint, `tool:${verdict.normalizedToolName}`);
        }

        const combinedTaintAdded: SubWorkerTaintFlags = {
          ...(autoTaint ?? {}),
          ...(extracted.taint ?? {}),
        };
        toolHistory.push({
          index: callIndex,
          toolName: verdict.normalizedToolName,
          durationMs: Math.max(0, Number((performance.now() - callStart).toFixed(2))),
          taintAdded: combinedTaintAdded,
        });
        collectedToolOutputs.push({
          toolName: verdict.normalizedToolName,
          output: extracted.output,
        });
        return extracted.output;
      },
    };

    try {
      const output = await raceWithAbort(Promise.resolve().then(() => task.execute(ctx)), signal);
      if (signal.aborted) {
        const reason =
          signal.reason instanceof SubWorkerAbortedError
            ? signal.reason.reason
            : typeof signal.reason === "string"
              ? signal.reason
              : "aborted";
        return finish({ status: "aborted", output: null, abortReason: reason });
      }
      if (budgetExhausted) {
        explicitPartialResult = output;
        return finish({
          status: "budget_exhausted",
          output,
          error: `Sub-worker reached hard ${maxToolCalls}-tool-call budget.`,
        });
      }
      return finish({ status: "succeeded", output });
    } catch (err) {
      if (signal.aborted || err instanceof SubWorkerAbortedError) {
        const reason =
          err instanceof SubWorkerAbortedError
            ? err.reason
            : signal.reason instanceof SubWorkerAbortedError
              ? signal.reason.reason
              : typeof signal.reason === "string"
                ? signal.reason
                : "aborted";
        return finish({ status: "aborted", output: null, abortReason: reason });
      }
      if (err instanceof SubWorkerBudgetExhaustedError) {
        budgetExhausted = true;
        return finish({
          status: "budget_exhausted",
          output: null,
          error: err.message,
        });
      }
      return finish({
        status: "failed",
        output: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
