import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { DeclarativePolicyIrSchema } from "../formalPolicySeam.ts";
import { withoutSecrets } from "../secrets.ts";
import { createUntrustedLabel } from "../shadowIfc.ts";
import {
  evaluateSubWorkerMonotonicConfinement,
  SUBWORKER_UI_VERIFY_COMPARTMENT,
  SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST,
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
  ConfinedUiVerifyWorkerOptions,
  ConfinedUiVerifyWorkerResult,
  LoopbackOriginCheck,
  LoopbackStagingProbeResult,
} from "./types.ts";

export const UI_VERIFY_MAX_PROBE_BYTES = 64 * 1024;

/** Validates that a `ui_verify` staging origin is strictly a loopback HTTP/HTTPS origin. */
export function validateLoopbackStagingOriginImpl(rawOrigin: string): LoopbackOriginCheck {
  const trimmed = rawOrigin.trim();
  if (!trimmed) {
    return { ok: false, reason: "Staging origin is empty." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `Malformed staging origin "${trimmed}".` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Refused non-HTTP(S) staging scheme "${parsed.protocol}".` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Refused embedded credentials in staging origin." };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
  if (!isLoopback) {
    return {
      ok: false,
      reason: `Refused non-loopback ui_verify origin host "${host}": strictly pinned to 127.0.0.1 / [::1] / localhost.`,
    };
  }
  return {
    ok: true,
    normalizedOrigin: parsed.origin,
    host,
  };
}

/** Executes a real bounded HTTP probe strictly against a pinned loopback staging origin. */
export async function executeLoopbackStagingProbeImpl(
  rawUrl: string,
  allowedOrigin: string,
  options: { method?: "GET" | "HEAD"; maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<LoopbackStagingProbeResult> {
  const originCheck = validateLoopbackStagingOriginImpl(allowedOrigin);
  if (!originCheck.ok || !originCheck.normalizedOrigin) {
    throw new Error(originCheck.reason ?? "Invalid allowed staging origin.");
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(rawUrl, originCheck.normalizedOrigin);
  } catch {
    throw new Error(`Invalid loopback probe URL "${rawUrl}".`);
  }
  const targetOriginCheck = validateLoopbackStagingOriginImpl(targetUrl.origin);
  if (!targetOriginCheck.ok || targetUrl.origin !== originCheck.normalizedOrigin) {
    throw new Error(
      `Refused ui_verify probe to "${targetUrl.origin}": strictly pinned to staging origin "${originCheck.normalizedOrigin}".`,
    );
  }
  const method = options.method === "HEAD" ? "HEAD" : "GET";
  const maxBytes = Math.max(
    256,
    Math.min(UI_VERIFY_MAX_PROBE_BYTES, options.maxBytes ?? UI_VERIFY_MAX_PROBE_BYTES),
  );
  const timeoutMs = Math.max(200, Math.min(15_000, options.timeoutMs ?? 5_000));

  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(options.signal?.reason ?? "aborted");
  if (options.signal) {
    if (options.signal.aborted) throw new SubWorkerAbortedError("aborted");
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort("loopback-probe-timeout"), timeoutMs);
  try {
    const res = await fetch(targetUrl.toString(), {
      method,
      redirect: "error",
      signal: controller.signal,
    });
    let truncated = false;
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body && method !== "HEAD") {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const remaining = maxBytes - total;
          if (value.byteLength > remaining) {
            if (remaining > 0) chunks.push(value.subarray(0, remaining));
            total = maxBytes;
            truncated = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
    }
    const bodyText = withoutSecrets(Buffer.concat(chunks).toString("utf8"));
    return {
      status: res.status,
      ok: res.ok,
      origin: targetUrl.origin,
      contentType: res.headers.get("content-type") ?? "",
      bodyText,
      byteLength: total,
      truncated,
    };
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

/** Executes a staging-pinned `ui_verify` sub-worker. */
export async function runConfinedUiVerifyWorkerImpl<TResult = unknown>(
  pool: MissionSubWorkerPoolImpl,
  options: ConfinedUiVerifyWorkerOptions<TResult>,
): Promise<ConfinedUiVerifyWorkerResult<TResult>> {
  const startedMs = performance.now();
  const startedAt = new Date().toISOString();
  const workerId = options.id?.trim() || `sw-ui-${randomBytes(4).toString("hex")}`;
  const title = options.title.trim().slice(0, 120) || "Staging ui_verify worker";

  const originCheck = validateLoopbackStagingOriginImpl(options.stagingTarget.allowedOrigin);
  const parsedChild = DeclarativePolicyIrSchema.parse(options.childPolicy);
  const { result: mono, elapsedMs: confinementCheckMs } = evaluateSubWorkerMonotonicConfinement(
    options.parentPolicy,
    parsedChild,
  );
  const extraViolations = [...mono.violations];

  if (!originCheck.ok || !originCheck.normalizedOrigin) {
    extraViolations.push(originCheck.reason ?? "Invalid loopback staging origin.");
  }
  if (parsedChild.allowNetworkEgress) {
    extraViolations.push("ui_verify role invariant: allowNetworkEgress must be false.");
  }
  if (parsedChild.allowDestructiveOps) {
    extraViolations.push("ui_verify role invariant: allowDestructiveOps must be false.");
  }
  const childComps = (parsedChild.allowedCompartments ?? []).map((c) => c.trim().toLowerCase());
  if (childComps.length === 0 || childComps.some((c) => c !== SUBWORKER_UI_VERIFY_COMPARTMENT)) {
    extraViolations.push(
      `ui_verify role invariant: allowedCompartments must be strictly ["${SUBWORKER_UI_VERIFY_COMPARTMENT}"].`,
    );
  }
  for (const h of parsedChild.allowedHosts) {
    const lh = h.trim().toLowerCase();
    if (lh !== "127.0.0.1" && lh !== "[::1]" && lh !== "::1" && lh !== "localhost") {
      extraViolations.push(`ui_verify role invariant: host "${h}" is not loopback.`);
    }
  }
  const requestedTools = (parsedChild.allowedTools ?? []).map((t) => t.trim().toLowerCase());
  for (const t of requestedTools) {
    if (!SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST.has(t)) {
      extraViolations.push(`ui_verify role invariant: tool "${t}" is not in ui_verify allowlist.`);
    }
    if (t === "scoped_click" && options.stagingTarget.allowScopedClicks !== true) {
      extraViolations.push(
        "ui_verify role invariant: scoped_click requested without allowScopedClicks=true.",
      );
    }
  }

  const baseIfcLabel = createUntrustedLabel(
    `subworker:ui_verify:${workerId}`,
    "public",
    [SUBWORKER_UI_VERIFY_COMPARTMENT],
  );

  if (extraViolations.length > 0 || !originCheck.normalizedOrigin) {
    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "ui_verify",
      title,
      status: "blocked",
      compartment: SUBWORKER_UI_VERIFY_COMPARTMENT,
      monotonicConfined: false,
      confinementCheckMs,
      confinementViolations: extraViolations,
      allowNetworkEgress: parsedChild.allowNetworkEgress,
      tainted: true,
      stagingOrigin: options.stagingTarget.allowedOrigin,
      ...(options.stagingTarget.windowPid !== undefined
        ? { stagingWindowPid: options.stagingTarget.windowPid }
        : {}),
      summary: `Blocked ui_verify confinement: ${extraViolations[0]}`,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: false,
      workerId,
      role: "ui_verify",
      status: "blocked",
      compartment: SUBWORKER_UI_VERIFY_COMPARTMENT,
      stagingOrigin: options.stagingTarget.allowedOrigin,
      ...(options.stagingTarget.windowPid !== undefined
        ? { pinnedWindowPid: options.stagingTarget.windowPid }
        : {}),
      monotonicConfined: false,
      confinementCheckMs,
      confinementViolations: extraViolations,
      output: null,
      ifcLabel: baseIfcLabel,
      toolCallsUsed: 0,
      error: extraViolations.join(" | "),
      durationMs,
    };
  }

  const stagingOrigin = originCheck.normalizedOrigin;
  const pinnedWindowPid = options.stagingTarget.windowPid;
  const controller = new AbortController();
  const unregisterActive = pool.registerActiveController(
    workerId,
    title,
    controller,
    options.parentMissionId,
  );
  const timeoutMs = Math.min(30_000, Math.max(50, parsedChild.maxTimeoutMs ?? 10_000));
  const timeoutHandle = setTimeout(() => {
    controller.abort(new SubWorkerAbortedError("ui-verify-timeout"));
  }, timeoutMs);

  pool.propagateExternalTaint(
    workerId,
    { readOutsideText: true, visualTaint: true },
    `ui_verify:${workerId}`,
    options.parentMissionId,
  );
  pool.recordWorkerLedgerEntry({
    workerId,
    role: "ui_verify",
    title,
    status: "running",
    compartment: SUBWORKER_UI_VERIFY_COMPARTMENT,
    monotonicConfined: true,
    confinementCheckMs,
    confinementViolations: [],
    allowNetworkEgress: false,
    tainted: true,
    stagingOrigin,
    ...(pinnedWindowPid !== undefined ? { stagingWindowPid: pinnedWindowPid } : {}),
    summary: `Inspecting pinned staging origin ${stagingOrigin}`,
    startedAt,
  });

  const allowedToolSet = new Set(requestedTools);
  let toolCallsUsed = 0;
  const maxToolCalls = Math.min(MAX_SUBWORKER_TOOL_CALLS_VAL, Math.max(1, parsedChild.maxSteps));

  try {
    const output = await raceWithAbort(
      Promise.resolve().then(() =>
        options.execute({
          workerId,
          compartment: SUBWORKER_UI_VERIFY_COMPARTMENT,
          stagingOrigin,
          ...(pinnedWindowPid !== undefined ? { pinnedWindowPid } : {}),
          signal: controller.signal,
          loopbackProbe: async (pathOrUrl: string, method?: "GET" | "HEAD") => {
            if (!allowedToolSet.has("loopback_probe")) {
              throw new SubWorkerToolRefusedError(
                "non-allowlisted-tool-refused",
                "loopback_probe",
                "loopback_probe is not granted in this ui_verify worker's policy.",
              );
            }
            if (toolCallsUsed >= maxToolCalls) {
              throw new SubWorkerBudgetExhaustedError(toolCallsUsed, maxToolCalls, "loopback_probe");
            }
            toolCallsUsed += 1;
            return executeLoopbackStagingProbeImpl(pathOrUrl, stagingOrigin, {
              method,
              signal: controller.signal,
            });
          },
          callTool: async (toolName, input) => {
            if (controller.signal.aborted) throw new SubWorkerAbortedError("aborted");
            const norm = toolName.trim().toLowerCase();
            if (!SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST.has(norm) || !allowedToolSet.has(norm)) {
              throw new SubWorkerToolRefusedError(
                "non-allowlisted-tool-refused",
                norm,
                `ui_verify refused tool "${norm}" outside pinned staging policy.`,
              );
            }
            if (norm === "scoped_click") {
              if (options.stagingTarget.allowScopedClicks !== true) {
                throw new SubWorkerToolRefusedError(
                  "write-tool-refused",
                  norm,
                  "ui_verify scoped_click requires explicit allowScopedClicks: true.",
                );
              }
              if (pinnedWindowPid === undefined || input?.windowPid !== pinnedWindowPid) {
                throw new SubWorkerToolRefusedError(
                  "write-tool-refused",
                  norm,
                  `ui_verify scoped_click refused: target windowPid (${String(input?.windowPid)}) does not match pinned staging PID (${String(pinnedWindowPid)}).`,
                );
              }
            }
            if (input?.origin !== undefined) {
              const check = validateLoopbackStagingOriginImpl(input.origin);
              if (!check.ok || check.normalizedOrigin !== stagingOrigin) {
                throw new SubWorkerToolRefusedError(
                  "non-allowlisted-tool-refused",
                  norm,
                  `ui_verify refused cross-origin target "${input.origin}" (pinned to "${stagingOrigin}").`,
                );
              }
            }
            if (
              pinnedWindowPid !== undefined &&
              input?.windowPid !== undefined &&
              input.windowPid !== pinnedWindowPid
            ) {
              throw new SubWorkerToolRefusedError(
                "non-allowlisted-tool-refused",
                norm,
                `ui_verify refused mismatched windowPid ${input.windowPid} (pinned to ${pinnedWindowPid}).`,
              );
            }
            if (toolCallsUsed >= maxToolCalls) {
              throw new SubWorkerBudgetExhaustedError(toolCallsUsed, maxToolCalls, norm);
            }
            const handler = options.tools?.[norm] ?? options.tools?.[toolName];
            if (!handler) {
              throw new SubWorkerToolRefusedError(
                "tool-not-registered",
                norm,
                `ui_verify tool "${norm}" is not registered.`,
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

    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "ui_verify",
      title,
      status: "succeeded",
      compartment: SUBWORKER_UI_VERIFY_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      allowNetworkEgress: false,
      tainted: true,
      stagingOrigin,
      ...(pinnedWindowPid !== undefined ? { stagingWindowPid: pinnedWindowPid } : {}),
      summary: `Pinned staging inspection passed (${toolCallsUsed} tool call(s) on ${stagingOrigin})`,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: true,
      workerId,
      role: "ui_verify",
      status: "succeeded",
      compartment: SUBWORKER_UI_VERIFY_COMPARTMENT,
      stagingOrigin,
      ...(pinnedWindowPid !== undefined ? { pinnedWindowPid } : {}),
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      output,
      ifcLabel: baseIfcLabel,
      toolCallsUsed,
      durationMs,
    };
  } catch (err) {
    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    const isAborted = controller.signal.aborted || err instanceof SubWorkerAbortedError;
    const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "ui_verify",
      title,
      status: isAborted ? "aborted" : "failed",
      compartment: SUBWORKER_UI_VERIFY_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      allowNetworkEgress: false,
      tainted: true,
      stagingOrigin,
      ...(pinnedWindowPid !== undefined ? { stagingWindowPid: pinnedWindowPid } : {}),
      summary: msg.slice(0, 180),
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: false,
      workerId,
      role: "ui_verify",
      status: isAborted ? "aborted" : "failed",
      compartment: SUBWORKER_UI_VERIFY_COMPARTMENT,
      stagingOrigin,
      ...(pinnedWindowPid !== undefined ? { pinnedWindowPid } : {}),
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      output: null,
      ifcLabel: baseIfcLabel,
      toolCallsUsed,
      error: msg,
      durationMs,
    };
  } finally {
    clearTimeout(timeoutHandle);
    unregisterActive();
  }
}

/** Verifies that every killed OS PID has actually exited (`ESRCH`) within `timeoutMs`. */
export async function verifyZeroOrphanProcessesImpl(
  pids: readonly number[],
  timeoutMs = 500,
): Promise<{ readonly zeroOrphans: boolean; readonly survivingPids: readonly number[] }> {
  const unique = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  const deadline = performance.now() + Math.max(20, timeoutMs);
  for (;;) {
    const alive: number[] = [];
    for (const pid of unique) {
      try {
        process.kill(pid, 0);
        alive.push(pid);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "EPERM") {
          alive.push(pid);
        }
      }
    }
    if (alive.length === 0 || performance.now() >= deadline) {
      return { zeroOrphans: alive.length === 0, survivingPids: alive };
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}
