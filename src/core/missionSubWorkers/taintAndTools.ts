import type {
  SubWorkerDreamingRecord,
  SubWorkerRefusalCode,
  SubWorkerRole,
  SubWorkerTaintFlags,
  SubWorkerTaintState,
  SubWorkerToolHandler,
  SubWorkerToolValidationResult,
} from "./types.ts";

export const MAX_CONCURRENT_SUBWORKERS_VAL = 2;
export const MAX_SUBWORKER_TOOL_CALLS_VAL = 8;
export const DEFAULT_MAX_SUBWORKER_QUEUE_SIZE = 32;
export const SUBWORKER_ROLES = ["research", "build_fix", "ui_verify"] as const;

export const SUBWORKER_READ_ONLY_TOOL_ALLOWLIST_SET: ReadonlySet<string> = new Set([
  "read_file",
  "list_files",
  "search_files",
  "grep",
  "find_files",
  "git_status",
  "git_diff",
  "git_log",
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

export const TOOL_AUTO_TAINT: Readonly<Record<string, SubWorkerTaintFlags>> = Object.freeze({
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

const WRITE_OR_MUTATING_NAME_RE =
  /(?:^|[:_.-])(?:write|edit|delete|remove|rm|unlink|rename|move|mkdir|rmdir|chmod|chown|exec|shell|command|spawn|run_command|mission|organize|send|email|mail|post|put|patch|publish|upload|approve|grant|merge|commit|push|reset|checkout|install|uninstall|kill|stop|cancel|forget|remember|lock|tidy|arrange|operate|clipboard|remote|plugin|mcp)(?:$|[:_.-])/i;

/** Pure structural read-only tool check failing closed for every non-allowlisted tool. */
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
  if (SUBWORKER_READ_ONLY_TOOL_ALLOWLIST_SET.has(normalized)) {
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

/** Filters a caller-provided tool registry so ONLY read-only allowlisted tools are exposed. */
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

export function extractTaintFromToolOutput(raw: unknown): {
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

export function clampToolBudget(requested: number | undefined, fallback: number): number {
  const base =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.trunc(requested)
      : fallback;
  return Math.max(1, Math.min(MAX_SUBWORKER_TOOL_CALLS_VAL, base));
}

export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    const err =
      signal.reason instanceof SubWorkerAbortedError
        ? signal.reason
        : new SubWorkerAbortedError(typeof signal.reason === "string" ? signal.reason : "aborted");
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
