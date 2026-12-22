import type { z } from "zod";
import type { DeclarativePolicyIr } from "./formalPolicySeam.ts";
import { runConfinedBuildFixWorkerImpl } from "./missionSubWorkers/confinedBuildFixWorker.ts";
import { runConfinedResearchWorkerImpl } from "./missionSubWorkers/confinedResearchWorker.ts";
import {
  executeLoopbackStagingProbeImpl,
  runConfinedUiVerifyWorkerImpl,
  UI_VERIFY_MAX_PROBE_BYTES,
  validateLoopbackStagingOriginImpl,
  verifyZeroOrphanProcessesImpl,
} from "./missionSubWorkers/confinedUiVerifyWorker.ts";
import {
  buildParentOrchestratorPolicyIrImpl,
  DEFAULT_RESEARCH_MAX_DEPTH,
  DEFAULT_RESEARCH_MAX_STRING_LEN,
  detectConfusedDeputySmugglingImpl,
  evaluateSubWorkerMonotonicConfinement,
  isAllowedResearchToolName,
  SUBWORKER_BUILD_FIX_COMPARTMENT,
  SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST,
  SUBWORKER_RESEARCH_COMPARTMENT,
  SUBWORKER_RESEARCH_TOOL_ALLOWLIST,
  SUBWORKER_UI_VERIFY_COMPARTMENT,
  SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST,
} from "./missionSubWorkers/confinementAndSmuggling.ts";
import {
  CONSTRAINED_VRAM_DECODE_TIERS,
  CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS_VAL,
  HIGH_VRAM_MAX_LOCAL_DECODE_SLOTS,
  LocalDecodeSemaphore,
  resolveSubWorkerDecodePolicyImpl,
} from "./missionSubWorkers/decodeSemaphore.ts";
import { MissionSubWorkerPoolImpl } from "./missionSubWorkers/poolImpl.ts";
import { SubWorkerRunner } from "./missionSubWorkers/runner.ts";
import {
  assertSubWorkerToolAllowed,
  createCleanSubWorkerTaint,
  DEFAULT_MAX_SUBWORKER_QUEUE_SIZE,
  filterSubWorkerReadOnlyTools,
  isSubWorkerToolAllowed,
  MAX_CONCURRENT_SUBWORKERS_VAL,
  MAX_SUBWORKER_TOOL_CALLS_VAL,
  mergeSubWorkerTaint,
  SUBWORKER_KNOWN_MUTATING_TOOLS,
  SUBWORKER_READ_ONLY_TOOL_ALLOWLIST_SET,
  SUBWORKER_ROLES,
  SubWorkerAbortedError,
  SubWorkerBudgetExhaustedError,
  SubWorkerConfinementError,
  SubWorkerToolRefusedError,
  toDreamingEligibilityRecord,
  validateSubWorkerToolName,
} from "./missionSubWorkers/taintAndTools.ts";
import type {
  BuildFixApplyResult,
  BuildFixCommandSpec,
  BuildFixCowProposal,
  BuildFixDiscardResult,
  BuildFixFileEdit,
  BuildFixSandboxBackend,
  BuildFixTestReceipt,
  ConfinedBuildFixWorkerOptions,
  ConfinedBuildFixWorkerResult,
  ConfinedResearchWorkerOptions,
  ConfinedResearchWorkerResult,
  ConfinedSubWorkerLedgerEntry,
  ConfinedUiVerifyWorkerOptions,
  ConfinedUiVerifyWorkerResult,
  ConfusedDeputyCheckResult,
  LoopbackOriginCheck,
  LoopbackStagingProbeResult,
  MissionSubWorkerPoolOptions,
  SubWorkerAbortReport,
  SubWorkerContext,
  SubWorkerDecodePolicy,
  SubWorkerDecodePolicyOptions,
  SubWorkerDreamingRecord,
  SubWorkerInferenceRoute,
  SubWorkerPoolMetrics,
  SubWorkerRefusalCode,
  SubWorkerRefusedToolRecord,
  SubWorkerResult,
  SubWorkerRole,
  SubWorkerRunnerOptions,
  SubWorkerSafetyState,
  SubWorkerStatus,
  SubWorkerTaintFlags,
  SubWorkerTaintPropagationEvent,
  SubWorkerTaintState,
  SubWorkerTask,
  SubWorkerToolCallRecord,
  SubWorkerToolHandler,
  SubWorkerToolResult,
  SubWorkerToolValidationResult,
  UiVerifyStagingTarget,
} from "./missionSubWorkers/types.ts";

/**
 * `SA-7b`: Bounded Read-Only Sub-Worker Missions (`MissionSubWorkerPool` & `SubWorkerRunner`).
 * Facade re-exporting cohesive submodules under `src/core/missionSubWorkers/`.
 */

export const MAX_CONCURRENT_SUBWORKERS = MAX_CONCURRENT_SUBWORKERS_VAL;
export const MAX_SUBWORKER_TOOL_CALLS = MAX_SUBWORKER_TOOL_CALLS_VAL;
export const CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS = CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS_VAL;

export const SUBWORKER_READ_ONLY_TOOL_ALLOWLIST: ReadonlySet<string> =
  SUBWORKER_READ_ONLY_TOOL_ALLOWLIST_SET;

/** Resolves the hard local decode concurrency ceiling for sub-workers. */
export function resolveSubWorkerDecodePolicy(
  options: SubWorkerDecodePolicyOptions = {},
): SubWorkerDecodePolicy {
  return resolveSubWorkerDecodePolicyImpl(options);
}

/**
 * Bounded read-only sub-worker pool enforcing `MAX_CONCURRENT_SUBWORKERS = 2`,
 * `MAX_SUBWORKER_TOOL_CALLS = 8`, strictly `0` write tools, VRAM-tier local GPU decode
 * serialization (`<= 1` slot on `<= 16 GB` VRAM), upward taint propagation, and synchronous
 * `< 100 ms` `abortAll(reason)`.
 */
export class MissionSubWorkerPool extends MissionSubWorkerPoolImpl {}

/**
 * Builds a complete 11-dimension parent orchestrator policy IR (all caps explicit so no child
 * sub-worker can omit a cap or escalate via unbounded fields).
 */
export function buildParentOrchestratorPolicyIr(options: {
  policyId?: string;
  workspaceRoots: readonly string[];
  allowedHosts?: readonly string[];
  allowNetworkEgress?: boolean;
  allowedTools?: readonly string[];
  maxSteps?: number;
  maxFuel?: number;
  maxTimeoutMs?: number;
  maxMemoryMb?: number;
  allowedCompartments?: readonly string[];
}): DeclarativePolicyIr {
  return buildParentOrchestratorPolicyIrImpl(options);
}

/**
 * Recursively inspects structured output returned by a quarantined `research` worker, rejecting
 * unbounded strings, excessive depth, non-plain objects, and confused-deputy smuggling patterns.
 */
export function detectConfusedDeputySmuggling(
  value: unknown,
  options: { maxStringLength?: number; maxDepth?: number } = {},
  fieldPath = "$",
  depth = 0,
): ConfusedDeputyCheckResult {
  return detectConfusedDeputySmugglingImpl(value, options, fieldPath, depth);
}

/**
 * Executes a quarantined `research` sub-worker inside the `"web_research"` IFC compartment.
 */
export async function runConfinedResearchWorker<TSchema extends z.ZodTypeAny>(
  pool: MissionSubWorkerPool,
  options: ConfinedResearchWorkerOptions<TSchema>,
): Promise<ConfinedResearchWorkerResult<z.infer<TSchema>>> {
  return runConfinedResearchWorkerImpl(pool, options);
}

/**
 * Executes a CoW-confined `build_fix` sub-worker strictly inside an isolated `git worktree` +
 * OS micro-sandbox (`bwrap --unshare-net` on Linux).
 */
export async function runConfinedBuildFixWorker(
  pool: MissionSubWorkerPool,
  options: ConfinedBuildFixWorkerOptions,
): Promise<ConfinedBuildFixWorkerResult> {
  return runConfinedBuildFixWorkerImpl(pool, options);
}

/**
 * Validates that a `ui_verify` staging origin is strictly a loopback HTTP/HTTPS origin
 * (`127.0.0.1`, `[::1]`, or `localhost`).
 */
export function validateLoopbackStagingOrigin(rawOrigin: string): LoopbackOriginCheck {
  return validateLoopbackStagingOriginImpl(rawOrigin);
}

/**
 * Executes a real bounded HTTP probe strictly against a pinned loopback staging origin with
 * `redirect: "error"` and a hard `<= 64 KiB` body read cap.
 */
export async function executeLoopbackStagingProbe(
  rawUrl: string,
  allowedOrigin: string,
  options: { method?: "GET" | "HEAD"; maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<LoopbackStagingProbeResult> {
  return executeLoopbackStagingProbeImpl(rawUrl, allowedOrigin, options);
}

/**
 * Executes a staging-pinned `ui_verify` sub-worker (`allowNetworkEgress: false`, pinned strictly
 * to a loopback `origin` and optional staging `windowPid`).
 */
export async function runConfinedUiVerifyWorker<TResult = unknown>(
  pool: MissionSubWorkerPool,
  options: ConfinedUiVerifyWorkerOptions<TResult>,
): Promise<ConfinedUiVerifyWorkerResult<TResult>> {
  return runConfinedUiVerifyWorkerImpl(pool, options);
}

/**
 * Verifies that every killed OS PID has actually exited (`ESRCH`) within `timeoutMs` (`0` orphans).
 */
export async function verifyZeroOrphanProcesses(
  pids: readonly number[],
  timeoutMs = 500,
): Promise<{ readonly zeroOrphans: boolean; readonly survivingPids: readonly number[] }> {
  return verifyZeroOrphanProcessesImpl(pids, timeoutMs);
}

export {
  assertSubWorkerToolAllowed,
  CONSTRAINED_VRAM_DECODE_TIERS,
  createCleanSubWorkerTaint,
  DEFAULT_MAX_SUBWORKER_QUEUE_SIZE,
  DEFAULT_RESEARCH_MAX_DEPTH,
  DEFAULT_RESEARCH_MAX_STRING_LEN,
  evaluateSubWorkerMonotonicConfinement,
  filterSubWorkerReadOnlyTools,
  HIGH_VRAM_MAX_LOCAL_DECODE_SLOTS,
  isAllowedResearchToolName,
  isSubWorkerToolAllowed,
  LocalDecodeSemaphore,
  mergeSubWorkerTaint,
  SUBWORKER_BUILD_FIX_COMPARTMENT,
  SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST,
  SUBWORKER_KNOWN_MUTATING_TOOLS,
  SUBWORKER_RESEARCH_COMPARTMENT,
  SUBWORKER_RESEARCH_TOOL_ALLOWLIST,
  SUBWORKER_ROLES,
  SUBWORKER_UI_VERIFY_COMPARTMENT,
  SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST,
  SubWorkerAbortedError,
  SubWorkerBudgetExhaustedError,
  SubWorkerConfinementError,
  SubWorkerRunner,
  SubWorkerToolRefusedError,
  toDreamingEligibilityRecord,
  UI_VERIFY_MAX_PROBE_BYTES,
  validateSubWorkerToolName,
};

export type {
  BuildFixApplyResult,
  BuildFixCommandSpec,
  BuildFixCowProposal,
  BuildFixDiscardResult,
  BuildFixFileEdit,
  BuildFixSandboxBackend,
  BuildFixTestReceipt,
  ConfinedBuildFixWorkerOptions,
  ConfinedBuildFixWorkerResult,
  ConfinedResearchWorkerOptions,
  ConfinedResearchWorkerResult,
  ConfinedSubWorkerLedgerEntry,
  ConfinedUiVerifyWorkerOptions,
  ConfinedUiVerifyWorkerResult,
  ConfusedDeputyCheckResult,
  LoopbackOriginCheck,
  LoopbackStagingProbeResult,
  MissionSubWorkerPoolOptions,
  SubWorkerAbortReport,
  SubWorkerContext,
  SubWorkerDecodePolicy,
  SubWorkerDecodePolicyOptions,
  SubWorkerDreamingRecord,
  SubWorkerInferenceRoute,
  SubWorkerPoolMetrics,
  SubWorkerRefusalCode,
  SubWorkerRefusedToolRecord,
  SubWorkerResult,
  SubWorkerRole,
  SubWorkerRunnerOptions,
  SubWorkerSafetyState,
  SubWorkerStatus,
  SubWorkerTaintFlags,
  SubWorkerTaintPropagationEvent,
  SubWorkerTaintState,
  SubWorkerTask,
  SubWorkerToolCallRecord,
  SubWorkerToolHandler,
  SubWorkerToolResult,
  SubWorkerToolValidationResult,
  UiVerifyStagingTarget,
};
