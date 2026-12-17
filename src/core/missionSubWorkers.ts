import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  resolveVramBudgetTierId,
  type ResourceGovernor,
  type VramBudgetTierId,
} from "./resourceGovernor.ts";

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
  readonly maxConcurrent: number;
  readonly maxToolCalls: number;
  readonly activeDecodeSlots: number;
  readonly peakDecodeSlots: number;
  readonly maxDecodeSlots: 1 | 2;
  readonly vramTier: VramBudgetTierId;
  readonly inferenceRoute: SubWorkerInferenceRoute;
  readonly decodeSerialized: boolean;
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

  /**
   * Synchronously aborts EVERY active and queued sub-worker (`< 100 ms` guarantee).
   * Used for `handsOff`, vault lock, and shutdown/stopAll.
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

    const elapsedMs = Math.max(0, Number((performance.now() - startMs).toFixed(2)));
    return {
      reason,
      abortedActiveCount: activeEntries.length,
      cancelledQueuedCount,
      abortedWorkerIds,
      elapsedMs,
    };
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

    const elapsedMs = Math.max(0, Number((performance.now() - startMs).toFixed(2)));
    return {
      reason,
      abortedActiveCount,
      cancelledQueuedCount,
      abortedWorkerIds,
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
