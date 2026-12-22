import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { z } from "zod";
import { DeclarativePolicyIrSchema } from "../formalPolicySeam.ts";
import { withoutSecrets } from "../secrets.ts";
import { createUntrustedLabel } from "../shadowIfc.ts";
import {
  DEFAULT_RESEARCH_MAX_STRING_LEN,
  detectConfusedDeputySmugglingImpl,
  evaluateSubWorkerMonotonicConfinement,
  isAllowedResearchToolName,
  SUBWORKER_RESEARCH_COMPARTMENT,
} from "./confinementAndSmuggling.ts";
import type { MissionSubWorkerPoolImpl } from "./poolImpl.ts";
import {
  extractTaintFromToolOutput,
  MAX_SUBWORKER_TOOL_CALLS_VAL,
  raceWithAbort,
  SubWorkerAbortedError,
  SubWorkerBudgetExhaustedError,
  SubWorkerToolRefusedError,
} from "./taintAndTools.ts";
import type {
  ConfinedResearchWorkerOptions,
  ConfinedResearchWorkerResult,
  SubWorkerToolHandler,
} from "./types.ts";

/** Executes a quarantined `research` sub-worker inside the `"web_research"` IFC compartment. */
export async function runConfinedResearchWorkerImpl<TSchema extends z.ZodTypeAny>(
  pool: MissionSubWorkerPoolImpl,
  options: ConfinedResearchWorkerOptions<TSchema>,
): Promise<ConfinedResearchWorkerResult<z.infer<TSchema>>> {
  const startedMs = performance.now();
  const startedAt = new Date().toISOString();
  const workerId = options.id?.trim() || `sw-res-${randomBytes(4).toString("hex")}`;
  const title = options.title.trim().slice(0, 120) || "Quarantined research worker";

  const parsedChild = DeclarativePolicyIrSchema.parse(options.childPolicy);
  const { result: mono, elapsedMs: confinementCheckMs } = evaluateSubWorkerMonotonicConfinement(
    options.parentPolicy,
    parsedChild,
  );
  const extraViolations = [...mono.violations];

  if (parsedChild.allowDestructiveOps) {
    extraViolations.push("Research role invariant: allowDestructiveOps must be false.");
  }
  const childComps = (parsedChild.allowedCompartments ?? []).map((c) => c.trim().toLowerCase());
  if (childComps.length === 0 || childComps.some((c) => c !== SUBWORKER_RESEARCH_COMPARTMENT)) {
    extraViolations.push(
      `Research role invariant: allowedCompartments must be strictly ["${SUBWORKER_RESEARCH_COMPARTMENT}"].`,
    );
  }
  const requestedTools = (parsedChild.allowedTools ?? []).map((t) => t.trim().toLowerCase());
  for (const t of requestedTools) {
    if (!isAllowedResearchToolName(t)) {
      extraViolations.push(
        `Research role invariant: tool "${t}" is not a read-only research/MCP tool.`,
      );
    }
  }

  const baseIfcLabel = createUntrustedLabel(
    `subworker:research:${workerId}`,
    "public",
    [SUBWORKER_RESEARCH_COMPARTMENT],
  );

  if (extraViolations.length > 0) {
    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "research",
      title,
      status: "blocked",
      compartment: SUBWORKER_RESEARCH_COMPARTMENT,
      monotonicConfined: false,
      confinementCheckMs,
      confinementViolations: extraViolations,
      allowNetworkEgress: parsedChild.allowNetworkEgress,
      tainted: true,
      summary: `Blocked by monotonic policy confinement: ${extraViolations[0]}`,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: false,
      workerId,
      role: "research",
      status: "blocked",
      compartment: SUBWORKER_RESEARCH_COMPARTMENT,
      monotonicConfined: false,
      confinementCheckMs,
      confinementViolations: extraViolations,
      data: null,
      ifcLabel: baseIfcLabel,
      smugglingBlocked: false,
      error: extraViolations.join(" | "),
      toolCallsUsed: 0,
      durationMs,
    };
  }

  const controller = new AbortController();
  const unregisterActive = pool.registerActiveController(
    workerId,
    title,
    controller,
    options.parentMissionId,
  );
  const timeoutMs = Math.min(60_000, Math.max(50, parsedChild.maxTimeoutMs ?? 15_000));
  const timeoutHandle = setTimeout(() => {
    controller.abort(new SubWorkerAbortedError("research-timeout"));
  }, timeoutMs);

  pool.recordWorkerLedgerEntry({
    workerId,
    role: "research",
    title,
    status: "running",
    compartment: SUBWORKER_RESEARCH_COMPARTMENT,
    monotonicConfined: true,
    confinementCheckMs,
    confinementViolations: [],
    allowNetworkEgress: parsedChild.allowNetworkEgress,
    tainted: true,
    summary: "Running quarantined research worker in web_research compartment",
    startedAt,
  });

  const allowedToolSet = new Set(requestedTools);
  const filteredTools = new Map<string, SubWorkerToolHandler>();
  for (const [rawName, handler] of Object.entries(options.tools ?? {})) {
    const norm = rawName.trim().toLowerCase();
    if (typeof handler === "function" && allowedToolSet.has(norm) && isAllowedResearchToolName(norm)) {
      filteredTools.set(norm, handler);
    }
  }

  let toolCallsUsed = 0;
  const maxToolCalls = Math.min(MAX_SUBWORKER_TOOL_CALLS_VAL, Math.max(1, parsedChild.maxSteps));
  pool.propagateExternalTaint(
    workerId,
    { readOutsideText: true },
    `research:${workerId}`,
    options.parentMissionId,
  );

  try {
    const rawOutput = await raceWithAbort(
      Promise.resolve().then(() =>
        options.execute({
          workerId,
          compartment: SUBWORKER_RESEARCH_COMPARTMENT,
          signal: controller.signal,
          allowedTools: Object.freeze([...filteredTools.keys()].sort()),
          runLocalDecode: <T>(fn: (s: AbortSignal) => Promise<T> | T) =>
            pool.withLocalDecodeSlot((s) => fn(s ?? controller.signal), controller.signal),
          callTool: async (toolName: string, input?: unknown): Promise<unknown> => {
            if (controller.signal.aborted) {
              throw new SubWorkerAbortedError("aborted");
            }
            const norm = toolName.trim().toLowerCase();
            if (!allowedToolSet.has(norm) || !isAllowedResearchToolName(norm)) {
              throw new SubWorkerToolRefusedError(
                "write-tool-refused",
                norm,
                `Quarantined research worker refused non-allowlisted or mutating tool "${norm}".`,
              );
            }
            if (toolCallsUsed >= maxToolCalls) {
              throw new SubWorkerBudgetExhaustedError(toolCallsUsed, maxToolCalls, norm);
            }
            const handler = filteredTools.get(norm);
            if (!handler) {
              throw new SubWorkerToolRefusedError(
                "tool-not-registered",
                norm,
                `Tool "${norm}" is not registered on this research worker.`,
              );
            }
            toolCallsUsed += 1;
            const raw = await raceWithAbort(
              Promise.resolve().then(() =>
                handler(input, { workerId, toolName: norm, signal: controller.signal }),
              ),
              controller.signal,
            );
            return extractTaintFromToolOutput(raw).output;
          },
        }),
      ),
      controller.signal,
    );

    const parsed = options.outputSchema.safeParse(rawOutput);
    if (!parsed.success) {
      const errMsg = `Quarantined research output violated parent-declared Zod schema: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
        .join("; ")}`;
      const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
      pool.recordWorkerLedgerEntry({
        workerId,
        role: "research",
        title,
        status: "blocked",
        compartment: SUBWORKER_RESEARCH_COMPARTMENT,
        monotonicConfined: true,
        confinementCheckMs,
        confinementViolations: [],
        allowNetworkEgress: parsedChild.allowNetworkEgress,
        tainted: true,
        summary: errMsg.slice(0, 180),
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs,
      });
      return {
        ok: false,
        workerId,
        role: "research",
        status: "blocked",
        compartment: SUBWORKER_RESEARCH_COMPARTMENT,
        monotonicConfined: true,
        confinementCheckMs,
        confinementViolations: [],
        data: null,
        ifcLabel: baseIfcLabel,
        smugglingBlocked: true,
        smugglingRuleId: "zod_schema_mismatch",
        error: errMsg,
        toolCallsUsed,
        durationMs,
      };
    }

    const smuggle = detectConfusedDeputySmugglingImpl(parsed.data, {
      maxStringLength: options.maxStringLength ?? DEFAULT_RESEARCH_MAX_STRING_LEN,
    });
    if (!smuggle.safe) {
      const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
      pool.recordWorkerLedgerEntry({
        workerId,
        role: "research",
        title,
        status: "blocked",
        compartment: SUBWORKER_RESEARCH_COMPARTMENT,
        monotonicConfined: true,
        confinementCheckMs,
        confinementViolations: [],
        allowNetworkEgress: parsedChild.allowNetworkEgress,
        tainted: true,
        summary: smuggle.reason ?? "Blocked confused-deputy smuggling.",
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs,
      });
      return {
        ok: false,
        workerId,
        role: "research",
        status: "blocked",
        compartment: SUBWORKER_RESEARCH_COMPARTMENT,
        monotonicConfined: true,
        confinementCheckMs,
        confinementViolations: [],
        data: null,
        ifcLabel: baseIfcLabel,
        smugglingBlocked: true,
        smugglingRuleId: smuggle.ruleId,
        error: smuggle.reason,
        toolCallsUsed,
        durationMs,
      };
    }

    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "research",
      title,
      status: "succeeded",
      compartment: SUBWORKER_RESEARCH_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      allowNetworkEgress: parsedChild.allowNetworkEgress,
      tainted: true,
      summary: `Structured Zod output verified (${toolCallsUsed} tool call(s), 0 smuggling hits)`,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: true,
      workerId,
      role: "research",
      status: "succeeded",
      compartment: SUBWORKER_RESEARCH_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      data: parsed.data as z.infer<TSchema>,
      ifcLabel: baseIfcLabel,
      smugglingBlocked: false,
      toolCallsUsed,
      durationMs,
    };
  } catch (err) {
    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    const isAborted = controller.signal.aborted || err instanceof SubWorkerAbortedError;
    const msg = err instanceof Error ? err.message : String(err);
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "research",
      title,
      status: isAborted ? "aborted" : "failed",
      compartment: SUBWORKER_RESEARCH_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      allowNetworkEgress: parsedChild.allowNetworkEgress,
      tainted: true,
      summary: withoutSecrets(msg).slice(0, 180),
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: false,
      workerId,
      role: "research",
      status: isAborted ? "aborted" : "failed",
      compartment: SUBWORKER_RESEARCH_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      data: null,
      ifcLabel: baseIfcLabel,
      smugglingBlocked: false,
      error: withoutSecrets(msg),
      toolCallsUsed,
      durationMs,
    };
  } finally {
    clearTimeout(timeoutHandle);
    unregisterActive();
  }
}
