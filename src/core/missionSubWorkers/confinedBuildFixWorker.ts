import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { DeclarativePolicyIrSchema } from "../formalPolicySeam.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  evaluateSubWorkerMonotonicConfinement,
  SUBWORKER_BUILD_FIX_COMPARTMENT,
  SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST,
} from "./confinementAndSmuggling.ts";
import type { MissionSubWorkerPoolImpl } from "./poolImpl.ts";
import {
  SUBWORKER_READ_ONLY_TOOL_ALLOWLIST_SET,
  SubWorkerAbortedError,
} from "./taintAndTools.ts";
import type {
  ConfinedBuildFixWorkerOptions,
  ConfinedBuildFixWorkerResult,
} from "./types.ts";

/** Executes a CoW-confined `build_fix` sub-worker strictly inside an isolated `git worktree`. */
export async function runConfinedBuildFixWorkerImpl(
  pool: MissionSubWorkerPoolImpl,
  options: ConfinedBuildFixWorkerOptions,
): Promise<ConfinedBuildFixWorkerResult> {
  const startedMs = performance.now();
  const startedAt = new Date().toISOString();
  const workerId = options.id?.trim() || `sw-bf-${randomBytes(4).toString("hex")}`;
  const title = options.title.trim().slice(0, 120) || "CoW build_fix worker";

  const parsedChild = DeclarativePolicyIrSchema.parse(options.childPolicy);
  const { result: mono, elapsedMs: confinementCheckMs } = evaluateSubWorkerMonotonicConfinement(
    options.parentPolicy,
    parsedChild,
  );
  const extraViolations = [...mono.violations];

  if (parsedChild.allowNetworkEgress) {
    extraViolations.push("build_fix role invariant: allowNetworkEgress must be false (--unshare-net).");
  }
  if (parsedChild.allowDestructiveOps) {
    extraViolations.push("build_fix role invariant: allowDestructiveOps must be false.");
  }
  const childComps = (parsedChild.allowedCompartments ?? []).map((c) => c.trim().toLowerCase());
  if (childComps.length === 0 || childComps.some((c) => c !== SUBWORKER_BUILD_FIX_COMPARTMENT)) {
    extraViolations.push(
      `build_fix role invariant: allowedCompartments must be strictly ["${SUBWORKER_BUILD_FIX_COMPARTMENT}"].`,
    );
  }
  for (const t of parsedChild.allowedTools ?? []) {
    const norm = t.trim().toLowerCase();
    if (
      !SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST.has(norm) &&
      !SUBWORKER_READ_ONLY_TOOL_ALLOWLIST_SET.has(norm)
    ) {
      extraViolations.push(
        `build_fix role invariant: tool "${norm}" is outside CoW build_fix allowlist.`,
      );
    }
  }

  if (extraViolations.length > 0) {
    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "build_fix",
      title,
      status: "blocked",
      compartment: SUBWORKER_BUILD_FIX_COMPARTMENT,
      monotonicConfined: false,
      confinementCheckMs,
      confinementViolations: extraViolations,
      allowNetworkEgress: parsedChild.allowNetworkEgress,
      tainted: false,
      summary: `Blocked by monotonic confinement: ${extraViolations[0]}`,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: false,
      workerId,
      role: "build_fix",
      status: "blocked",
      compartment: SUBWORKER_BUILD_FIX_COMPARTMENT,
      monotonicConfined: false,
      confinementCheckMs,
      confinementViolations: extraViolations,
      hostMutated: false,
      proposal: null,
      error: extraViolations.join(" | "),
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
  pool.recordWorkerLedgerEntry({
    workerId,
    role: "build_fix",
    title,
    status: "running",
    compartment: SUBWORKER_BUILD_FIX_COMPARTMENT,
    monotonicConfined: true,
    confinementCheckMs,
    confinementViolations: [],
    allowNetworkEgress: false,
    tainted: false,
    summary: "Executing CoW build_fix inside isolated git worktree + bwrap --unshare-net",
    startedAt,
  });

  try {
    const proposal = await pool.getCowRegistry().runBuildFix({
      workerId,
      title,
      repoDir: options.repoDir,
      allowedRootPrefix: options.allowedRootPrefix,
      edits: options.edits,
      command: options.command,
      testCommand: options.testCommand,
      timeoutMs: parsedChild.maxTimeoutMs ?? 20_000,
      maxMemoryMb: parsedChild.maxMemoryMb ?? 512,
      bwrapBinaryPath: options.bwrapBinaryPath,
      requireLinuxBwrap: options.requireLinuxBwrap,
      signal: controller.signal,
      processTracker: {
        registerProcess: (wid, child, pg) =>
          pool.registerChildProcess(wid, child, pg, options.parentMissionId),
      },
    });
    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    const status =
      proposal.status === "aborted"
        ? "aborted"
        : proposal.status === "blocked"
          ? "blocked"
          : "succeeded";
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "build_fix",
      title,
      status,
      compartment: SUBWORKER_BUILD_FIX_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      allowNetworkEgress: false,
      tainted: false,
      cowProposalId: proposal.proposalId,
      summary:
        status === "aborted"
          ? "Aborted CoW build_fix worker cleanly (0 host mutations)"
          : status === "blocked"
            ? `Blocked unsafe CoW diff (${proposal.securityViolations[0] ?? "security violation"})`
            : `Staged CoW diff (${proposal.changedFiles.length} file(s), test ${proposal.testReceipt.passed ? "PASS" : "FAIL"}, ${proposal.sandboxBackend})`,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: status === "succeeded",
      workerId,
      role: "build_fix",
      status,
      compartment: SUBWORKER_BUILD_FIX_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      hostMutated: false,
      proposal,
      ...(status === "blocked" ? { error: proposal.securityViolations.join(" | ") } : {}),
      durationMs,
    };
  } catch (err) {
    const durationMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
    const isAborted = controller.signal.aborted || err instanceof SubWorkerAbortedError;
    const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
    pool.recordWorkerLedgerEntry({
      workerId,
      role: "build_fix",
      title,
      status: isAborted ? "aborted" : "failed",
      compartment: SUBWORKER_BUILD_FIX_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      allowNetworkEgress: false,
      tainted: false,
      summary: msg.slice(0, 180),
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs,
    });
    return {
      ok: false,
      workerId,
      role: "build_fix",
      status: isAborted ? "aborted" : "failed",
      compartment: SUBWORKER_BUILD_FIX_COMPARTMENT,
      monotonicConfined: true,
      confinementCheckMs,
      confinementViolations: [],
      hostMutated: false,
      proposal: null,
      error: msg,
      durationMs,
    };
  } finally {
    unregisterActive();
  }
}
