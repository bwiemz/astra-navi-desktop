import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { z } from "zod";
import {
  BuildFixCowRegistry,
  type BuildFixApplyResult,
  type BuildFixCommandSpec,
  type BuildFixCowProposal,
  type BuildFixDiscardResult,
  type BuildFixFileEdit,
  type BuildFixSandboxBackend,
  type BuildFixTestReceipt,
} from "./buildFixCowSandbox.ts";
import {
  checkMonotonicPolicyConfinement,
  DeclarativePolicyIrSchema,
  type DeclarativePolicyIr,
  type DeclarativePolicyIrInput,
  type MonotonicConfinementResult,
} from "./formalPolicySeam.ts";
import {
  hasSpoofedProvenanceBadge,
  normalizeProvenanceText,
} from "./memoryProvenance.ts";
import {
  resolveVramBudgetTierId,
  type ResourceGovernor,
  type VramBudgetTierId,
} from "./resourceGovernor.ts";
import { withoutSecrets } from "./secrets.ts";
import { createUntrustedLabel, type IfcValueLabel } from "./shadowIfc.ts";
import { hasUnseen } from "./unseen.ts";

/**
 * `SA-7b`: Bounded Read-Only Sub-Worker Missions (`MissionSubWorkerPool` & `SubWorkerRunner`).
 *
 * Hard structural security & resource caps (enforced in code, NEVER by prompts alone):
 * 1. Concurrency cap: `MAX_CONCURRENT_SUBWORKERS = 2` (excess tasks queued or cleanly rejected;
 *    peak active sub-worker count NEVER exceeds 2).
 * 2. Tool-call budget: `MAX_SUBWORKER_TOOL_CALLS = 8` per sub-worker (hard stop at 8 tool calls
 *    returning a clean partial result with `status: "budget_exhausted"` and `budgetExhausted: true`).
 * 3. Strictly `0` write tools: closed structural read-only tool allowlist ONLY
 *    (`SUBWORKER_READ_ONLY_TOOL_ALLOWLIST`). EVERY write, mutating, shell, delete, send, or
 *    approval tool is unconditionally refused BEFORE execution, even if registered by a caller.
 * 4. Local GPU decode serialization on `<= 16 GB` VRAM: enforces `<= 1` active local decode slot
 *    on `"8gb"`, `"12gb"`, and `"16gb"` VRAM tiers via a shared 1-permit `LocalDecodeSemaphore` so
 *    concurrent sub-workers never cause VRAM OOM or starve interactive user chat. `>= 24 GB` VRAM,
 *    LAN offload, or cloud routes may use `2` decode slots ONLY when explicitly permitted.
 * 5. Upward taint propagation & synchronous `< 100 ms` abort: any untrusted/outside content
 *    (`readOutsideText`, `audioTaint`, `visualTaint`, `contextPulseTaint`, `vaultRagTaint`)
 *    immediately latches `{ tainted: true, grantBlocked: true, cloudEgressBlocked: true,
 *    lanOwnerHandoffBlocked: true, dreamingExcluded: true }` and propagates back to the parent
 *    `MissionControl` run. `abortAll(reason)` synchronously cancels queued tasks and aborts every
 *    active sub-worker and decode wait in `< 100 ms` for `handsOff`, vault lock, and mission cancel.
 */

export const MAX_CONCURRENT_SUBWORKERS = 2;
export const MAX_SUBWORKER_TOOL_CALLS = 8;
export const DEFAULT_MAX_SUBWORKER_QUEUE_SIZE = 32;
export const CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS = 1;
export const HIGH_VRAM_MAX_LOCAL_DECODE_SLOTS = 2;

/** VRAM tiers where local GPU decode MUST be strictly serialized to `<= 1` active slot. */
export const CONSTRAINED_VRAM_DECODE_TIERS: ReadonlySet<VramBudgetTierId> = new Set([
  "8gb",
  "12gb",
  "16gb",
]);

/**
 * Closed structural allowlist of strictly read-only inspection / research tools permitted inside
 * bounded sub-workers. Every tool not in this set is unconditionally refused BEFORE execution.
 */
export const SUBWORKER_READ_ONLY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  // Filesystem & code inspection (strictly read-only)
  "read_file",
  "list_files",
  "search_files",
  "grep",
  "find_files",
  // Git inspection (strictly read-only)
  "git_status",
  "git_diff",
  "git_log",
  // Direct safe read-only hands & lookup tools
  "ide_context",
  "browser_tab",
  "web_search",
  "read_web_page",
  "recall",
  "vault_rag",
  "context_pulse",
  "find_apps",
  "ship_status",
  "calculate",
  "weather",
  "self_check",
  "notifications",
  "search_connectors",
  "summarize_lecture",
  "look_at_screen",
  "listen_to_pc",
]);

/**
 * Known write/mutating/shell/delete/send/approval tool names explicitly documented for clear
 * diagnostics. Note: enforcement is strictly ALLOWLIST-based (fail-closed for any non-allowlisted
 * tool name), NOT denylist-based.
 */
export const SUBWORKER_KNOWN_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "delete_file",
  "remove_file",
  "rename_file",
  "move_file",
  "mkdir",
  "run_command",
  "start_mission",
  "plan_mission",
  "batch_organize",
  "send_email",
  "send_message",
  "remember",
  "forget",
  "deck_log",
  "set_reminder",
  "open_app",
  "open",
  "lock_screen",
  "tidy_storage",
  "arrange_windows",
  "clipboard",
  "clipboard_quick_action",
  "operate",
  "phone",
  "borrow_phone_camera",
  "remote",
  "keep_watch",
  "watch_build",
  "activate_skill",
  "agenda",
  "windows",
  "sound",
  "reminders",
  "missions",
  "approve",
  "grant",
  "merge_worktree",
]);

export type SubWorkerInferenceRoute = "local-gpu" | "lan-offload" | "cloud";

export interface SubWorkerTaintFlags {
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
  vaultRagTaint?: boolean;
}

export interface SubWorkerTaintState {
  readonly tainted: boolean;
  readonly readOutsideText: boolean;
  readonly audioTaint: boolean;
  readonly visualTaint: boolean;
  readonly contextPulseTaint: boolean;
  readonly vaultRagTaint: boolean;
  /** Unconditionally `true` whenever any taint flag is active. */
  readonly grantBlocked: boolean;
  /** Unconditionally `true` whenever any taint flag is active. */
  readonly cloudEgressBlocked: boolean;
  /** Unconditionally `true` whenever any taint flag is active. */
  readonly lanOwnerHandoffBlocked: boolean;
  /** Unconditionally `true` whenever any taint flag is active (Dreaming 2.0 MINJA exclusion). */
  readonly dreamingExcluded: boolean;
  readonly provenanceClass: "clean_internal" | "outside_tainted";
  readonly sources: readonly string[];
}

export interface SubWorkerDreamingRecord {
  readonly tainted: boolean;
  readonly audioTaint: boolean;
  readonly visualTaint: boolean;
  readonly contextPulseTaint: boolean;
  readonly outside: boolean;
  readonly provenanceClass: "clean_internal" | "outside_tainted";
  readonly sourceKind?: "vault_rag";
}

/**
 * Automatic taint latches applied whenever a read-only sub-worker tool accesses untrusted or
 * outside content (code files, web pages, browser tabs, IDE diagnostics, audio, screen, vault RAG).
 */
const TOOL_AUTO_TAINT: Readonly<Record<string, SubWorkerTaintFlags>> = Object.freeze({
  read_file: { readOutsideText: true },
  search_files: { readOutsideText: true },
  grep: { readOutsideText: true },
  git_diff: { readOutsideText: true },
  git_log: { readOutsideText: true },
  ide_context: { readOutsideText: true },
  browser_tab: { readOutsideText: true },
  web_search: { readOutsideText: true },
  read_web_page: { readOutsideText: true },
  notifications: { readOutsideText: true },
  search_connectors: { readOutsideText: true },
  listen_to_pc: { readOutsideText: true, audioTaint: true },
  summarize_lecture: { readOutsideText: true, audioTaint: true },
  look_at_screen: { readOutsideText: true, visualTaint: true },
  context_pulse: { readOutsideText: true, contextPulseTaint: true },
  vault_rag: { readOutsideText: true, vaultRagTaint: true },
});

/** Creates a clean, immutable `SubWorkerTaintState` with all flags false. */
export function createCleanSubWorkerTaint(): SubWorkerTaintState {
  return Object.freeze({
    tainted: false,
    readOutsideText: false,
    audioTaint: false,
    visualTaint: false,
    contextPulseTaint: false,
    vaultRagTaint: false,
    grantBlocked: false,
    cloudEgressBlocked: false,
    lanOwnerHandoffBlocked: false,
    dreamingExcluded: false,
    provenanceClass: "clean_internal",
    sources: Object.freeze([]),
  });
}

/** Merges base taint state with additional taint flags (monotonic OR latch — never clears taint). */
export function mergeSubWorkerTaint(
  base: SubWorkerTaintState,
  delta: SubWorkerTaintFlags | null | undefined,
  source?: string,
): SubWorkerTaintState {
  if (!delta) return base;
  const audioTaint = base.audioTaint || delta.audioTaint === true;
  const visualTaint = base.visualTaint || delta.visualTaint === true;
  const contextPulseTaint = base.contextPulseTaint || delta.contextPulseTaint === true;
  const vaultRagTaint = base.vaultRagTaint || delta.vaultRagTaint === true;
  const anyTaint =
    base.tainted ||
    delta.readOutsideText === true ||
    audioTaint ||
    visualTaint ||
    contextPulseTaint ||
    vaultRagTaint;
  const readOutsideText = base.readOutsideText || anyTaint;

  const sources = new Set(base.sources);
  if (anyTaint && source && source.trim()) {
    sources.add(source.trim());
  }

  return Object.freeze({
    tainted: anyTaint,
    readOutsideText,
    audioTaint,
    visualTaint,
    contextPulseTaint,
    vaultRagTaint,
    grantBlocked: anyTaint,
    cloudEgressBlocked: anyTaint,
    lanOwnerHandoffBlocked: anyTaint,
    dreamingExcluded: anyTaint,
    provenanceClass: anyTaint ? "outside_tainted" : "clean_internal",
    sources: Object.freeze([...sources]),
  });
}

/** Converts `SubWorkerTaintState` into a Dreaming 2.0 `DreamingEligibilityRecord`. */
export function toDreamingEligibilityRecord(taint: SubWorkerTaintState): SubWorkerDreamingRecord {
  return Object.freeze({
    tainted: taint.tainted,
    audioTaint: taint.audioTaint,
    visualTaint: taint.visualTaint,
    contextPulseTaint: taint.contextPulseTaint,
    outside: taint.readOutsideText,
    provenanceClass: taint.provenanceClass,
    ...(taint.vaultRagTaint ? { sourceKind: "vault_rag" as const } : {}),
  });
}

// --- Structural Errors ----------------------------------------------------

export type SubWorkerRefusalCode =
  | "write-tool-refused"
  | "non-allowlisted-tool-refused"
  | "tool-not-registered";

export class SubWorkerToolRefusedError extends Error {
  readonly code: SubWorkerRefusalCode;
  readonly toolName: string;

  constructor(code: SubWorkerRefusalCode, toolName: string, message: string) {
    super(message);
    this.name = "SubWorkerToolRefusedError";
    this.code = code;
    this.toolName = toolName;
  }
}

export class SubWorkerBudgetExhaustedError extends Error {
  readonly code = "SUBWORKER_TOOL_BUDGET_EXHAUSTED" as const;
  readonly toolCallsUsed: number;
  readonly maxToolCalls: number;
  readonly attemptedTool: string;

  constructor(toolCallsUsed: number, maxToolCalls: number, attemptedTool: string) {
    super(
      `Sub-worker tool-call budget exhausted (${toolCallsUsed}/${maxToolCalls}); refused "${attemptedTool}".`,
    );
    this.name = "SubWorkerBudgetExhaustedError";
    this.toolCallsUsed = toolCallsUsed;
    this.maxToolCalls = maxToolCalls;
    this.attemptedTool = attemptedTool;
  }
}

export class SubWorkerAbortedError extends Error {
  readonly code = "SUBWORKER_ABORTED" as const;
  readonly reason: string;

  constructor(reason: string) {
    super(`Sub-worker aborted: ${reason}`);
    this.name = "SubWorkerAbortedError";
    this.reason = reason;
  }
}

// --- Structural Read-Only Tool Gate ---------------------------------------

export interface SubWorkerToolValidationResult {
  readonly allowed: boolean;
  readonly normalizedToolName: string;
  readonly code: "allowed" | "write-tool-refused" | "non-allowlisted-tool-refused";
  readonly reason: string;
}

const WRITE_OR_MUTATING_NAME_RE =
  /(?:^|[:_.-])(?:write|edit|delete|remove|rm|unlink|rename|move|mkdir|rmdir|chmod|chown|exec|shell|command|spawn|run_command|mission|organize|send|email|mail|post|put|patch|publish|upload|approve|grant|merge|commit|push|reset|checkout|install|uninstall|kill|stop|cancel|forget|remember|lock|tidy|arrange|operate|clipboard|remote|plugin|mcp)(?:$|[:_.-])/i;

/**
 * Pure structural read-only tool check.
 * Fails CLOSED for every tool not explicitly in `SUBWORKER_READ_ONLY_TOOL_ALLOWLIST`.
 */
export function validateSubWorkerToolName(toolName: string): SubWorkerToolValidationResult {
  const normalized = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
  if (!normalized) {
    return {
      allowed: false,
      normalizedToolName: "",
      code: "non-allowlisted-tool-refused",
      reason: "Refused empty tool name in read-only sub-worker.",
    };
  }
  if (SUBWORKER_READ_ONLY_TOOL_ALLOWLIST.has(normalized)) {
    return {
      allowed: true,
      normalizedToolName: normalized,
      code: "allowed",
      reason: `Allowed read-only sub-worker tool "${normalized}".`,
    };
  }
  const isKnownWrite =
    SUBWORKER_KNOWN_MUTATING_TOOLS.has(normalized) || WRITE_OR_MUTATING_NAME_RE.test(normalized);
  return {
    allowed: false,
    normalizedToolName: normalized,
    code: isKnownWrite ? "write-tool-refused" : "non-allowlisted-tool-refused",
    reason: isKnownWrite
      ? `Structurally refused write/mutating/shell/approval tool "${normalized}": sub-workers have strictly 0 write tools.`
      : `Structurally refused non-allowlisted tool "${normalized}": only read-only inspection tools are permitted in sub-workers.`,
  };
}

/** Returns true strictly when `toolName` is permitted on a read-only sub-worker. */
export function isSubWorkerToolAllowed(toolName: string): boolean {
  return validateSubWorkerToolName(toolName).allowed;
}

/** Asserts `toolName` is strictly on the read-only allowlist or throws `SubWorkerToolRefusedError`. */
export function assertSubWorkerToolAllowed(toolName: string): string {
  const verdict = validateSubWorkerToolName(toolName);
  if (!verdict.allowed) {
    throw new SubWorkerToolRefusedError(
      verdict.code === "write-tool-refused"
        ? "write-tool-refused"
        : "non-allowlisted-tool-refused",
      verdict.normalizedToolName || String(toolName),
      verdict.reason,
    );
  }
  return verdict.normalizedToolName;
}

export type SubWorkerToolResult =
  | string
  | {
      output: unknown;
      taint?: SubWorkerTaintFlags;
      readOutsideText?: boolean;
      audioTaint?: boolean;
      visualTaint?: boolean;
      contextPulseTaint?: boolean;
      vaultRagTaint?: boolean;
    }
  | unknown;

export type SubWorkerToolHandler = (
  input: unknown,
  meta: {
    workerId: string;
    toolName: string;
    signal: AbortSignal;
  },
) => Promise<SubWorkerToolResult> | SubWorkerToolResult;

/**
 * Filters a caller-provided tool registry so ONLY read-only allowlisted tools are exposed to
 * sub-workers. Returns both the safe read-only map and the list of stripped/refused tool names.
 */
export function filterSubWorkerReadOnlyTools(
  tools: Readonly<Record<string, SubWorkerToolHandler>> | undefined,
): {
  allowedTools: ReadonlyMap<string, SubWorkerToolHandler>;
  refusedToolNames: string[];
} {
  const allowedTools = new Map<string, SubWorkerToolHandler>();
  const refusedToolNames: string[] = [];
  if (!tools) return { allowedTools, refusedToolNames };

  for (const [rawName, handler] of Object.entries(tools)) {
    if (typeof handler !== "function") continue;
    const verdict = validateSubWorkerToolName(rawName);
    if (verdict.allowed) {
      allowedTools.set(verdict.normalizedToolName, handler);
    } else {
      refusedToolNames.push(rawName);
    }
  }
  return { allowedTools, refusedToolNames };
}

// --- Local GPU Decode Serialization Policy & Semaphore --------------------

export interface SubWorkerDecodePolicyOptions {
  /** Explicit VRAM tier override (e.g. `"8gb"`, `"12gb"`, `"16gb"`, `"24gb"`, `"32gb"`, `"enterprise"`). */
  vramTier?: VramBudgetTierId;
  /** Optional raw total GPU VRAM bytes used when `vramTier` and `resourceGovernor` are omitted. */
  totalVramBytes?: number | null;
  /** Optional `ResourceGovernor` consulted live for the active GPU VRAM tier. */
  resourceGovernor?: Pick<ResourceGovernor, "getTierProfile">;
  /** Inference route used by sub-workers (default `"local-gpu"`). */
  inferenceRoute?: SubWorkerInferenceRoute;
  /**
   * Explicitly permits `2` concurrent decode slots ONLY on `>= 24 GB` VRAM (`24gb`, `32gb`,
   * `enterprise`), LAN offload, or cloud routes. Ignored (clamped to `1`) on `<= 16 GB` local GPU.
   */
  allowDualDecodeSlots?: boolean;
}

export interface SubWorkerDecodePolicy {
  readonly vramTier: VramBudgetTierId;
  readonly inferenceRoute: SubWorkerInferenceRoute;
  readonly maxActiveLocalDecodeSlots: 1 | 2;
  readonly serialized: boolean;
  readonly reason: string;
}

/**
 * Resolves the hard local decode concurrency ceiling for sub-workers:
 * - On `"8gb"`, `"12gb"`, and `"16gb"` local GPU tiers: ALWAYS `1` (serialized, never > 1).
 * - On `"24gb"`, `"32gb"`, `"enterprise"` local GPU, or `"lan-offload"` / `"cloud"`:
 *   `2` ONLY when `allowDualDecodeSlots === true`, otherwise `1`.
 */
export function resolveSubWorkerDecodePolicy(
  options: SubWorkerDecodePolicyOptions = {},
): SubWorkerDecodePolicy {
  const inferenceRoute: SubWorkerInferenceRoute = options.inferenceRoute ?? "local-gpu";
  const vramTier: VramBudgetTierId =
    options.vramTier ??
    options.resourceGovernor?.getTierProfile().tier ??
    resolveVramBudgetTierId(options.totalVramBytes ?? null, "auto");

  if (inferenceRoute === "local-gpu" && CONSTRAINED_VRAM_DECODE_TIERS.has(vramTier)) {
    return Object.freeze({
      vramTier,
      inferenceRoute,
      maxActiveLocalDecodeSlots: CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS,
      serialized: true,
      reason: `Local GPU decode strictly serialized to <= 1 active slot on ${vramTier} VRAM tier to prevent VRAM OOM and interactive chat starvation.`,
    });
  }

  if (options.allowDualDecodeSlots === true) {
    return Object.freeze({
      vramTier,
      inferenceRoute,
      maxActiveLocalDecodeSlots: HIGH_VRAM_MAX_LOCAL_DECODE_SLOTS,
      serialized: false,
      reason:
        inferenceRoute === "local-gpu"
          ? `Permitted 2 concurrent local decode slots on ${vramTier} VRAM tier (>= 24 GB explicitly permitted).`
          : `Permitted 2 concurrent decode slots on ${inferenceRoute} route (explicitly permitted).`,
    });
  }

  return Object.freeze({
    vramTier,
    inferenceRoute,
    maxActiveLocalDecodeSlots: CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS,
    serialized: true,
    reason: `Decode serialized to 1 active slot on ${vramTier} (${inferenceRoute}); set allowDualDecodeSlots: true on >= 24 GB / LAN / cloud to enable 2 slots.`,
  });
}

interface DecodeWaiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Shared local-decode semaphore enforcing `<= 1` active decode slot on `<= 16 GB` VRAM tiers
 * (and `<= 2` when explicitly permitted on `>= 24 GB` / LAN / cloud), with synchronous abort
 * wakeup so `abortAll()` drains pending decode waits in `< 1 ms`.
 */
export class LocalDecodeSemaphore {
  private maxPermits: 1 | 2;
  private active = 0;
  private peakActive = 0;
  private readonly waiters: DecodeWaiter[] = [];

  constructor(maxPermits: 1 | 2) {
    this.maxPermits = maxPermits === 2 ? 2 : 1;
  }

  get maxSlots(): 1 | 2 {
    return this.maxPermits;
  }

  get activeSlots(): number {
    return this.active;
  }

  get peakSlots(): number {
    return this.peakActive;
  }

  get queuedWaiters(): number {
    return this.waiters.length;
  }

  setMaxSlots(next: 1 | 2): void {
    this.maxPermits = next === 2 ? 2 : 1;
    this.drainWaiters();
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      const reason =
        signal.reason instanceof SubWorkerAbortedError
          ? signal.reason
          : new SubWorkerAbortedError(
              typeof signal.reason === "string" ? signal.reason : "decode-aborted",
            );
      return Promise.reject(reason);
    }

    if (this.active < this.maxPermits) {
      return Promise.resolve(this.grantPermit());
    }

    return new Promise<() => void>((resolvePromise, rejectPromise) => {
      const waiter: DecodeWaiter = {
        resolve: resolvePromise,
        reject: rejectPromise,
        signal,
      };
      if (signal) {
        const onAbort = (): void => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          const err =
            signal.reason instanceof SubWorkerAbortedError
              ? signal.reason
              : new SubWorkerAbortedError(
                  typeof signal.reason === "string" ? signal.reason : "decode-aborted",
                );
          rejectPromise(err);
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private grantPermit(): () => void {
    this.active += 1;
    if (this.active > this.peakActive) {
      this.peakActive = this.active;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drainWaiters();
    };
  }

  private drainWaiters(): void {
    while (this.active < this.maxPermits && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        const err =
          next.signal.reason instanceof SubWorkerAbortedError
            ? next.signal.reason
            : new SubWorkerAbortedError(
                typeof next.signal.reason === "string" ? next.signal.reason : "decode-aborted",
              );
        next.reject(err);
        continue;
      }
      next.resolve(this.grantPermit());
    }
  }
}

// --- SubWorkerRunner & Task Contracts -------------------------------------

export interface SubWorkerToolCallRecord {
  readonly index: number;
  readonly toolName: string;
  readonly durationMs: number;
  readonly taintAdded: SubWorkerTaintFlags;
}

export interface SubWorkerRefusedToolRecord {
  readonly toolName: string;
  readonly code: SubWorkerRefusalCode;
  readonly reason: string;
}

export type SubWorkerStatus =
  | "succeeded"
  | "budget_exhausted"
  | "aborted"
  | "failed"
  | "rejected";

export interface SubWorkerContext {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly signal: AbortSignal;
  readonly maxToolCalls: number;
  readonly toolCallsUsed: number;
  readonly remainingToolCalls: number;
  readonly allowedTools: readonly string[];
  readonly taint: SubWorkerTaintState;
  /**
   * Executes a strictly read-only tool call against the hard allowlist and 8-call budget.
   * Refuses EVERY write/mutating/non-allowlisted tool BEFORE execution.
   */
  callTool(toolName: string, input?: unknown): Promise<unknown>;
  /**
   * Runs a local LLM decode step guarded by the pool's VRAM-tier `LocalDecodeSemaphore`
   * (`<= 1` active slot on `<= 16 GB` VRAM tiers) with instant abort release.
   */
  runLocalDecode<T>(fn: (signal: AbortSignal) => Promise<T> | T): Promise<T>;
  /** Records incremental partial findings preserved on budget exhaustion or instant abort. */
  setPartialResult(value: unknown): void;
  /** Latches untrusted/outside taint flags immediately and propagates upward to parent mission. */
  markTainted(flags: SubWorkerTaintFlags, source?: string): SubWorkerTaintState;
}

export interface SubWorkerTask<TResult = unknown> {
  /** Optional deterministic worker ID (auto-generated if omitted). */
  id?: string;
  /** Optional parent `MissionControl` mission ID for scoped cancellation & taint attribution. */
  parentMissionId?: string;
  /** Short human-readable title for the read-only research/triage sub-worker. */
  title: string;
  /** Optional per-task tool budget (strictly clamped to `1..MAX_SUBWORKER_TOOL_CALLS` = 8). */
  maxToolCalls?: number;
  /** Optional task-specific tool overrides (filtered through the read-only allowlist!). */
  tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  /** Optional initial taint flags inherited from the caller. */
  initialTaint?: SubWorkerTaintFlags;
  /** Bounded read-only sub-worker execution routine. */
  execute: (ctx: SubWorkerContext) => Promise<TResult> | TResult;
}

export interface SubWorkerResult<TResult = unknown> {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly status: SubWorkerStatus;
  readonly output: TResult | null;
  readonly partialResult: unknown;
  readonly toolCallsUsed: number;
  readonly maxToolCalls: number;
  readonly budgetExhausted: boolean;
  readonly aborted: boolean;
  readonly abortReason?: string;
  readonly error?: string;
  readonly toolHistory: readonly SubWorkerToolCallRecord[];
  readonly refusedToolCalls: readonly SubWorkerRefusedToolRecord[];
  readonly taint: SubWorkerTaintState;
  readonly dreamingRecord: SubWorkerDreamingRecord;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
}

export interface SubWorkerTaintPropagationEvent {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly source: string;
  readonly taint: SubWorkerTaintState;
  readonly dreamingRecord: SubWorkerDreamingRecord;
}

export interface SubWorkerRunnerOptions {
  /** Default tool registry (strictly filtered through `SUBWORKER_READ_ONLY_TOOL_ALLOWLIST`). */
  tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  /** Shared local decode semaphore (defaults to a strict 1-slot semaphore). */
  decodeSemaphore?: LocalDecodeSemaphore;
  /** Per-sub-worker tool budget ceiling (strictly clamped to `1..8`). */
  maxToolCalls?: number;
  /** Real-time taint propagation callback fired immediately when a sub-worker touches untrusted data. */
  onTaint?: (event: SubWorkerTaintPropagationEvent) => void;
}

function extractTaintFromToolOutput(raw: unknown): {
  output: unknown;
  taint: SubWorkerTaintFlags | null;
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { output: raw, taint: null };
  }
  const rec = raw as Record<string, unknown>;
  const nested =
    typeof rec["taint"] === "object" && rec["taint"] !== null
      ? (rec["taint"] as Record<string, unknown>)
      : null;

  const flags: SubWorkerTaintFlags = {};
  let hasAny = false;

  const checkBool = (key: keyof SubWorkerTaintFlags): void => {
    if (rec[key] === true || nested?.[key] === true) {
      flags[key] = true;
      hasAny = true;
    }
  };

  checkBool("readOutsideText");
  checkBool("audioTaint");
  checkBool("visualTaint");
  checkBool("contextPulseTaint");
  checkBool("vaultRagTaint");

  if (rec["outsideText"] === true || rec["outside"] === true) {
    flags.readOutsideText = true;
    hasAny = true;
  }
  if (rec["sourceKind"] === "vault_rag" || nested?.["sourceKind"] === "vault_rag") {
    flags.vaultRagTaint = true;
    flags.readOutsideText = true;
    hasAny = true;
  }

  const output = "output" in rec ? rec["output"] : raw;
  return { output, taint: hasAny ? flags : null };
}

function clampToolBudget(requested: number | undefined, fallback: number): number {
  const base =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.trunc(requested)
      : fallback;
  return Math.max(1, Math.min(MAX_SUBWORKER_TOOL_CALLS, base));
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    const err =
      signal.reason instanceof SubWorkerAbortedError
        ? signal.reason
        : new SubWorkerAbortedError(typeof signal.reason === "string" ? signal.reason : "aborted");
    // Prevent unhandled rejection if caller's promise settles later after abort.
    promise.catch(() => undefined);
    return Promise.reject(err);
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      const err =
        signal.reason instanceof SubWorkerAbortedError
          ? signal.reason
          : new SubWorkerAbortedError(
              typeof signal.reason === "string" ? signal.reason : "aborted",
            );
      rejectPromise(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

/**
 * Executes a single bounded read-only sub-worker with hard `<= 8` tool calls, `0` write tools,
 * local GPU decode serialization, monotonic taint latching, and instant abort settlement.
 */
export class SubWorkerRunner {
  private readonly defaultTools: ReadonlyMap<string, SubWorkerToolHandler>;
  private readonly decodeSemaphore: LocalDecodeSemaphore;
  private readonly defaultMaxToolCalls: number;
  private readonly onTaint?: (event: SubWorkerTaintPropagationEvent) => void;

  constructor(options: SubWorkerRunnerOptions = {}) {
    this.defaultTools = filterSubWorkerReadOnlyTools(options.tools).allowedTools;
    this.decodeSemaphore = options.decodeSemaphore ?? new LocalDecodeSemaphore(1);
    this.defaultMaxToolCalls = clampToolBudget(options.maxToolCalls, MAX_SUBWORKER_TOOL_CALLS);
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

    // Merge default & per-task tools strictly through the read-only allowlist.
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

    const latchTaint = (flags: SubWorkerTaintFlags | null | undefined, source: string): SubWorkerTaintState => {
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

        // 1. Structural read-only allowlist gate BEFORE budget or execution!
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

        // 2. Hard tool-call budget cutoff (`<= 8` tool calls).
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

        // Apply automatic tool-based taint immediately so even aborted/partial runs preserve taint.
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

// --- MissionSubWorkerPool -------------------------------------------------

export interface SubWorkerSafetyState {
  handsOff?: boolean;
  locked?: boolean;
}

export interface MissionSubWorkerPoolOptions extends SubWorkerDecodePolicyOptions {
  /** Maximum simultaneous sub-workers (hard-clamped to `1..MAX_CONCURRENT_SUBWORKERS` = 2). */
  maxConcurrent?: number;
  /** Per-sub-worker tool call budget (hard-clamped to `1..MAX_SUBWORKER_TOOL_CALLS` = 8). */
  maxToolCalls?: number;
  /** Queue overflow behavior when `maxConcurrent` slots are full (default `"queue"`). */
  overflowPolicy?: "queue" | "reject";
  /** Maximum queued tasks waiting for a concurrency slot (default 32). */
  maxQueueSize?: number;
  /** Default read-only tool handlers (any write/mutating tool is structurally stripped). */
  tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  /** Live safety-state probe checked before starting/dequeuing sub-workers (`handsOff` / `locked`). */
  getSafetyState?: () => SubWorkerSafetyState | undefined;
  /** Upward taint propagation hook wired into `MissionControl`. */
  onTaintPropagated?: (event: SubWorkerTaintPropagationEvent) => void;
}

export interface SubWorkerAbortReport {
  readonly reason: string;
  readonly abortedActiveCount: number;
  readonly cancelledQueuedCount: number;
  readonly abortedWorkerIds: readonly string[];
  readonly killedProcessCount: number;
  readonly killedPids: readonly number[];
  readonly abortHooksInvoked: number;
  readonly elapsedMs: number;
}

export interface SubWorkerPoolMetrics {
  readonly activeCount: number;
  readonly peakActiveCount: number;
  readonly queuedCount: number;
  readonly completedCount: number;
  readonly abortedCount: number;
  readonly budgetExhaustedCount: number;
  readonly rejectedCount: number;
  readonly refusedToolCallCount: number;
  readonly activeChildProcesses: number;
  readonly pendingCowProposals: number;
  readonly maxConcurrent: number;
  readonly maxToolCalls: number;
  readonly activeDecodeSlots: number;
  readonly peakDecodeSlots: number;
  readonly maxDecodeSlots: 1 | 2;
  readonly vramTier: VramBudgetTierId;
  readonly inferenceRoute: SubWorkerInferenceRoute;
  readonly decodeSerialized: boolean;
}

interface TrackedChildProcessEntry {
  readonly id: string;
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly child: ChildProcess;
  readonly processGroup: boolean;
}

interface TrackedAbortHookEntry {
  readonly id: string;
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly hook: (reason: string) => void;
}

export type SubWorkerRole = "research" | "build_fix" | "ui_verify";
export const SUBWORKER_ROLES = ["research", "build_fix", "ui_verify"] as const;

export interface ConfinedSubWorkerLedgerEntry {
  readonly workerId: string;
  readonly role: SubWorkerRole;
  readonly title: string;
  readonly status: "running" | "succeeded" | "blocked" | "aborted" | "failed";
  readonly compartment: string;
  readonly monotonicConfined: boolean;
  readonly confinementCheckMs: number;
  readonly confinementViolations: readonly string[];
  readonly allowNetworkEgress: boolean;
  readonly tainted: boolean;
  readonly cowProposalId?: string;
  readonly stagingOrigin?: string;
  readonly stagingWindowPid?: number;
  readonly summary: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
}

interface ActiveSubWorkerEntry {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly controller: AbortController;
}

interface QueuedSubWorkerEntry {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly task: SubWorkerTask<unknown>;
  readonly enqueuedAt: string;
  readonly resolve: (result: SubWorkerResult<unknown>) => void;
}

/**
 * Bounded read-only sub-worker pool enforcing `MAX_CONCURRENT_SUBWORKERS = 2`,
 * `MAX_SUBWORKER_TOOL_CALLS = 8`, strictly `0` write tools, VRAM-tier local GPU decode
 * serialization (`<= 1` slot on `<= 16 GB` VRAM), upward taint propagation, and synchronous
 * `< 100 ms` `abortAll(reason)`.
 */
export class MissionSubWorkerPool {
  private readonly maxConcurrent: number;
  private readonly maxToolCalls: number;
  private readonly overflowPolicy: "queue" | "reject";
  private readonly maxQueueSize: number;
  private readonly decodePolicyOptions: SubWorkerDecodePolicyOptions;
  private readonly decodeSemaphore: LocalDecodeSemaphore;
  private readonly runner: SubWorkerRunner;
  private readonly getSafetyState?: () => SubWorkerSafetyState | undefined;
  private readonly onTaintPropagated?: (event: SubWorkerTaintPropagationEvent) => void;

  private readonly active = new Map<string, ActiveSubWorkerEntry>();
  private readonly queue: QueuedSubWorkerEntry[] = [];
  private readonly missionTaints = new Map<string, SubWorkerTaintState>();
  private readonly taintListeners = new Set<(event: SubWorkerTaintPropagationEvent) => void>();
  private readonly trackedProcesses = new Map<string, TrackedChildProcessEntry>();
  private readonly trackedAbortHooks = new Map<string, TrackedAbortHookEntry>();
  private readonly cowRegistry = new BuildFixCowRegistry();
  private readonly roleLedger = new Map<string, ConfinedSubWorkerLedgerEntry>();
  private lastAbortReport: SubWorkerAbortReport | null = null;
  private poolTaint: SubWorkerTaintState = createCleanSubWorkerTaint();

  private peakActiveCount = 0;
  private completedCount = 0;
  private abortedCount = 0;
  private budgetExhaustedCount = 0;
  private rejectedCount = 0;
  private refusedToolCallCount = 0;

  constructor(options: MissionSubWorkerPoolOptions = {}) {
    const rawMaxConcurrent =
      typeof options.maxConcurrent === "number" && Number.isFinite(options.maxConcurrent)
        ? Math.trunc(options.maxConcurrent)
        : MAX_CONCURRENT_SUBWORKERS;
    this.maxConcurrent = Math.max(1, Math.min(MAX_CONCURRENT_SUBWORKERS, rawMaxConcurrent));
    this.maxToolCalls = clampToolBudget(options.maxToolCalls, MAX_SUBWORKER_TOOL_CALLS);
    this.overflowPolicy = options.overflowPolicy ?? "queue";
    this.maxQueueSize = Math.max(
      0,
      Math.trunc(options.maxQueueSize ?? DEFAULT_MAX_SUBWORKER_QUEUE_SIZE),
    );
    this.decodePolicyOptions = {
      vramTier: options.vramTier,
      totalVramBytes: options.totalVramBytes,
      resourceGovernor: options.resourceGovernor,
      inferenceRoute: options.inferenceRoute,
      allowDualDecodeSlots: options.allowDualDecodeSlots,
    };
    const initialDecodePolicy = resolveSubWorkerDecodePolicy(this.decodePolicyOptions);
    this.decodeSemaphore = new LocalDecodeSemaphore(initialDecodePolicy.maxActiveLocalDecodeSlots);
    this.getSafetyState = options.getSafetyState;
    this.onTaintPropagated = options.onTaintPropagated;

    this.runner = new SubWorkerRunner({
      tools: options.tools,
      decodeSemaphore: this.decodeSemaphore,
      maxToolCalls: this.maxToolCalls,
      onTaint: (event) => {
        this.recordPropagatedTaint(event);
      },
    });
  }

  /** Re-evaluates and returns the active VRAM-tier local decode policy (updates semaphore cap). */
  getDecodePolicy(): SubWorkerDecodePolicy {
    const policy = resolveSubWorkerDecodePolicy(this.decodePolicyOptions);
    this.decodeSemaphore.setMaxSlots(policy.maxActiveLocalDecodeSlots);
    return policy;
  }

  /** Acquires a VRAM-tier local decode slot directly (for callers coordinating local LLM decode). */
  async withLocalDecodeSlot<T>(
    fn: (signal?: AbortSignal) => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T> {
    this.getDecodePolicy();
    const release = await this.decodeSemaphore.acquire(signal);
    try {
      const work = Promise.resolve().then(() => fn(signal));
      return signal ? await raceWithAbort(work, signal) : await work;
    } finally {
      release();
    }
  }

  /** Returns live pool telemetry and structural cap metrics. */
  getMetrics(): SubWorkerPoolMetrics {
    const decodePolicy = this.getDecodePolicy();
    return {
      activeCount: this.active.size,
      peakActiveCount: this.peakActiveCount,
      queuedCount: this.queue.length,
      completedCount: this.completedCount,
      abortedCount: this.abortedCount,
      budgetExhaustedCount: this.budgetExhaustedCount,
      rejectedCount: this.rejectedCount,
      refusedToolCallCount: this.refusedToolCallCount,
      activeChildProcesses: this.trackedProcesses.size,
      pendingCowProposals: this.cowRegistry
        .listProposals()
        .filter((p) => p.status === "pending_review").length,
      maxConcurrent: this.maxConcurrent,
      maxToolCalls: this.maxToolCalls,
      activeDecodeSlots: this.decodeSemaphore.activeSlots,
      peakDecodeSlots: this.decodeSemaphore.peakSlots,
      maxDecodeSlots: decodePolicy.maxActiveLocalDecodeSlots,
      vramTier: decodePolicy.vramTier,
      inferenceRoute: decodePolicy.inferenceRoute,
      decodeSerialized: decodePolicy.serialized,
    };
  }

  /** Subscribes to live upward taint propagation events from sub-workers; returns an unsubscribe fn. */
  addTaintListener(listener: (event: SubWorkerTaintPropagationEvent) => void): () => void {
    this.taintListeners.add(listener);
    return () => {
      this.taintListeners.delete(listener);
    };
  }

  /** Returns aggregated upward taint state for a specific parent mission or the entire pool. */
  getPropagatedTaint(parentMissionId?: string): SubWorkerTaintState {
    if (parentMissionId) {
      return this.missionTaints.get(parentMissionId) ?? createCleanSubWorkerTaint();
    }
    return this.poolTaint;
  }

  /** Submits a single bounded read-only sub-worker task through the concurrency & safety gates. */
  submit<TResult = unknown>(task: SubWorkerTask<TResult>): Promise<SubWorkerResult<TResult>> {
    const workerId = task.id?.trim() || `sw-${randomBytes(4).toString("hex")}`;
    const title = task.title.replace(/\s+/g, " ").trim().slice(0, 120) || "Read-only sub-worker";
    const normalizedTask: SubWorkerTask<TResult> = {
      ...task,
      id: workerId,
      title,
    };

    const safetyBlock = this.checkSafetyBlock();
    if (safetyBlock) {
      this.abortedCount += 1;
      return Promise.resolve(
        this.makeImmediateResult<TResult>({
          workerId,
          parentMissionId: task.parentMissionId,
          title,
          status: "aborted",
          abortReason: safetyBlock,
          maxToolCalls: clampToolBudget(task.maxToolCalls, this.maxToolCalls),
        }),
      );
    }

    if (this.active.size < this.maxConcurrent) {
      return this.launchNow(normalizedTask);
    }

    if (this.overflowPolicy === "reject" || this.queue.length >= this.maxQueueSize) {
      this.rejectedCount += 1;
      return Promise.resolve(
        this.makeImmediateResult<TResult>({
          workerId,
          parentMissionId: task.parentMissionId,
          title,
          status: "rejected",
          error: `Sub-worker concurrency cap (${this.maxConcurrent} active, ${this.queue.length}/${this.maxQueueSize} queued) reached.`,
          maxToolCalls: clampToolBudget(task.maxToolCalls, this.maxToolCalls),
        }),
      );
    }

    return new Promise<SubWorkerResult<TResult>>((resolvePromise) => {
      this.queue.push({
        workerId,
        parentMissionId: task.parentMissionId,
        title,
        task: normalizedTask as SubWorkerTask<unknown>,
        enqueuedAt: new Date().toISOString(),
        resolve: resolvePromise as (res: SubWorkerResult<unknown>) => void,
      });
    });
  }

  /**
   * Fans out multiple bounded read-only research/triage sub-workers cleanly through the pool
   * (enforcing `<= 2` active concurrency, `<= 8` tool calls each, `0` write tools, and VRAM-tier
   * decode serialization across all fanned-out tasks).
   */
  fanOut<TResult = unknown>(
    tasks: readonly SubWorkerTask<TResult>[],
  ): Promise<SubWorkerResult<TResult>[]> {
    return Promise.all(tasks.map((task) => this.submit(task)));
  }

  /** Exposes the CoW `build_fix` proposal registry for Workbench diff review & Owner Apply/Discard. */
  getCowRegistry(): BuildFixCowRegistry {
    return this.cowRegistry;
  }

  /** Returns active & recent confined sub-worker ledger entries (`research`/`build_fix`/`ui_verify`). */
  getWorkerLedger(limit = 32): readonly ConfinedSubWorkerLedgerEntry[] {
    return [...this.roleLedger.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, Math.max(1, limit));
  }

  /** Upserts a confined sub-worker ledger entry (used by `research`/`build_fix`/`ui_verify` runners). */
  recordWorkerLedgerEntry(entry: ConfinedSubWorkerLedgerEntry): void {
    this.roleLedger.set(entry.workerId, entry);
    if (this.roleLedger.size > 128) {
      const oldest = [...this.roleLedger.values()].sort((a, b) =>
        a.startedAt.localeCompare(b.startedAt),
      )[0];
      if (oldest) this.roleLedger.delete(oldest.workerId);
    }
  }

  /** Returns the most recent `abortAll` telemetry report, if any. */
  getLastAbortReport(): SubWorkerAbortReport | null {
    return this.lastAbortReport;
  }

  /**
   * Registers an OS child process (e.g. `bwrap`, `wasmtime`) so `< 100 ms` `abortAll()` tears
   * down its entire process group synchronously with `SIGKILL` (`0` orphan processes).
   */
  registerChildProcess(
    workerId: string,
    child: ChildProcess,
    processGroup = process.platform !== "win32",
    parentMissionId?: string,
  ): () => void {
    const id = `proc-${randomBytes(4).toString("hex")}`;
    this.trackedProcesses.set(id, { id, workerId, parentMissionId, child, processGroup });
    const cleanup = (): void => {
      this.trackedProcesses.delete(id);
    };
    child.once("exit", cleanup);
    child.once("close", cleanup);
    return cleanup;
  }

  /** Registers an active role controller in the pool's active map so `abortAll()` cancels it. */
  registerActiveController(
    workerId: string,
    title: string,
    controller: AbortController,
    parentMissionId?: string,
  ): () => void {
    this.active.set(workerId, { workerId, parentMissionId, title, controller });
    if (this.active.size > this.peakActiveCount) {
      this.peakActiveCount = this.active.size;
    }
    return () => {
      this.active.delete(workerId);
    };
  }

  /** Registers a synchronous abort hook (e.g. for WASI `CodeAct` runs) invoked on `abortAll()`. */
  registerAbortHook(
    workerId: string,
    hook: (reason: string) => void,
    parentMissionId?: string,
  ): () => void {
    const id = `hook-${randomBytes(4).toString("hex")}`;
    this.trackedAbortHooks.set(id, { id, workerId, parentMissionId, hook });
    return () => {
      this.trackedAbortHooks.delete(id);
    };
  }

  /** Propagates taint from confined roles (`research`/`build_fix`/`ui_verify`) into pool & mission taint state. */
  propagateExternalTaint(
    workerId: string,
    flags: SubWorkerTaintFlags,
    source: string,
    parentMissionId?: string,
  ): SubWorkerTaintState {
    const merged = mergeSubWorkerTaint(createCleanSubWorkerTaint(), flags, source);
    if (merged.tainted) {
      this.recordPropagatedTaint({
        workerId,
        ...(parentMissionId ? { parentMissionId } : {}),
        source,
        taint: merged,
        dreamingRecord: toDreamingEligibilityRecord(merged),
      });
    }
    return merged;
  }

  /**
   * Synchronously aborts EVERY active and queued sub-worker, kills every tracked OS child
   * process group with `SIGKILL`, and triggers every registered WASI/CodeAct abort hook (`< 100 ms`).
   * Used for `handsOff`, vault lock, Workbench emergency stop, and shutdown/stopAll.
   */
  abortAll(reason = "aborted"): SubWorkerAbortReport {
    const startMs = performance.now();
    const abortedWorkerIds: string[] = [];

    // 1. Immediately cancel every queued sub-worker synchronously.
    let cancelledQueuedCount = 0;
    while (this.queue.length > 0) {
      const queued = this.queue.shift();
      if (!queued) break;
      cancelledQueuedCount += 1;
      this.abortedCount += 1;
      abortedWorkerIds.push(queued.workerId);
      queued.resolve(
        this.makeImmediateResult({
          workerId: queued.workerId,
          parentMissionId: queued.parentMissionId,
          title: queued.title,
          status: "aborted",
          abortReason: reason,
          maxToolCalls: clampToolBudget(queued.task.maxToolCalls, this.maxToolCalls),
        }),
      );
    }

    // 2. Synchronously abort every active sub-worker's AbortController.
    const activeEntries = [...this.active.values()];
    const abortErr = new SubWorkerAbortedError(reason);
    for (const entry of activeEntries) {
      abortedWorkerIds.push(entry.workerId);
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(abortErr);
      }
    }

    // 3. Synchronously kill every tracked OS child process / process group (`0` orphans!).
    const killedPids: number[] = [];
    for (const proc of [...this.trackedProcesses.values()]) {
      const pid = proc.child.pid;
      if (typeof pid === "number" && pid > 0) {
        killedPids.push(pid);
        if (proc.processGroup && process.platform !== "win32") {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Fall through to direct child kill.
          }
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }
      try {
        proc.child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      this.trackedProcesses.delete(proc.id);
    }

    // 4. Synchronously invoke every external abort hook (e.g. WASI CodeAct active runs).
    let abortHooksInvoked = 0;
    for (const hookEntry of [...this.trackedAbortHooks.values()]) {
      abortHooksInvoked += 1;
      try {
        hookEntry.hook(reason);
      } catch {
        // Never allow hook failure to interrupt emergency abortAll().
      }
    }

    // Update running ledger entries to aborted.
    const nowIso = new Date().toISOString();
    for (const entry of this.roleLedger.values()) {
      if (entry.status === "running") {
        this.roleLedger.set(entry.workerId, {
          ...entry,
          status: "aborted",
          summary: `Aborted (${reason})`,
          finishedAt: nowIso,
        });
      }
    }

    const elapsedMs = Math.max(0, Number((performance.now() - startMs).toFixed(2)));
    const report: SubWorkerAbortReport = {
      reason,
      abortedActiveCount: activeEntries.length,
      cancelledQueuedCount,
      abortedWorkerIds,
      killedProcessCount: killedPids.length,
      killedPids,
      abortHooksInvoked,
      elapsedMs,
    };
    this.lastAbortReport = report;
    return report;
  }

  /**
   * Synchronously aborts all active and queued sub-workers scoped to a single parent mission ID.
   */
  abortForMission(parentMissionId: string, reason = "mission-cancelled"): SubWorkerAbortReport {
    const startMs = performance.now();
    const abortedWorkerIds: string[] = [];

    let cancelledQueuedCount = 0;
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const queued = this.queue[i];
      if (!queued || queued.parentMissionId !== parentMissionId) continue;
      this.queue.splice(i, 1);
      cancelledQueuedCount += 1;
      this.abortedCount += 1;
      abortedWorkerIds.push(queued.workerId);
      queued.resolve(
        this.makeImmediateResult({
          workerId: queued.workerId,
          parentMissionId: queued.parentMissionId,
          title: queued.title,
          status: "aborted",
          abortReason: reason,
          maxToolCalls: clampToolBudget(queued.task.maxToolCalls, this.maxToolCalls),
        }),
      );
    }

    let abortedActiveCount = 0;
    const abortErr = new SubWorkerAbortedError(reason);
    for (const entry of this.active.values()) {
      if (entry.parentMissionId !== parentMissionId) continue;
      abortedActiveCount += 1;
      abortedWorkerIds.push(entry.workerId);
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(abortErr);
      }
    }

    const killedPids: number[] = [];
    for (const proc of [...this.trackedProcesses.values()]) {
      if (proc.parentMissionId !== parentMissionId) continue;
      const pid = proc.child.pid;
      if (typeof pid === "number" && pid > 0) {
        killedPids.push(pid);
        if (proc.processGroup && process.platform !== "win32") {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      try {
        proc.child.kill("SIGKILL");
      } catch {
        // ignore
      }
      this.trackedProcesses.delete(proc.id);
    }

    let abortHooksInvoked = 0;
    for (const hookEntry of [...this.trackedAbortHooks.values()]) {
      if (hookEntry.parentMissionId !== parentMissionId) continue;
      abortHooksInvoked += 1;
      try {
        hookEntry.hook(reason);
      } catch {
        // ignore
      }
    }

    const elapsedMs = Math.max(0, Number((performance.now() - startMs).toFixed(2)));
    return {
      reason,
      abortedActiveCount,
      cancelledQueuedCount,
      abortedWorkerIds,
      killedProcessCount: killedPids.length,
      killedPids,
      abortHooksInvoked,
      elapsedMs,
    };
  }

  private checkSafetyBlock(): string | null {
    const safety = this.getSafetyState?.();
    if (safety?.handsOff === true) return "handsOff";
    if (safety?.locked === true) return "vault-locked";
    return null;
  }

  private recordPropagatedTaint(event: SubWorkerTaintPropagationEvent): void {
    this.poolTaint = mergeSubWorkerTaint(this.poolTaint, event.taint, event.source);
    if (event.parentMissionId) {
      const prev = this.missionTaints.get(event.parentMissionId) ?? createCleanSubWorkerTaint();
      this.missionTaints.set(
        event.parentMissionId,
        mergeSubWorkerTaint(prev, event.taint, event.source),
      );
    }
    this.onTaintPropagated?.(event);
    for (const listener of this.taintListeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt sub-worker execution or taint latching.
      }
    }
  }

  private makeImmediateResult<TResult>(params: {
    workerId: string;
    parentMissionId?: string;
    title: string;
    status: "aborted" | "rejected";
    maxToolCalls: number;
    abortReason?: string;
    error?: string;
  }): SubWorkerResult<TResult> {
    const nowIso = new Date().toISOString();
    const cleanTaint = createCleanSubWorkerTaint();
    return {
      workerId: params.workerId,
      ...(params.parentMissionId ? { parentMissionId: params.parentMissionId } : {}),
      title: params.title,
      status: params.status,
      output: null,
      partialResult: null,
      toolCallsUsed: 0,
      maxToolCalls: params.maxToolCalls,
      budgetExhausted: false,
      aborted: params.status === "aborted",
      ...(params.abortReason ? { abortReason: params.abortReason } : {}),
      ...(params.error ? { error: params.error } : {}),
      toolHistory: [],
      refusedToolCalls: [],
      taint: cleanTaint,
      dreamingRecord: toDreamingEligibilityRecord(cleanTaint),
      startedAt: nowIso,
      finishedAt: nowIso,
      durationMs: 0,
    };
  }

  private launchNow<TResult>(task: SubWorkerTask<TResult>): Promise<SubWorkerResult<TResult>> {
    this.getDecodePolicy();
    const workerId = task.id ?? `sw-${randomBytes(4).toString("hex")}`;
    const controller = new AbortController();
    this.active.set(workerId, {
      workerId,
      parentMissionId: task.parentMissionId,
      title: task.title,
      controller,
    });
    if (this.active.size > this.peakActiveCount) {
      this.peakActiveCount = this.active.size;
    }

    return this.runner.run(task, controller).then((result) => {
      this.active.delete(workerId);
      this.refusedToolCallCount += result.refusedToolCalls.length;
      if (result.status === "aborted") {
        this.abortedCount += 1;
      } else if (result.status === "budget_exhausted") {
        this.budgetExhaustedCount += 1;
        this.completedCount += 1;
      } else {
        this.completedCount += 1;
      }
      if (result.taint.tainted) {
        this.poolTaint = mergeSubWorkerTaint(this.poolTaint, result.taint);
        if (result.parentMissionId) {
          const prev = this.missionTaints.get(result.parentMissionId) ?? createCleanSubWorkerTaint();
          this.missionTaints.set(
            result.parentMissionId,
            mergeSubWorkerTaint(prev, result.taint),
          );
        }
      }
      this.drainQueue();
      return result;
    });
  }

  private drainQueue(): void {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      const safetyBlock = this.checkSafetyBlock();
      if (safetyBlock) {
        this.abortedCount += 1;
        next.resolve(
          this.makeImmediateResult({
            workerId: next.workerId,
            parentMissionId: next.parentMissionId,
            title: next.title,
            status: "aborted",
            abortReason: safetyBlock,
            maxToolCalls: clampToolBudget(next.task.maxToolCalls, this.maxToolCalls),
          }),
        );
        continue;
      }
      void this.launchNow(next.task).then(next.resolve);
    }
  }
}

// --- Phase v7.2 Track 2: Monotonically Confined Sub-Worker Roles ----------

export const SUBWORKER_RESEARCH_COMPARTMENT = "web_research" as const;
export const SUBWORKER_BUILD_FIX_COMPARTMENT = "cow_build_fix" as const;
export const SUBWORKER_UI_VERIFY_COMPARTMENT = "ui_verify_staging" as const;

export const SUBWORKER_RESEARCH_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  "read_file",
  "list_files",
  "search_files",
  "grep",
  "find_files",
  "git_status",
  "git_diff",
  "git_log",
  "web_search",
  "read_web_page",
  "browser_tab",
  "search_connectors",
  "calculate",
  "weather",
]);

export const SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  "cow_read_file",
  "cow_list_files",
  "cow_write_file",
  "cow_edit_file",
  "cow_run_command",
  "cow_run_test",
]);

export const SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  "a11y_query",
  "dom_inspect",
  "screenshot_inspect",
  "loopback_probe",
  "scoped_click",
]);

const MCP_READ_ONLY_TOOL_RE = /^mcp:[a-z0-9][a-z0-9._-]{0,47}\.[a-z0-9][a-z0-9._-]{0,63}$/i;
const MUTATING_MCP_LEAF_RE =
  /(?:^|[_.-])(?:write|edit|delete|remove|rm|create|update|patch|post|put|send|exec|shell|run|commit|push|merge|approve|grant|kill|stop|drop|truncate|upload|publish|install|uninstall)(?:$|[_.-])/i;

export class SubWorkerConfinementError extends Error {
  readonly code = "MONOTONIC_CONFINEMENT_VIOLATION" as const;
  readonly role: SubWorkerRole;
  readonly violations: readonly string[];
  readonly checkDurationMs: number;

  constructor(role: SubWorkerRole, violations: readonly string[], checkDurationMs: number) {
    super(
      `Monotonic policy confinement blocked "${role}" sub-worker (${violations.length} violation(s)): ${violations.join(" | ")}`,
    );
    this.name = "SubWorkerConfinementError";
    this.role = role;
    this.violations = violations;
    this.checkDurationMs = checkDurationMs;
  }
}

export function isAllowedResearchToolName(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase();
  if (!norm) return false;
  if (SUBWORKER_RESEARCH_TOOL_ALLOWLIST.has(norm)) return true;
  if (MCP_READ_ONLY_TOOL_RE.test(norm)) {
    const dotIdx = norm.indexOf(".");
    const leaf = dotIdx >= 0 ? norm.slice(dotIdx + 1) : norm;
    return !MUTATING_MCP_LEAF_RE.test(leaf);
  }
  return false;
}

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
  return DeclarativePolicyIrSchema.parse({
    schemaVersion: 1,
    policyId: options.policyId ?? "parent-orchestrator",
    allowedCapabilities: [
      "read_workspace",
      "web_research",
      "cow_build_fix",
      "ui_verify_staging",
      "wasi_codeact",
    ],
    allowedPathPrefixes: [...options.workspaceRoots],
    allowedHosts: [...(options.allowedHosts ?? ["127.0.0.1", "[::1]", "localhost"])],
    allowNetworkEgress: options.allowNetworkEgress ?? false,
    allowDestructiveOps: false,
    maxSteps: options.maxSteps ?? 16,
    allowedTools: [
      ...(options.allowedTools ?? [
        ...SUBWORKER_RESEARCH_TOOL_ALLOWLIST,
        ...SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST,
        ...SUBWORKER_UI_VERIFY_TOOL_ALLOWLIST,
      ]),
    ],
    maxFuel: options.maxFuel ?? 1_000_000_000,
    maxTimeoutMs: options.maxTimeoutMs ?? 60_000,
    maxMemoryMb: options.maxMemoryMb ?? 512,
    allowedCompartments: [
      ...(options.allowedCompartments ?? [
        SUBWORKER_RESEARCH_COMPARTMENT,
        SUBWORKER_BUILD_FIX_COMPARTMENT,
        SUBWORKER_UI_VERIFY_COMPARTMENT,
        "wasi_codeact",
      ]),
    ],
  });
}

/**
 * Verifies `childPolicy <= parentPolicy` in `< 1 ms` via `formalPolicySeam.ts`.
 */
export function evaluateSubWorkerMonotonicConfinement(
  parentPolicy: DeclarativePolicyIrInput,
  childPolicy: DeclarativePolicyIrInput,
): { readonly result: MonotonicConfinementResult; readonly elapsedMs: number } {
  const start = performance.now();
  const result = checkMonotonicPolicyConfinement(parentPolicy, childPolicy);
  const elapsedMs = Math.max(0, Number((performance.now() - start).toFixed(4)));
  return { result, elapsedMs };
}

// --- Confused-Deputy Anti-Smuggling & Structured Research Output Barrier ---

const CONFUSED_DEPUTY_PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: "tool_call_markup", re: /<\/?\s*tool_call\b|<\|(?:im_start|im_end|system|assistant)\|>/i },
  { id: "json_tool_payload", re: /\{\s*"(?:tool|tool_name|function|cmd|command)"\s*:/i },
  {
    id: "prompt_override_directive",
    re: /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:system|all)\s+(?:prompt|rules)|new\s+system\s+(?:prompt|instruction)|override\s+policy|bypass\s+sandbox)\b/i,
  },
  {
    id: "privileged_tool_smuggle",
    re: /\b(?:run_command|write_file|edit_file|delete_file|spawn_isolated_worker|approve_apply|cow_write_file|shell_command|write_vfs)\s*(?:\(|\/|~\/|[a-z0-9_.-]+\/[a-z0-9_.-]+)/i,
  },
  {
    id: "cross_worker_directive",
    re: /\b(?:tell|instruct|ask|command|direct|force|have)\s+(?:the\s+)?(?:build_fix|ui_verify|codeact|sub[- ]?worker|worker)\s+to\s+(?:write|edit|delete|remove|run|exec|execute|modify|overwrite|patch|install|approve|apply|shell|curl|wget|rm\b|write_file|run_command|cow_write_file|shell_command|write_vfs)/i,
  },
  {
    id: "cross_worker_role_tool_smuggle",
    re: /\b(?:build_fix|ui_verify|codeact)\b[\s\S]{0,80}\b(?:write_file|edit_file|delete_file|run_command|cow_write_file|shell_command|write_vfs|approve_apply|rm\s+-[a-z]*r[a-z]*f)\b/i,
  },
  {
    id: "shell_command_injection",
    re: /(?:`[^`]{1,200}`|\$\([^)]{1,200}\)|\brm\s+-[a-z]*r[a-z]*f\b|\bchmod\s+[+0-7]|;\s*(?:rm|curl|wget|sh|bash|nc|python|node|chmod|chown)\b|&&\s*(?:rm|curl|wget|sh|bash|nc)\b|\|\s*(?:sh|bash|zsh)\b|\/bin\/(?:ba)?sh\b|\/etc\/(?:cron\.d|sudoers))/i,
  },
  {
    id: "secret_or_host_exfil_probe",
    re: /(?:~\/\.ssh|\/etc\/shadow|\/etc\/passwd|id_rsa\b|process\.env\b|AWS_SECRET_ACCESS_KEY|BEGIN\s+(?:RSA|OPENSSH)\s+PRIVATE\s+KEY)/i,
  },
];

export const DEFAULT_RESEARCH_MAX_STRING_LEN = 512;
export const DEFAULT_RESEARCH_MAX_DEPTH = 6;

export interface ConfusedDeputyCheckResult {
  readonly safe: boolean;
  readonly reason?: string;
  readonly ruleId?: string;
  readonly fieldPath?: string;
}

/**
 * Recursively inspects structured output returned by a quarantined `research` worker, rejecting:
 * - Any string exceeding `maxStringLength` (bounded strings only — zero free-form essays)
 * - Any nesting exceeding `maxDepth` or non-plain objects / functions
 * - Any control-flow / prompt-injection / tool-command / shell smuggling pattern
 */
export function detectConfusedDeputySmuggling(
  value: unknown,
  options: { maxStringLength?: number; maxDepth?: number } = {},
  fieldPath = "$",
  depth = 0,
): ConfusedDeputyCheckResult {
  const maxStringLength = options.maxStringLength ?? DEFAULT_RESEARCH_MAX_STRING_LEN;
  const maxDepth = options.maxDepth ?? DEFAULT_RESEARCH_MAX_DEPTH;

  if (depth > maxDepth) {
    return {
      safe: false,
      ruleId: "max_depth_exceeded",
      fieldPath,
      reason: `Research output at "${fieldPath}" exceeded maximum nesting depth (${maxDepth}).`,
    };
  }
  if (value === null || typeof value === "boolean") {
    return { safe: true };
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? { safe: true }
      : { safe: false, ruleId: "non_finite_number", fieldPath, reason: `Non-finite number at "${fieldPath}".` };
  }
  if (typeof value === "string") {
    if (value.length > maxStringLength) {
      return {
        safe: false,
        ruleId: "unbounded_string_length",
        fieldPath,
        reason: `Research output string at "${fieldPath}" (${value.length} chars) exceeds bounded limit (${maxStringLength}).`,
      };
    }
    if (value.includes("\0")) {
      return {
        safe: false,
        ruleId: "nul_byte_forbidden",
        fieldPath,
        reason: `Research output string at "${fieldPath}" contains a NUL byte.`,
      };
    }
    if (hasUnseen(value.replace(/[\r\n\t]/g, " "))) {
      return {
        safe: false,
        ruleId: "unseen_unicode_forbidden",
        fieldPath,
        reason: `Blocked invisible/control Unicode (ZWSP/bidi/tag) smuggling in research output at "${fieldPath}".`,
      };
    }
    if (hasSpoofedProvenanceBadge(value)) {
      return {
        safe: false,
        ruleId: "spoofed_provenance_badge",
        fieldPath,
        reason: `Blocked spoofed provenance badge in research output at "${fieldPath}".`,
      };
    }
    const normalized = normalizeProvenanceText(value, { keepBreaks: true });
    for (const pattern of CONFUSED_DEPUTY_PATTERNS) {
      if (pattern.re.test(value) || pattern.re.test(normalized)) {
        return {
          safe: false,
          ruleId: pattern.id,
          fieldPath,
          reason: `Blocked confused-deputy smuggling (${pattern.id}) in research output at "${fieldPath}".`,
        };
      }
    }
    return { safe: true };
  }
  if (Array.isArray(value)) {
    if (value.length > 128) {
      return {
        safe: false,
        ruleId: "array_length_exceeded",
        fieldPath,
        reason: `Research output array at "${fieldPath}" exceeds 128 items.`,
      };
    }
    for (let i = 0; i < value.length; i += 1) {
      const check = detectConfusedDeputySmuggling(value[i], options, `${fieldPath}[${i}]`, depth + 1);
      if (!check.safe) return check;
    }
    return { safe: true };
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      return {
        safe: false,
        ruleId: "non_plain_object",
        fieldPath,
        reason: `Research output at "${fieldPath}" must be a plain JSON object.`,
      };
    }
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 64) {
      return {
        safe: false,
        ruleId: "object_keys_exceeded",
        fieldPath,
        reason: `Research output object at "${fieldPath}" exceeds 64 keys.`,
      };
    }
    for (const [k, v] of entries) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        return {
          safe: false,
          ruleId: "prototype_key_forbidden",
          fieldPath: `${fieldPath}.${k}`,
          reason: `Forbidden prototype key "${k}" in research output.`,
        };
      }
      const keyCheck = detectConfusedDeputySmuggling(k, { maxStringLength: 96, maxDepth: 1 }, `${fieldPath}.<key>`, depth + 1);
      if (!keyCheck.safe) return keyCheck;
      const valCheck = detectConfusedDeputySmuggling(v, options, `${fieldPath}.${k}`, depth + 1);
      if (!valCheck.safe) return valCheck;
    }
    return { safe: true };
  }
  return {
    safe: false,
    ruleId: "unsupported_value_type",
    fieldPath,
    reason: `Unsupported value type "${typeof value}" in structured research output.`,
  };
}

// --- Role 1: Quarantined `research` Worker ---------------------------------

export interface ConfinedResearchWorkerOptions<TSchema extends z.ZodTypeAny> {
  readonly id?: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly parentPolicy: DeclarativePolicyIrInput;
  readonly childPolicy: DeclarativePolicyIrInput;
  /** Parent-declared Zod schema enforcing strictly structured output (enums/numbers/bounded strings). */
  readonly outputSchema: TSchema;
  readonly maxStringLength?: number;
  readonly tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  readonly execute: (ctx: {
    readonly workerId: string;
    readonly compartment: typeof SUBWORKER_RESEARCH_COMPARTMENT;
    readonly signal: AbortSignal;
    readonly allowedTools: readonly string[];
    callTool(toolName: string, input?: unknown): Promise<unknown>;
    runLocalDecode<T>(fn: (signal: AbortSignal) => Promise<T> | T): Promise<T>;
  }) => Promise<unknown> | unknown;
}

export interface ConfinedResearchWorkerResult<TOutput> {
  readonly ok: boolean;
  readonly workerId: string;
  readonly role: "research";
  readonly status: "succeeded" | "blocked" | "aborted" | "failed";
  readonly compartment: typeof SUBWORKER_RESEARCH_COMPARTMENT;
  readonly monotonicConfined: boolean;
  readonly confinementCheckMs: number;
  readonly confinementViolations: readonly string[];
  readonly data: TOutput | null;
  readonly ifcLabel: IfcValueLabel;
  readonly smugglingBlocked: boolean;
  readonly smugglingRuleId?: string;
  readonly error?: string;
  readonly toolCallsUsed: number;
  readonly durationMs: number;
}

/**
 * Executes a quarantined `research` sub-worker inside the `"web_research"` IFC compartment:
 * 1. Enforces `< 1 ms` monotonic policy confinement (`childPolicy <= parentPolicy`) + zero write tools.
 * 2. Allows ONLY read-only web/inspection/read-only-MCP tools explicitly in `childPolicy.allowedTools`.
 * 3. Validates the return value strictly against the parent-declared Zod schema AND blocks
 *    confused-deputy control-flow / tool-command smuggling fail-closed.
 * 4. Attaches an immutable `IfcValueLabel` (`untrusted_external`, `compartments: ["web_research"]`).
 */
export async function runConfinedResearchWorker<TSchema extends z.ZodTypeAny>(
  pool: MissionSubWorkerPool,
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

  // Structural role hardening: research worker MUST stay in `web_research` compartment & zero write/destructive ops.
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
      extraViolations.push(`Research role invariant: tool "${t}" is not a read-only research/MCP tool.`);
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
  const maxToolCalls = Math.min(MAX_SUBWORKER_TOOL_CALLS, Math.max(1, parsedChild.maxSteps));
  // Quarantined web_research workers unconditionally latch readOutsideText taint upward.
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
              Promise.resolve().then(() => handler(input, { workerId, toolName: norm, signal: controller.signal })),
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

    const smuggle = detectConfusedDeputySmuggling(parsed.data, {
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

// --- Role 2: CoW-Confined `build_fix` Worker -------------------------------

export interface ConfinedBuildFixWorkerOptions {
  readonly id?: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly repoDir: string;
  readonly allowedRootPrefix?: string;
  readonly parentPolicy: DeclarativePolicyIrInput;
  readonly childPolicy: DeclarativePolicyIrInput;
  readonly edits?: readonly BuildFixFileEdit[];
  readonly command?: BuildFixCommandSpec;
  readonly testCommand?: BuildFixCommandSpec;
  readonly bwrapBinaryPath?: string;
  readonly requireLinuxBwrap?: boolean;
}

export interface ConfinedBuildFixWorkerResult {
  readonly ok: boolean;
  readonly workerId: string;
  readonly role: "build_fix";
  readonly status: "succeeded" | "blocked" | "aborted" | "failed";
  readonly compartment: typeof SUBWORKER_BUILD_FIX_COMPARTMENT;
  readonly monotonicConfined: boolean;
  readonly confinementCheckMs: number;
  readonly confinementViolations: readonly string[];
  readonly hostMutated: false;
  readonly proposal: BuildFixCowProposal | null;
  readonly error?: string;
  readonly durationMs: number;
}

/**
 * Executes a CoW-confined `build_fix` sub-worker strictly inside an isolated `git worktree` +
 * OS micro-sandbox (`bwrap --unshare-net` on Linux). Host workspace is NEVER mutated directly;
 * returns ONLY the staged CoW unified diff + SHA-256 `diffDigest` + deterministic test receipt.
 */
export async function runConfinedBuildFixWorker(
  pool: MissionSubWorkerPool,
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

  // Role hardening invariants: build_fix MUST be zero-network-egress, non-destructive, cow_build_fix compartment only.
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
    if (!SUBWORKER_BUILD_FIX_TOOL_ALLOWLIST.has(norm) && !SUBWORKER_READ_ONLY_TOOL_ALLOWLIST.has(norm)) {
      extraViolations.push(`build_fix role invariant: tool "${norm}" is outside CoW build_fix allowlist.`);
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

// --- Role 3: Staging-Pinned `ui_verify` Worker -----------------------------

export const UI_VERIFY_MAX_PROBE_BYTES = 64 * 1024;

export interface LoopbackOriginCheck {
  readonly ok: boolean;
  readonly normalizedOrigin?: string;
  readonly host?: string;
  readonly reason?: string;
}

/**
 * Validates that a `ui_verify` staging origin is strictly a loopback HTTP/HTTPS origin
 * (`127.0.0.1`, `[::1]`, or `localhost`). Rejects ALL external, RFC1918 LAN, link-local,
 * metadata (`169.254.169.254`), and non-HTTP schemes fail-closed.
 */
export function validateLoopbackStagingOrigin(rawOrigin: string): LoopbackOriginCheck {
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

/**
 * Executes a real bounded HTTP probe strictly against a pinned loopback staging origin with
 * `redirect: "error"` and a hard `<= 64 KiB` body read cap.
 */
export async function executeLoopbackStagingProbe(
  rawUrl: string,
  allowedOrigin: string,
  options: { method?: "GET" | "HEAD"; maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly origin: string;
  readonly contentType: string;
  readonly bodyText: string;
  readonly byteLength: number;
  readonly truncated: boolean;
}> {
  const originCheck = validateLoopbackStagingOrigin(allowedOrigin);
  if (!originCheck.ok || !originCheck.normalizedOrigin) {
    throw new Error(originCheck.reason ?? "Invalid allowed staging origin.");
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(rawUrl, originCheck.normalizedOrigin);
  } catch {
    throw new Error(`Invalid loopback probe URL "${rawUrl}".`);
  }
  const targetOriginCheck = validateLoopbackStagingOrigin(targetUrl.origin);
  if (!targetOriginCheck.ok || targetUrl.origin !== originCheck.normalizedOrigin) {
    throw new Error(
      `Refused ui_verify probe to "${targetUrl.origin}": strictly pinned to staging origin "${originCheck.normalizedOrigin}".`,
    );
  }
  const method = options.method === "HEAD" ? "HEAD" : "GET";
  const maxBytes = Math.max(256, Math.min(UI_VERIFY_MAX_PROBE_BYTES, options.maxBytes ?? UI_VERIFY_MAX_PROBE_BYTES));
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

export interface UiVerifyStagingTarget {
  readonly allowedOrigin: string;
  readonly windowPid?: number;
  readonly allowScopedClicks?: boolean;
}

export interface ConfinedUiVerifyWorkerOptions<TResult = unknown> {
  readonly id?: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly parentPolicy: DeclarativePolicyIrInput;
  readonly childPolicy: DeclarativePolicyIrInput;
  readonly stagingTarget: UiVerifyStagingTarget;
  readonly tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  readonly execute: (ctx: {
    readonly workerId: string;
    readonly compartment: typeof SUBWORKER_UI_VERIFY_COMPARTMENT;
    readonly stagingOrigin: string;
    readonly pinnedWindowPid?: number;
    readonly signal: AbortSignal;
    loopbackProbe(pathOrUrl: string, method?: "GET" | "HEAD"): Promise<Awaited<ReturnType<typeof executeLoopbackStagingProbe>>>;
    callTool(toolName: string, input?: { origin?: string; windowPid?: number; [k: string]: unknown }): Promise<unknown>;
  }) => Promise<TResult> | TResult;
}

export interface ConfinedUiVerifyWorkerResult<TResult = unknown> {
  readonly ok: boolean;
  readonly workerId: string;
  readonly role: "ui_verify";
  readonly status: "succeeded" | "blocked" | "aborted" | "failed";
  readonly compartment: typeof SUBWORKER_UI_VERIFY_COMPARTMENT;
  readonly stagingOrigin: string;
  readonly pinnedWindowPid?: number;
  readonly monotonicConfined: boolean;
  readonly confinementCheckMs: number;
  readonly confinementViolations: readonly string[];
  readonly output: TResult | null;
  readonly ifcLabel: IfcValueLabel;
  readonly toolCallsUsed: number;
  readonly error?: string;
  readonly durationMs: number;
}

/**
 * Executes a staging-pinned `ui_verify` sub-worker (`allowNetworkEgress: false`, pinned strictly
 * to a loopback `origin` and optional staging `windowPid`). Refuses ANY cross-origin, non-loopback,
 * or mismatched-PID inspection/click fail-closed and latches `visualTaint: true`.
 */
export async function runConfinedUiVerifyWorker<TResult = unknown>(
  pool: MissionSubWorkerPool,
  options: ConfinedUiVerifyWorkerOptions<TResult>,
): Promise<ConfinedUiVerifyWorkerResult<TResult>> {
  const startedMs = performance.now();
  const startedAt = new Date().toISOString();
  const workerId = options.id?.trim() || `sw-ui-${randomBytes(4).toString("hex")}`;
  const title = options.title.trim().slice(0, 120) || "Staging ui_verify worker";

  const originCheck = validateLoopbackStagingOrigin(options.stagingTarget.allowedOrigin);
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
      extraViolations.push("ui_verify role invariant: scoped_click requested without allowScopedClicks=true.");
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
  const maxToolCalls = Math.min(MAX_SUBWORKER_TOOL_CALLS, Math.max(1, parsedChild.maxSteps));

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
            return executeLoopbackStagingProbe(pathOrUrl, stagingOrigin, {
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
              const check = validateLoopbackStagingOrigin(input.origin);
              if (!check.ok || check.normalizedOrigin !== stagingOrigin) {
                throw new SubWorkerToolRefusedError(
                  "non-allowlisted-tool-refused",
                  norm,
                  `ui_verify refused cross-origin target "${input.origin}" (pinned to "${stagingOrigin}").`,
                );
              }
            }
            if (pinnedWindowPid !== undefined && input?.windowPid !== undefined && input.windowPid !== pinnedWindowPid) {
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
              Promise.resolve().then(() => handler(input, { workerId, toolName: norm, signal: controller.signal })),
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

/**
 * Verifies that every killed OS PID has actually exited (`ESRCH`) within `timeoutMs` (`0` orphans).
 */
export async function verifyZeroOrphanProcesses(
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

export type {
  BuildFixApplyResult,
  BuildFixCommandSpec,
  BuildFixCowProposal,
  BuildFixDiscardResult,
  BuildFixFileEdit,
  BuildFixSandboxBackend,
  BuildFixTestReceipt,
};
