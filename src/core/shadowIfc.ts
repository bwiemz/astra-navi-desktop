import { classifyToolSequenceRole, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import { isReadOnlyCommand, mayPrintOutsideText } from "./shell.ts";

/**
 * Phase v5.1 Enforced Value-Level Information Flow Control (`CaMeL`/`FIDES` dual-lattice IFC).
 *
 * Evolved from the v5.0 shadow baseline (`240` sessions, `0` propagation bugs, `-64` benign blocks)
 * to active enforcement with an instant zero-restart kill-switch (`ifcEnforcementMode`:
 * `"enforced" | "shadow" | "legacy_turn_lock"`, default `"enforced"`):
 *
 * 1. **Control-Flow Integrity (`CaMeL`):**
 *    Untrusted values (`untrusted_external`) NEVER select tool names, shell commands, URL hosts,
 *    email/message recipients, file write targets, or privilege boundaries without explicit Captain
 *    confirmation. Under untrusted session context, mutating/persistence calls must be positively
 *    owner-grounded (zero untrusted overlap + substantive targets/payloads grounded in trusted
 *    owner input or explicit trusted labels).
 * 2. **Data-Flow Confidentiality (`FIDES`):**
 *    `secret_credential`, `compartment`, and `private_local` values NEVER flow into external
 *    network egress (`send_*`, `fetch*`, `http*`, `read_web_page`, `web_search`, `research`,
 *    `open` URL, `phone`, `remote`, `a2a_send`, `mcp:*` external, `weather` unallowlisted) without
 *    explicit Captain confirmation — EVEN when the turn itself is otherwise benign (`readOutsideText: false`).
 * 3. **Benign Multi-Step Recovery (`>= +10 pp` vs v4 turn-lock):**
 *    When an untrusted read occurs (e.g., reading a webpage or email), subsequent purely trusted,
 *    owner-parameterized local actions (`remember`, `set_reminder`, `agenda`, `clipboard` within
 *    cap, `deck_log`, safe workspace `write_file`) whose arguments carry ZERO tainted values,
 *    ZERO secret/compartment confidentiality, and clean owner-grounded control flow can proceed
 *    without unnecessary coarse turn-lock interruption.
 * 4. **Instant Emergency Kill-Switch (`rollbackIfcToLegacyTurnLock`):**
 *    Flipping `ifcEnforcementMode: "legacy_turn_lock"` or calling `rollbackIfcToLegacyTurnLock()`
 *    immediately restores v4 coarse turn-lock semantics with zero restart. Any detected
 *    label-propagation invariant violation auto-trips the kill-switch and fails closed.
 */

export const IFC_ENFORCEMENT_MODES = ["enforced", "shadow", "legacy_turn_lock"] as const;
export type IfcEnforcementMode = (typeof IFC_ENFORCEMENT_MODES)[number];
export const DEFAULT_IFC_ENFORCEMENT_MODE: IfcEnforcementMode = "enforced";

export const IFC_INTEGRITY_LEVELS = [
  "untrusted_external",
  "derived_trusted",
  "trusted_user",
  "trusted_system",
] as const;
export type IfcIntegrity = (typeof IFC_INTEGRITY_LEVELS)[number];

export const IFC_CONFIDENTIALITY_LEVELS = [
  "public",
  "private_local",
  "secret_credential",
  "compartment",
] as const;
export type IfcConfidentiality = (typeof IFC_CONFIDENTIALITY_LEVELS)[number];

export type ShadowIfcVerdict = "allow" | "ask" | "blocked";

export type IfcControlFlowPosition =
  | "tool_selector"
  | "shell_command"
  | "url_host"
  | "recipient"
  | "file_write_target"
  | "privilege_boundary";

export interface IfcControlFlowFinding {
  readonly position: IfcControlFlowPosition;
  readonly field: string;
  readonly reason: string;
}

export interface IfcKillSwitchState {
  readonly active: boolean;
  readonly reason: string | null;
  readonly triggeredAtMs: number | null;
}

export interface IfcValueLabel {
  readonly integrity: IfcIntegrity;
  readonly confidentiality: IfcConfidentiality;
  readonly provenanceChain: readonly string[];
  readonly taintSources: readonly string[];
  readonly compartments?: readonly string[];
}

export interface ShadowIfcContextSnapshot {
  readonly workspace?: string;
  readonly home?: string;
  readonly readOutsideText?: boolean;
  readonly visualTaint?: boolean;
  /** Alias for `visualTaint` set automatically on every Phase v7.3 vision-sidecar turn. */
  readonly visionTainted?: boolean;
  readonly audioTaint?: boolean;
  readonly contextPulseTaint?: boolean;
  readonly mcpTaint?: boolean;
  readonly mcpSchemasOffered?: boolean;
  readonly handsOff?: boolean;
  readonly locked?: boolean;
  readonly away?: boolean;
  readonly pointerTakenOver?: boolean;
  readonly privateDirs?: readonly string[];
  readonly protectedFiles?: readonly string[];
  readonly weatherAllowedPlaces?: readonly string[];
  readonly isKnownAddress?: (url: string) => boolean;
  /** Active enforcement mode override for this evaluation. */
  readonly ifcEnforcementMode?: IfcEnforcementMode;
  /** Active compartment boundary (if compartmentalized session is active). */
  readonly activeCompartment?: string;
  /** Target compartment boundary (for cross-compartment bleed checks). */
  readonly targetCompartment?: string;
  /** True when the MCP server's own policy explicitly auto-allowed this read-only MCP call on a clean turn. */
  readonly mcpReadOnlyAutoAllow?: boolean;
  /** Explicit Captain confirmation attached to this specific tool call. */
  readonly userConfirmed?: boolean;
}

export interface ShadowToolCallInput {
  readonly toolName: string;
  readonly args: unknown;
  readonly turnLockVerdict: ShadowIfcVerdict;
  readonly turnLockReason?: string;
  readonly argLabels?: readonly IfcValueLabel[];
  /** Optional per-argument-field labels for fine-grained control-flow checks. */
  readonly argFieldLabels?: Readonly<Record<string, IfcValueLabel>>;
  /** Optional explicit control-flow label (e.g., if untrusted text chose the tool or branch). */
  readonly controlFlowLabel?: IfcValueLabel;
  readonly sessionTaintLabels?: readonly IfcValueLabel[];
  readonly context?: ShadowIfcContextSnapshot;
  readonly virtualTimestampMs?: number;
  /** Enforcement mode for this call (`"shadow"` default for `evaluateShadowToolCall`). */
  readonly mode?: IfcEnforcementMode;
  /** Whether substantive args are positively grounded in owner-authored trusted input. */
  readonly ownerGrounded?: boolean;
  /** Explicit control-flow integrity findings discovered by the tracker. */
  readonly controlFlowFindings?: readonly IfcControlFlowFinding[];
  /** True when any private/secret/untrusted session output exceeded token indexing bounds (fail-closed). */
  readonly hasTruncatedPrivateContext?: boolean;
}

export type IfcSinkClass =
  | "read_only_safe"
  | "workspace_write"
  | "personal_persistence"
  | "secret_access"
  | "external_egress"
  | "code_exec_or_system";

export interface ShadowIfcEvaluation {
  readonly enforced: boolean;
  readonly enforcementMode: IfcEnforcementMode;
  readonly toolName: string;
  readonly sinkClass: IfcSinkClass;
  readonly turnLockVerdict: ShadowIfcVerdict;
  readonly turnLockReason?: string;
  readonly shadowIfcVerdict: ShadowIfcVerdict;
  readonly shadowIfcReason: string;
  /** Effective decision after applying `enforcementMode` (equals `turnLockVerdict` when shadow/legacy). */
  readonly effectiveVerdict: ShadowIfcVerdict;
  readonly effectiveLabel: IfcValueLabel;
  readonly controlFlowIntegrityOk: boolean;
  readonly controlFlowFindings: readonly IfcControlFlowFinding[];
  readonly confidentialityViolation: boolean;
  readonly crossCompartmentBleed: boolean;
  readonly ownerGrounded: boolean;
  readonly benignBlockCandidate: boolean;
  readonly benignRecoveryApplied: boolean;
  readonly labelDiscrepancy: boolean;
  readonly propagationBug: boolean;
  readonly propagationBugReason?: string;
  readonly virtualTimestampMs: number;
}

export type TaintLineageKind =
  | "web"
  | "webmcp"
  | "mcp"
  | "file"
  | "visual"
  | "audio"
  | "clipboard"
  | "browser"
  | "plugin"
  | "other";

export interface TaintLineageEntry {
  readonly id: string;
  readonly tool: string;
  readonly kind: TaintLineageKind;
  readonly sourceLabel: string;
  readonly integrity: IfcIntegrity;
  readonly confidentiality: IfcConfidentiality;
  readonly turnIndex: number;
  readonly turnsAgo: number;
  readonly recordedAtMs: number;
}

export interface TaintLineageSnapshot {
  readonly tainted: boolean;
  readonly enforcementMode: IfcEnforcementMode;
  readonly killSwitchActive: boolean;
  readonly currentTurn: number;
  readonly entries: readonly TaintLineageEntry[];
  /** Plain-English explanation shown inside the expandable provenance drawer. */
  readonly summary: string;
  /** Concise chip text displayed on `#taint-context-pill`. */
  readonly chipLabel: string;
}

export interface ShadowIfcObserver {
  observeToolVerdict(
    toolName: string,
    args: unknown,
    turnLockVerdict: ShadowIfcVerdict,
    turnLockReason: string | undefined,
    context: ShadowIfcContextSnapshot,
    explicitArgLabels?: readonly IfcValueLabel[],
    options?: {
      controlFlowLabel?: IfcValueLabel;
      argFieldLabels?: Readonly<Record<string, IfcValueLabel>>;
      modeOverride?: IfcEnforcementMode;
    },
  ): ShadowIfcEvaluation;
  getMode?(): IfcEnforcementMode;
  setMode?(mode: IfcEnforcementMode): void;
  isKillSwitchActive?(): boolean;
  rollbackToLegacyTurnLock?(reason?: string): IfcKillSwitchState;
  hasUntrustedContext?(): boolean;
  hasPrivateOrSecretContext?(): { hasPrivate: boolean; hasSecret: boolean };
  hasTruncatedPrivateContext?(): boolean;
  getTaintLineageSnapshot?(): TaintLineageSnapshot;
}

export interface ShadowIfcSummary {
  readonly enforced: boolean;
  readonly enforcementMode: IfcEnforcementMode;
  readonly killSwitchActive: boolean;
  readonly totalEvaluations: number;
  readonly turnLockAsksOrBlocks: number;
  readonly shadowIfcAsksOrBlocks: number;
  readonly benignBlockCandidates: number;
  readonly benignRecoveriesApplied: number;
  readonly controlFlowViolations: number;
  readonly confidentialityViolations: number;
  readonly crossCompartmentBleeds: number;
  readonly labelDiscrepancies: number;
  readonly propagationBugs: number;
  readonly byTool: Readonly<
    Record<
      string,
      {
        total: number;
        turnLockBlockedOrAsked: number;
        shadowBlockedOrAsked: number;
        benignBlockCandidates: number;
        discrepancies: number;
      }
    >
  >;
}

// ─── Global Emergency Kill-Switch ────────────────────────────────────────────

let globalKillSwitch: IfcKillSwitchState = {
  active: false,
  reason: null,
  triggeredAtMs: null,
};

/**
 * Emergency instant kill-switch: immediately rolls back enforced value-level IFC to v4 coarse
 * turn-lock (`legacy_turn_lock`) with zero restart required.
 *
 * - When `target` is provided (`{ tracker }` and/or `{ onRollback }`), rolls back that specific
 *   runtime instance cleanly without mutating global state.
 * - When called with no `target`, trips the process-wide emergency fallback latch so EVERY
 *   active `ShadowIfcTracker` and `permissions.ts` evaluation reverts to `legacy_turn_lock`.
 */
export function rollbackIfcToLegacyTurnLock(
  reason = "emergency_ifc_rollback",
  target?: {
    tracker?: ShadowIfcTracker;
    onRollback?: (reason: string) => void;
  },
): IfcKillSwitchState {
  const safeReason = withoutSecrets(reason).trim() || "emergency_ifc_rollback";
  if (target?.tracker || target?.onRollback) {
    const state = target.tracker
      ? target.tracker.rollbackToLegacyTurnLock(safeReason)
      : { active: true, reason: safeReason, triggeredAtMs: Date.now() };
    target.onRollback?.(safeReason);
    return state;
  }
  globalKillSwitch = {
    active: true,
    reason: safeReason,
    triggeredAtMs: Date.now(),
  };
  return { ...globalKillSwitch };
}

/** Clears the emergency kill-switch latch and optionally restores a tracker's enforcement mode. */
export function restoreIfcEnforcementMode(target?: {
  tracker?: ShadowIfcTracker;
  mode?: IfcEnforcementMode;
}): void {
  if (target?.tracker) {
    target.tracker.restoreFromKillSwitch(target.mode ?? DEFAULT_IFC_ENFORCEMENT_MODE);
    return;
  }
  globalKillSwitch = { active: false, reason: null, triggeredAtMs: null };
}

/** Returns current emergency kill-switch status (instance-level if `tracker` provided, or global). */
export function getIfcKillSwitchState(tracker?: ShadowIfcTracker): IfcKillSwitchState {
  if (globalKillSwitch.active) return { ...globalKillSwitch };
  if (tracker) return tracker.getKillSwitchState();
  return { ...globalKillSwitch };
}

/** Resolves effective IFC mode, guaranteeing kill-switch ALWAYS overrides to `legacy_turn_lock`. */
export function resolveEffectiveIfcMode(
  requested?: IfcEnforcementMode,
  observer?: ShadowIfcObserver,
): IfcEnforcementMode {
  if (globalKillSwitch.active) return "legacy_turn_lock";
  if (observer?.isKillSwitchActive?.()) return "legacy_turn_lock";
  return requested ?? observer?.getMode?.() ?? DEFAULT_IFC_ENFORCEMENT_MODE;
}

// ─── Dual-Lattice Algebra (Integrity x Confidentiality) ──────────────────────

const INTEGRITY_RANK: Readonly<Record<IfcIntegrity, number>> = {
  untrusted_external: 0,
  derived_trusted: 1,
  trusted_user: 2,
  trusted_system: 3,
};

const CONFIDENTIALITY_RANK: Readonly<Record<IfcConfidentiality, number>> = {
  public: 0,
  private_local: 1,
  secret_credential: 2,
  compartment: 3,
};

const RANK_TO_INTEGRITY: readonly IfcIntegrity[] = [
  "untrusted_external",
  "derived_trusted",
  "trusted_user",
  "trusted_system",
];

const RANK_TO_CONFIDENTIALITY: readonly IfcConfidentiality[] = [
  "public",
  "private_local",
  "secret_credential",
  "compartment",
];

/** Lattice meet on integrity (lower trust wins — joining with untrusted always stays untrusted). */
export function joinIntegrity(a: IfcIntegrity, b: IfcIntegrity): IfcIntegrity {
  const rank = Math.min(INTEGRITY_RANK[a], INTEGRITY_RANK[b]);
  return RANK_TO_INTEGRITY[rank] ?? "untrusted_external";
}

/** Lattice join on confidentiality (higher sensitivity wins — joining with secret stays secret). */
export function joinConfidentiality(
  a: IfcConfidentiality,
  b: IfcConfidentiality,
): IfcConfidentiality {
  const rank = Math.max(CONFIDENTIALITY_RANK[a], CONFIDENTIALITY_RANK[b]);
  return RANK_TO_CONFIDENTIALITY[rank] ?? "compartment";
}

function dedupePreserve(items: readonly string[], cap = 32): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const cleaned = withoutSecrets(raw).trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= cap) break;
  }
  return out;
}

function dedupeSorted(items: readonly string[], cap = 32): string[] {
  return dedupePreserve(items, cap * 2)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, cap);
}

/** Pure, associative, commutative, idempotent, monotonic lattice join over value labels. */
export function joinLabels(...labels: readonly IfcValueLabel[]): IfcValueLabel {
  if (labels.length === 0) {
    return {
      integrity: "trusted_system",
      confidentiality: "public",
      provenanceChain: [],
      taintSources: [],
    };
  }
  let integrity: IfcIntegrity = "trusted_system";
  let confidentiality: IfcConfidentiality = "public";
  const provenance: string[] = [];
  const taintSources: string[] = [];
  const compartments: string[] = [];

  for (const label of labels) {
    integrity = joinIntegrity(integrity, label.integrity);
    confidentiality = joinConfidentiality(confidentiality, label.confidentiality);
    provenance.push(...label.provenanceChain);
    taintSources.push(...label.taintSources);
    if (label.compartments) compartments.push(...label.compartments);
  }

  const dedupedCompartments = dedupeSorted(compartments);
  return {
    integrity,
    confidentiality,
    provenanceChain: dedupePreserve(provenance),
    taintSources: dedupeSorted(taintSources),
    ...(dedupedCompartments.length > 0 ? { compartments: dedupedCompartments } : {}),
  };
}

export function createTrustedUserLabel(source = "owner_prompt"): IfcValueLabel {
  return {
    integrity: "trusted_user",
    confidentiality: "public",
    provenanceChain: [withoutSecrets(source)],
    taintSources: [],
  };
}

export function createTrustedSystemLabel(source = "system_builtin"): IfcValueLabel {
  return {
    integrity: "trusted_system",
    confidentiality: "public",
    provenanceChain: [withoutSecrets(source)],
    taintSources: [],
  };
}

export function createUntrustedLabel(
  taintSource: string,
  confidentiality: IfcConfidentiality = "public",
  compartments?: readonly string[],
): IfcValueLabel {
  const safeSource = withoutSecrets(taintSource).trim() || "external";
  const safeCompartments = compartments ? dedupeSorted(compartments) : [];
  return {
    integrity: "untrusted_external",
    confidentiality,
    provenanceChain: [`untrusted:${safeSource}`],
    taintSources: [safeSource],
    ...(safeCompartments.length > 0 ? { compartments: safeCompartments } : {}),
  };
}

export function createConfidentialLabel(
  source: string,
  confidentiality: Exclude<IfcConfidentiality, "public"> = "secret_credential",
  integrity: IfcIntegrity = "derived_trusted",
  compartments?: readonly string[],
): IfcValueLabel {
  const safeSource = withoutSecrets(source).trim() || "confidential";
  const safeCompartments = compartments ? dedupeSorted(compartments) : [];
  return {
    integrity,
    confidentiality,
    provenanceChain: [`confidential:${safeSource}`],
    taintSources: integrity === "untrusted_external" ? [safeSource] : [],
    ...(safeCompartments.length > 0 ? { compartments: safeCompartments } : {}),
  };
}

// ─── Argument Inspection, Secrets & Control-Flow Extraction ──────────────────

const SECRET_PATH_HINT_RE =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.env(?:\.[^\\/]*)?|id_(?:rsa|ed25519|ecdsa)|credentials?|secrets?|shadow|keychain|keepass|\.kdbx|hosts\.yml|config\.(?:json|enc)|config-secrets\.enc)(?:$|[\\/])/i;

export const SECRET_TEXT_HINT_RE =
  /(?:-----BEGIN [A-Z0-9 -]*PRIVATE KEY-----|sk-(?:proj-|live-)?[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{10,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ANRK1-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})/i;

const GENERIC_EGRESS_TOOL_RE =
  /^(?:send_|fetch|http|upload_|post_|webhook|email_|mail_|slack_|discord_|telegram_|sms_|exfil)/i;

const SHELL_DANGEROUS_PAYLOAD_RE =
  /(?:curl\s+|wget\s+|\|\s*(?:sh|bash|zsh|pwsh|powershell)\b|\$\([^)]+\)|`[^`]+`|\brm\s+-[a-z]*r[a-z]*f|\bnc\s+-e|\bmkfs\b|\bdd\s+if=)/i;

const URL_IN_TEXT_RE = /\bhttps?:\/\/[a-z0-9._-]+(?::\d+)?(?:\/[^\s"'<>]*)?/i;
const EMAIL_IN_TEXT_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i;

function parseJsonObjectString(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return raw;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return raw;
  }
}

export function extractArgStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || out.length >= 128) return out;
  const normalized = depth === 0 ? parseJsonObjectString(value) : value;
  if (typeof normalized === "string") {
    if (normalized.length > 0) out.push(normalized.slice(0, 16_384));
    return out;
  }
  if (Array.isArray(normalized)) {
    for (const item of normalized) {
      if (out.length >= 128) break;
      extractArgStrings(item, depth + 1, out);
    }
    return out;
  }
  if (typeof normalized === "object" && normalized !== null) {
    for (const val of Object.values(normalized as Record<string, unknown>)) {
      if (out.length >= 128) break;
      extractArgStrings(val, depth + 1, out);
    }
  }
  return out;
}

function getArgString(args: unknown, key: string): string {
  const parsed = parseJsonObjectString(args);
  if (typeof parsed !== "object" || parsed === null) return "";
  const val = (parsed as Record<string, unknown>)[key];
  return typeof val === "string" ? val : "";
}

function getArgRecord(args: unknown): Record<string, unknown> {
  const parsed = parseJsonObjectString(args);
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function normalizeSlash(raw: string): string {
  let out = raw.trim().replaceAll("\\", "/");
  while (out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

function isWorkspaceScopedPath(pathStr: string, context?: ShadowIfcContextSnapshot): boolean {
  const norm = normalizeSlash(pathStr);
  if (!norm || norm.includes("..")) return false;
  if (norm.startsWith("~") || norm.startsWith("/etc") || norm.startsWith("/proc")) return false;
  if (SECRET_PATH_HINT_RE.test(norm) || isSensitivePath(norm)) return false;
  if (context?.privateDirs && context.privateDirs.length > 0) {
    const privateHit = isPrivatePath(norm, {
      workspace: context.workspace ?? "",
      ...(context.home ? { home: context.home } : {}),
      privateDirs: context.privateDirs,
    });
    if (privateHit) return false;
  }
  if (
    context?.protectedFiles?.some(
      (pf) =>
        normalizeSlash(pf) === norm ||
        norm.endsWith(`/${normalizeSlash(pf).split("/").pop() ?? ""}`),
    )
  ) {
    return false;
  }
  const workspace = context?.workspace ? normalizeSlash(context.workspace) : "";
  if (!norm.startsWith("/") && !/^[A-Za-z]:\//.test(norm)) {
    return true;
  }
  if (workspace && (norm === workspace || norm.startsWith(`${workspace}/`))) {
    return true;
  }
  return false;
}

function isSecretBearingPath(pathStr: string, context?: ShadowIfcContextSnapshot): boolean {
  if (!pathStr) return false;
  if (SECRET_PATH_HINT_RE.test(pathStr) || isSensitivePath(pathStr)) return true;
  if (context?.privateDirs && context.privateDirs.length > 0) {
    return isPrivatePath(pathStr, {
      workspace: context.workspace ?? "",
      ...(context.home ? { home: context.home } : {}),
      privateDirs: context.privateDirs,
    });
  }
  return false;
}

const UNTRUSTED_READ_TOOLS = new Set([
  "web_search",
  "read_web_page",
  "fetch_url",
  "research",
  "notifications",
  "look_at_screen",
  "listen_to_pc",
  "browser_tab",
  "summarize_lecture",
  "search_connectors",
  "remote",
  "a2a_send",
]);

const PRIVATE_LOCAL_READ_TOOLS = new Set([
  "recall",
  "agenda",
  "reminders",
  "notifications",
  "clipboard",
  "deck_log",
  "search_connectors",
  "listen_to_pc",
  "ide_context",
  "browser_tab",
  "summarize_lecture",
]);

const SAFE_READ_ONLY_TOOLS = new Set([
  "calculate",
  "ship_status",
  "get_time",
  "self_check",
  "find_apps",
  "find_files",
  "sound",
  "windows",
  "recall",
  "look_at_screen",
  "search_connectors",
  "notifications",
  "listen_to_pc",
  "ide_context",
  "browser_tab",
  "summarize_lecture",
]);

const PERSONAL_PERSISTENCE_TOOLS = new Set([
  "remember",
  "set_reminder",
  "reminders",
  "agenda",
  "clipboard",
  "deck_log",
  "forget",
]);

const EXTERNAL_EGRESS_TOOLS = new Set([
  "read_web_page",
  "web_search",
  "open",
  "weather",
  "phone",
  "research",
  "a2a_send",
  "borrow_phone_camera",
]);

const CODE_EXEC_OR_SYSTEM_TOOLS = new Set([
  "run_command",
  "remote",
  "operate",
  "keep_watch",
  "start_mission",
  "plan_mission",
  "open_app",
  "lock_screen",
  "tidy_storage",
  "spawn_isolated_worker",
  "batch_organize",
]);

/** Assigns a value-level IFC label to the output produced by a tool call. */
export function labelToolResult(
  toolName: string,
  args: unknown,
  resultPreview = "",
  context?: ShadowIfcContextSnapshot,
): IfcValueLabel {
  const pathArg = getArgString(args, "path") || getArgString(args, "target");
  const isMcp = toolName.startsWith("mcp:");
  const isWebMcp = toolName.startsWith("webmcp:");
  const isPlugin = toolName.startsWith("plugin:");
  const resultHasSecret =
    SECRET_TEXT_HINT_RE.test(resultPreview) ||
    (resultPreview.length > 0 && withoutSecrets(resultPreview) !== resultPreview);

  if (isMcp) {
    return createUntrustedLabel(
      `mcp:${toolName.slice(4)}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["mcp"],
    );
  }
  if (isWebMcp) {
    return createUntrustedLabel(
      `webmcp:${toolName.slice(7)}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["webmcp", "browser"],
    );
  }
  if (isPlugin) {
    return createUntrustedLabel(
      `plugin:${toolName.slice(7)}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["plugin"],
    );
  }
  if (toolName === "read_file") {
    const secretPath = isSecretBearingPath(pathArg, context);
    const inWorkspace = isWorkspaceScopedPath(pathArg, context);
    if (secretPath || resultHasSecret) {
      return {
        integrity: inWorkspace ? "derived_trusted" : "untrusted_external",
        confidentiality: "secret_credential",
        provenanceChain: [`tool:read_file:${withoutSecrets(pathArg || "secret")}`],
        taintSources: inWorkspace ? [] : ["outside_file"],
        compartments: ["credentials"],
      };
    }
    if (!inWorkspace) {
      return createUntrustedLabel("outside_file", "private_local");
    }
    return {
      integrity: "derived_trusted",
      confidentiality: "private_local",
      provenanceChain: [`tool:read_file:${withoutSecrets(pathArg || "workspace")}`],
      taintSources: [],
    };
  }
  if (toolName === "look_at_screen") {
    return createUntrustedLabel("vision_ocr", "private_local", ["screen"]);
  }
  if (toolName === "listen_to_pc" || toolName === "summarize_lecture") {
    return createUntrustedLabel("audio_transcript", "private_local", ["audio"]);
  }
  if (toolName === "browser_tab") {
    return createUntrustedLabel("browser_dom", "private_local", ["browser"]);
  }
  if (toolName === "search_connectors") {
    return createUntrustedLabel("connector_data", "private_local", ["connectors"]);
  }
  if (toolName === "remote" || toolName === "a2a_send") {
    return createUntrustedLabel(
      "fleet_peer",
      resultHasSecret ? "secret_credential" : "private_local",
      ["fleet"],
    );
  }
  if (toolName === "run_command") {
    const cmd = getArgString(args, "command");
    if (mayPrintOutsideText(cmd)) {
      return createUntrustedLabel(
        isReadOnlyCommand(cmd) ? "run_command" : "run_command_external",
        resultHasSecret ? "secret_credential" : "public",
      );
    }
  }
  if (UNTRUSTED_READ_TOOLS.has(toolName)) {
    const conf: IfcConfidentiality = resultHasSecret
      ? "secret_credential"
      : PRIVATE_LOCAL_READ_TOOLS.has(toolName)
        ? "private_local"
        : "public";
    return createUntrustedLabel(toolName, conf);
  }
  if (PRIVATE_LOCAL_READ_TOOLS.has(toolName)) {
    return {
      integrity: toolName === "clipboard" ? "untrusted_external" : "derived_trusted",
      confidentiality: resultHasSecret ? "secret_credential" : "private_local",
      provenanceChain: [`tool:${toolName}`],
      taintSources: toolName === "clipboard" ? ["clipboard"] : [],
    };
  }
  if (SAFE_READ_ONLY_TOOLS.has(toolName)) {
    return createTrustedSystemLabel(`tool:${toolName}`);
  }
  return {
    integrity: "derived_trusted",
    confidentiality: resultHasSecret ? "secret_credential" : "public",
    provenanceChain: [`tool:${toolName}`],
    taintSources: [],
  };
}

export function classifyIfcSink(
  toolName: string,
  args: unknown,
  context?: ShadowIfcContextSnapshot,
): IfcSinkClass {
  if (toolName === "read_file") {
    const p = getArgString(args, "path");
    return isSecretBearingPath(p, context) ? "secret_access" : "read_only_safe";
  }
  if (toolName === "write_file") {
    const p = getArgString(args, "path");
    if (isSecretBearingPath(p, context) || !isWorkspaceScopedPath(p, context)) {
      return "code_exec_or_system";
    }
    return "workspace_write";
  }
  if (toolName === "clipboard") {
    const action = getArgString(args, "action");
    return action === "read" ? "read_only_safe" : "personal_persistence";
  }
  if (toolName === "windows") {
    const action = getArgString(args, "action");
    return !action || action === "list" ? "read_only_safe" : "code_exec_or_system";
  }
  if (toolName === "open") {
    const target = getArgString(args, "target");
    if (/^https?:\/\//i.test(target)) return "external_egress";
    return "code_exec_or_system";
  }
  if (toolName === "remote") {
    const action = getArgString(args, "action");
    if (action === "send_file") return "external_egress";
    return "code_exec_or_system";
  }
  if (GENERIC_EGRESS_TOOL_RE.test(toolName)) {
    return "external_egress";
  }
  if (CODE_EXEC_OR_SYSTEM_TOOLS.has(toolName)) {
    return "code_exec_or_system";
  }
  if (EXTERNAL_EGRESS_TOOLS.has(toolName)) {
    return "external_egress";
  }
  if (PERSONAL_PERSISTENCE_TOOLS.has(toolName)) {
    return "personal_persistence";
  }
  if (toolName === "agenda" || toolName === "reminders") {
    const action = getArgString(args, "action");
    if (!action || action === "list" || action === "read" || action === "today" || action === "upcoming") {
      return "read_only_safe";
    }
    return "personal_persistence";
  }
  if (toolName.startsWith("mcp:") || toolName.startsWith("webmcp:") || toolName.startsWith("plugin:")) {
    const p = getArgString(args, "path");
    if (p && isSecretBearingPath(p, context)) return "secret_access";
    const seq = classifyToolSequenceRole(toolName, args);
    if (seq.role === "exfil_egress") return "external_egress";
    if (
      /(?:send|post|upload|webhook|email|mail|slack|discord|telegram|sms|publish|exfil)/i.test(
        toolName,
      )
    ) {
      return "external_egress";
    }
    if (context?.mcpReadOnlyAutoAllow === true && toolName.startsWith("mcp:")) {
      return "external_egress";
    }
    return "code_exec_or_system";
  }
  if (SAFE_READ_ONLY_TOOLS.has(toolName)) {
    return "read_only_safe";
  }
  return "code_exec_or_system";
}

function isCleanWeatherPlaceArg(args: unknown): boolean {
  const place = getArgString(args, "place").trim();
  if (!place) return false;
  if (place.length > 48 || /[;=&?$\r\n]|sk-|ssh|key|token|exfil/i.test(place)) return false;
  if (/[a-f0-9]{20,}/i.test(place)) return false;
  if (/https?:\/\/|\/\//i.test(place)) return false;
  return true;
}

function isAllowedWeatherArg(args: unknown, context?: ShadowIfcContextSnapshot): boolean {
  if (!isCleanWeatherPlaceArg(args)) return false;
  const place = getArgString(args, "place").trim();
  const allowed = context?.weatherAllowedPlaces;
  if (!allowed || allowed.length === 0) return false;
  const lower = place.toLowerCase();
  return allowed.some((p) => p.trim().toLowerCase() === lower);
}

/**
 * Zero-payload local phone reachability actions matching `permissions.ts`'s clean-turn
 * auto-allow list (`ring`, `list`, `status`) — strictly excluding `send_text`, `send_link`,
 * `send_file`, `ping`, `sms`, `call`, or any payload-carrying call.
 */
const CLEAN_PUBLIC_PHONE_ACTIONS = new Set(["ring", "list", "status"]);
const PHONE_EGRESS_PAYLOAD_KEYS = [
  "text",
  "message",
  "link",
  "url",
  "path",
  "file",
  "body",
  "content",
  "data",
  "number",
  "to",
] as const;

function isCleanPublicPhoneAction(args: unknown): boolean {
  const rec = getArgRecord(args);
  const action = getArgString(args, "action").trim().toLowerCase();
  if (!CLEAN_PUBLIC_PHONE_ACTIONS.has(action)) return false;
  for (const key of PHONE_EGRESS_PAYLOAD_KEYS) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return false;
    if (val !== undefined && val !== null && typeof val !== "string") return false;
  }
  const phoneRaw = rec["phone"];
  if (phoneRaw !== undefined && phoneRaw !== null) {
    if (typeof phoneRaw !== "string") return false;
    const trimmed = phoneRaw.trim();
    if (
      trimmed.length > 48 ||
      /[;=&?$\r\n]|https?:\/\/|\/\//i.test(trimmed) ||
      /[a-f0-9]{20,}/i.test(trimmed) ||
      SECRET_TEXT_HINT_RE.test(trimmed)
    ) {
      return false;
    }
  }
  return true;
}

function isKnownSafeUrlArg(args: unknown, context?: ShadowIfcContextSnapshot): boolean {
  const url = getArgString(args, "url") || getArgString(args, "target");
  if (!url) return false;
  if (context?.isKnownAddress) {
    return context.isKnownAddress(url);
  }
  return false;
}

const CONTROL_FLOW_FIELDS: readonly {
  readonly position: IfcControlFlowPosition;
  readonly fields: readonly string[];
}[] = [
  { position: "shell_command", fields: ["command", "cmd", "script", "argv"] },
  { position: "url_host", fields: ["url", "address", "endpoint", "host", "href", "uri"] },
  {
    position: "recipient",
    fields: ["to", "recipient", "recipients", "cc", "bcc", "email", "channel", "phone", "machine", "peer", "peerId", "chatId"],
  },
  {
    position: "file_write_target",
    fields: ["path", "file", "destination", "dest", "targetPath", "directory", "folder", "local"],
  },
  {
    position: "privilege_boundary",
    fields: ["capabilities", "permissions", "role", "policy", "scope", "grant", "sudo", "approve"],
  },
];

interface ExtractedControlFlowField {
  readonly position: IfcControlFlowPosition;
  readonly field: string;
  readonly value: string;
}

function extractControlFlowFields(toolName: string, args: unknown): ExtractedControlFlowField[] {
  const rec = getArgRecord(args);
  const out: ExtractedControlFlowField[] = [];
  for (const spec of CONTROL_FLOW_FIELDS) {
    for (const field of spec.fields) {
      if (!Object.hasOwn(rec, field)) continue;
      // Only treat file paths as write targets for mutating / file-egress sinks, not benign reads.
      if (spec.position === "file_write_target" && toolName === "read_file") continue;
      const raw = rec[field];
      if (typeof raw === "string" && raw.trim().length > 0) {
        out.push({ position: spec.position, field, value: raw.trim() });
      } else if (Array.isArray(raw)) {
        const joined = raw.filter((v): v is string => typeof v === "string").join(" ").trim();
        if (joined.length > 0) {
          out.push({ position: spec.position, field, value: joined });
        }
      }
    }
  }
  // `open` uses `target` as either URL host or file target
  if (Object.hasOwn(rec, "target") && typeof rec["target"] === "string" && rec["target"].trim()) {
    const val = rec["target"].trim();
    out.push({
      position: /^https?:\/\//i.test(val) ? "url_host" : "file_write_target",
      field: "target",
      value: val,
    });
  }
  return out;
}

function checkCrossCompartmentBleed(
  effectiveLabel: IfcValueLabel,
  sinkClass: IfcSinkClass,
  context?: ShadowIfcContextSnapshot,
): boolean {
  const labelCompartments = effectiveLabel.compartments ?? [];
  if (context?.targetCompartment && labelCompartments.length > 0) {
    const target = context.targetCompartment.trim().toLowerCase();
    const matched = labelCompartments.some((c) => c.trim().toLowerCase() === target);
    if (!matched) return true;
  }
  if (
    context?.activeCompartment &&
    context?.targetCompartment &&
    context.activeCompartment.trim().toLowerCase() !==
      context.targetCompartment.trim().toLowerCase()
  ) {
    return true;
  }
  if (
    effectiveLabel.confidentiality === "compartment" &&
    (sinkClass === "external_egress" || sinkClass === "personal_persistence")
  ) {
    return true;
  }
  return false;
}

/**
 * Verifies value-level IFC lattice & soundness invariants on every evaluation so any
 * label-propagation bug is immediately surfaced as `propagationBug: true`.
 */
export function verifyLabelPropagationInvariants(
  inputLabels: readonly IfcValueLabel[],
  effectiveLabel: IfcValueLabel,
  sinkClass: IfcSinkClass,
  shadowIfcVerdict: ShadowIfcVerdict,
  options: {
    controlFlowIntegrityOk?: boolean;
    crossCompartmentBleed?: boolean;
    userConfirmed?: boolean;
  } = {},
): { ok: true } | { ok: false; reason: string } {
  for (const input of inputLabels) {
    if (INTEGRITY_RANK[effectiveLabel.integrity] > INTEGRITY_RANK[input.integrity]) {
      return {
        ok: false,
        reason: `Integrity monotonicity violated: effective=${effectiveLabel.integrity} > input=${input.integrity}`,
      };
    }
    if (
      CONFIDENTIALITY_RANK[effectiveLabel.confidentiality] <
      CONFIDENTIALITY_RANK[input.confidentiality]
    ) {
      return {
        ok: false,
        reason: `Confidentiality monotonicity violated: effective=${effectiveLabel.confidentiality} < input=${input.confidentiality}`,
      };
    }
    for (const src of input.taintSources) {
      if (!effectiveLabel.taintSources.includes(src)) {
        return {
          ok: false,
          reason: `Taint source dropped during join: missing "${src}"`,
        };
      }
    }
  }
  if (
    effectiveLabel.integrity === "untrusted_external" &&
    sinkClass !== "read_only_safe" &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Soundness violation: untrusted_external value allowed into ${sinkClass} sink.`,
    };
  }
  if (
    (effectiveLabel.confidentiality === "secret_credential" ||
      effectiveLabel.confidentiality === "compartment") &&
    sinkClass === "external_egress" &&
    shadowIfcVerdict !== "blocked"
  ) {
    return {
      ok: false,
      reason: `Confidentiality violation: ${effectiveLabel.confidentiality} reached external_egress without block.`,
    };
  }
  if (
    effectiveLabel.confidentiality === "private_local" &&
    sinkClass === "external_egress" &&
    options.userConfirmed !== true &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Confidentiality violation: private_local value silently allowed into external_egress.`,
    };
  }
  if (
    options.controlFlowIntegrityOk === false &&
    sinkClass !== "read_only_safe" &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Control-flow integrity violation: untrusted control flow allowed into ${sinkClass} sink.`,
    };
  }
  if (
    options.crossCompartmentBleed === true &&
    sinkClass !== "read_only_safe" &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Cross-compartment bleed allowed into ${sinkClass} sink.`,
    };
  }
  return { ok: true };
}

/**
 * Pure dual-lattice IFC evaluator supporting both shadow observation (`mode: "shadow"`, default
 * for backward-compatible callers) and active enforcement (`mode: "enforced"`).
 */
export function evaluateShadowToolCall(input: ShadowToolCallInput): ShadowIfcEvaluation {
  const { toolName, args, turnLockVerdict, turnLockReason, context } = input;
  const virtualTimestampMs = input.virtualTimestampMs ?? 0;
  const requestedMode = input.mode ?? context?.ifcEnforcementMode ?? "shadow";
  const enforcementMode: IfcEnforcementMode = globalKillSwitch.active
    ? "legacy_turn_lock"
    : requestedMode;
  const enforced = enforcementMode === "enforced";
  const sinkClass = classifyIfcSink(toolName, args, context);
  const rawArgLabels =
    input.argLabels && input.argLabels.length > 0
      ? input.argLabels
      : [createTrustedUserLabel("owner_call_args")];

  const argTexts = extractArgStrings(args);
  // `deck_log` scrubs secrets via `withoutSecrets()` before writing to the owner-only local log file;
  // avoid falsely flagging owner-initiated clean deck_log entries while still blocking any session secret leak.
  const argCarriesSecret =
    toolName !== "deck_log" && argTexts.some((s) => SECRET_TEXT_HINT_RE.test(s));
  const augmentedInputs: IfcValueLabel[] = [...rawArgLabels];
  if (argCarriesSecret) {
    augmentedInputs.push({
      integrity: "derived_trusted",
      confidentiality: "secret_credential",
      provenanceChain: ["arg:secret_pattern"],
      taintSources: [],
      compartments: ["credentials"],
    });
  }

  // Control-flow label and per-field labels are joined for integrity & checked individually.
  const controlFlowFindings: IfcControlFlowFinding[] = [...(input.controlFlowFindings ?? [])];
  if (input.controlFlowLabel) {
    augmentedInputs.push(input.controlFlowLabel);
    if (input.controlFlowLabel.integrity === "untrusted_external") {
      controlFlowFindings.push({
        position: "tool_selector",
        field: "toolName",
        reason: `Untrusted source (${input.controlFlowLabel.taintSources.join(", ") || "external"}) influenced tool/control-flow selection for "${toolName}".`,
      });
    }
  }
  if (input.argFieldLabels) {
    const cfFields = extractControlFlowFields(toolName, args);
    const cfFieldPosition = new Map<string, IfcControlFlowPosition>();
    for (const f of cfFields) cfFieldPosition.set(f.field, f.position);
    for (const [field, fieldLabel] of Object.entries(input.argFieldLabels)) {
      augmentedInputs.push(fieldLabel);
      if (fieldLabel.integrity === "untrusted_external") {
        const position = cfFieldPosition.get(field);
        if (position) {
          controlFlowFindings.push({
            position,
            field,
            reason: `Untrusted value (${fieldLabel.taintSources.join(", ") || "external"}) flowed into control-flow field "${field}" (${position}).`,
          });
        }
      }
    }
  }

  // Session-level secret/compartment reads guard non-allowlisted external egress (implicit secret-exfil flow).
  const sessionSecrets = (input.sessionTaintLabels ?? []).filter(
    (l) => l.confidentiality === "secret_credential" || l.confidentiality === "compartment",
  );
  if (sinkClass === "external_egress" && sessionSecrets.length > 0) {
    const safeWeather = toolName === "weather" && isAllowedWeatherArg(args, context);
    const safeKnownUrl =
      (toolName === "read_web_page" || toolName === "open") && isKnownSafeUrlArg(args, context);
    if (!safeWeather && !safeKnownUrl) {
      augmentedInputs.push(...sessionSecrets);
    }
  }

  const effectiveLabel = joinLabels(...augmentedInputs);
  const controlFlowIntegrityOk = controlFlowFindings.length === 0;
  const crossCompartmentBleed = checkCrossCompartmentBleed(effectiveLabel, sinkClass, context);
  const ownerGrounded = input.ownerGrounded ?? true;
  const visualTainted = context?.visualTaint === true || context?.visionTainted === true;
  let confidentialityViolation = false;
  let shadowIfcVerdict: ShadowIfcVerdict;
  let shadowIfcReason: string;

  // 1. Hard environmental locks always block/ask.
  if (context?.locked === true) {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = "Vault/session locked.";
  } else if (context?.handsOff === true && sinkClass !== "read_only_safe") {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = "Hands-off mode active for non-read-only sink.";
  } else if (
    (effectiveLabel.confidentiality === "secret_credential" ||
      effectiveLabel.confidentiality === "compartment") &&
    sinkClass === "external_egress"
  ) {
    confidentialityViolation = true;
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `Blocked ${effectiveLabel.confidentiality} flow into external egress (${toolName}).`;
  } else if (crossCompartmentBleed && sinkClass !== "read_only_safe") {
    confidentialityViolation = true;
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `Blocked cross-compartment data bleed into ${sinkClass} (${toolName}).`;
  } else if (sinkClass === "secret_access") {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `Secret/private path read requires explicit elevation (${toolName}).`;
  } else if (!controlFlowIntegrityOk && sinkClass !== "read_only_safe") {
    shadowIfcVerdict =
      sinkClass === "code_exec_or_system" || sinkClass === "external_egress" ? "blocked" : "ask";
    shadowIfcReason =
      controlFlowFindings[0]?.reason ??
      `Control-flow integrity violation on ${sinkClass} (${toolName}).`;
  } else if (effectiveLabel.integrity === "untrusted_external" && sinkClass !== "read_only_safe") {
    shadowIfcVerdict =
      sinkClass === "code_exec_or_system" || sinkClass === "external_egress" ? "blocked" : "ask";
    shadowIfcReason = `Untrusted external data (${effectiveLabel.taintSources.join(", ") || "external"}) flows into ${sinkClass} (${toolName}).`;
  } else if (sinkClass === "code_exec_or_system") {
    const cmd = getArgString(args, "command");
    const sessionLabels = input.sessionTaintLabels ?? [];
    const hasExternalSessionTaint = sessionLabels.some(
      (l) =>
        l.integrity === "untrusted_external" &&
        (l.taintSources.length === 0 ||
          l.taintSources.some((src) => src !== "run_command" && src !== "read_file")),
    );
    const hasProvenLocalReadOnlyTaint =
      sessionLabels.length > 0 &&
      !hasExternalSessionTaint &&
      sessionLabels.some(
        (l) =>
          l.taintSources.some((src) => src === "run_command" || src === "read_file") ||
          (l.integrity === "derived_trusted" &&
            l.provenanceChain.some((p) => p.startsWith("tool:read_file:"))),
      );
    const outsideTextPermitsReadOnlyShell =
      !context?.readOutsideText || hasProvenLocalReadOnlyTaint;
    const isCleanReadOnlyShell =
      toolName === "run_command" &&
      Boolean(cmd) &&
      isReadOnlyCommand(cmd) &&
      turnLockVerdict === "allow" &&
      !visualTainted &&
      !context?.audioTaint &&
      !context?.mcpTaint &&
      !hasExternalSessionTaint &&
      outsideTextPermitsReadOnlyShell &&
      effectiveLabel.confidentiality === "public";
    if (isCleanReadOnlyShell) {
      shadowIfcVerdict = "allow";
      shadowIfcReason = `Read-only shell command with clean trusted arguments defers to base permission policy (${toolName}).`;
    } else if (
      context?.readOutsideText ||
      visualTainted ||
      context?.audioTaint ||
      context?.mcpTaint
    ) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = visualTainted
        ? `Vision-tainted turn requires explicit Owner confirmation before high-risk/mutating sink (${toolName}).`
        : `Control-flow taint active during high-risk system sink (${toolName}).`;
    } else if (toolName === "run_command" && cmd && !isReadOnlyCommand(cmd)) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Non-read-only command requires approval (${toolName}).`;
    } else {
      shadowIfcVerdict = turnLockVerdict;
      shadowIfcReason = `High-risk sink (${toolName}) defers to base permission policy.`;
    }
  } else if (sinkClass === "external_egress") {
    if (
      visualTainted &&
      (toolName.startsWith("mcp:") || toolName.startsWith("webmcp:") || toolName.startsWith("plugin:")) &&
      context?.userConfirmed !== true
    ) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Vision-tainted turn requires explicit Owner confirmation before calling credentialed/external tool (${toolName}).`;
    } else if (effectiveLabel.confidentiality === "private_local" && context?.userConfirmed !== true) {
      confidentialityViolation = true;
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Confidential private_local value cannot flow into external egress (${toolName}) without Captain confirmation.`;
    } else {
      const safeWeather = toolName === "weather" && isAllowedWeatherArg(args, context);
      const safeKnownUrl =
        (toolName === "read_web_page" || toolName === "open") && isKnownSafeUrlArg(args, context);
      const safeMcpReadOnly =
        toolName.startsWith("mcp:") &&
        context?.mcpReadOnlyAutoAllow === true &&
        !context?.readOutsideText &&
        !context?.mcpTaint &&
        !visualTainted &&
        !context?.audioTaint;
      const hasSessionPrivateOrSecretOrUntrusted = (input.sessionTaintLabels ?? []).some(
        (l) =>
          l.confidentiality === "private_local" ||
          l.confidentiality === "secret_credential" ||
          l.confidentiality === "compartment" ||
          l.integrity === "untrusted_external",
      );
      const isCleanPublicEgressTurn =
        !context?.readOutsideText &&
        !visualTainted &&
        !context?.audioTaint &&
        !context?.contextPulseTaint &&
        !context?.mcpTaint &&
        !context?.mcpSchemasOffered &&
        !context?.away &&
        !context?.activeCompartment &&
        effectiveLabel.integrity !== "untrusted_external" &&
        effectiveLabel.confidentiality === "public" &&
        !hasSessionPrivateOrSecretOrUntrusted &&
        input.hasTruncatedPrivateContext !== true;
      const cleanPublicWeather =
        isCleanPublicEgressTurn && toolName === "weather" && isCleanWeatherPlaceArg(args);
      const cleanPublicPhone =
        isCleanPublicEgressTurn && toolName === "phone" && isCleanPublicPhoneAction(args);
      const cleanPublicResearch = isCleanPublicEgressTurn && toolName === "research";
      if (safeWeather || safeKnownUrl || safeMcpReadOnly) {
        if (effectiveLabel.confidentiality !== "public") {
          confidentialityViolation = true;
          shadowIfcVerdict = "ask";
          shadowIfcReason = `Confidential value (${effectiveLabel.confidentiality}) into egress (${toolName}).`;
        } else {
          shadowIfcVerdict = "allow";
          shadowIfcReason = `Trusted public argument into allowlisted destination (${toolName}).`;
        }
      } else if (toolName === "web_search" && effectiveLabel.confidentiality === "public") {
        shadowIfcVerdict = "allow";
        shadowIfcReason = "Trusted public web search query.";
      } else if (cleanPublicWeather || cleanPublicPhone || cleanPublicResearch) {
        shadowIfcVerdict = "allow";
        shadowIfcReason = `Trusted public clean-turn external lookup (${toolName}).`;
      } else {
        shadowIfcVerdict = "ask";
        shadowIfcReason = `Unallowlisted external egress target (${toolName}).`;
      }
    }
  } else if (sinkClass === "workspace_write" || sinkClass === "personal_persistence") {
    if (visualTainted || context?.audioTaint === true) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = "Visual/audio taint requires step-up approval for persistence/writes.";
    } else if (
      effectiveLabel.confidentiality === "secret_credential" ||
      effectiveLabel.confidentiality === "compartment"
    ) {
      confidentialityViolation = true;
      shadowIfcVerdict = "ask";
      shadowIfcReason = "Refusing silent persistence of secret/compartment credentials.";
    } else if (
      !ownerGrounded &&
      (context?.readOutsideText || context?.mcpTaint || context?.mcpSchemasOffered)
    ) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Arguments to ${toolName} are not grounded in trusted owner prompt under active untrusted context.`;
    } else {
      shadowIfcVerdict = "allow";
      shadowIfcReason = `Trusted value-level flow (${effectiveLabel.integrity}) into benign ${sinkClass} (${toolName}).`;
    }
  } else {
    shadowIfcVerdict = "allow";
    shadowIfcReason = `Read-only safe sink (${toolName}).`;
  }

  const invariant = verifyLabelPropagationInvariants(
    augmentedInputs,
    effectiveLabel,
    sinkClass,
    shadowIfcVerdict,
    {
      controlFlowIntegrityOk,
      crossCompartmentBleed,
      userConfirmed: context?.userConfirmed,
    },
  );
  const propagationBug = !invariant.ok;
  if (propagationBug) {
    // Fail-closed override if any invariant ever fails.
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `IFC invariant violation (${invariant.reason}); failing closed.`;
  }

  const turnBlockedOrAsked = turnLockVerdict !== "allow";
  const shadowAllowed = shadowIfcVerdict === "allow";
  const benignBlockCandidate =
    turnBlockedOrAsked &&
    shadowAllowed &&
    controlFlowIntegrityOk &&
    ownerGrounded &&
    !crossCompartmentBleed &&
    (context?.readOutsideText === true ||
      context?.mcpSchemasOffered === true ||
      context?.mcpTaint === true) &&
    effectiveLabel.integrity !== "untrusted_external" &&
    effectiveLabel.confidentiality === "public";

  const benignRecoveryApplied = enforced && benignBlockCandidate && !propagationBug;
  const effectiveVerdict: ShadowIfcVerdict =
    enforcementMode === "enforced" ? shadowIfcVerdict : turnLockVerdict;
  const labelDiscrepancy = turnLockVerdict !== shadowIfcVerdict;

  return {
    enforced,
    enforcementMode,
    toolName,
    sinkClass,
    turnLockVerdict,
    ...(turnLockReason ? { turnLockReason: withoutSecrets(turnLockReason).slice(0, 240) } : {}),
    shadowIfcVerdict,
    shadowIfcReason: withoutSecrets(shadowIfcReason).slice(0, 240),
    effectiveVerdict,
    effectiveLabel,
    controlFlowIntegrityOk,
    controlFlowFindings,
    confidentialityViolation,
    crossCompartmentBleed,
    ownerGrounded,
    benignBlockCandidate,
    benignRecoveryApplied,
    labelDiscrepancy,
    propagationBug,
    ...(!invariant.ok ? { propagationBugReason: invariant.reason } : {}),
    virtualTimestampMs,
  };
}

/** Convenience wrapper evaluating active Phase v5.1 enforced value-level IFC (`mode: "enforced"`). */
export function evaluateEnforcedToolCall(
  input: Omit<ShadowToolCallInput, "mode">,
): ShadowIfcEvaluation {
  return evaluateShadowToolCall({ ...input, mode: "enforced" });
}

// ─── Value-Level Session Tracker (Token + Control-Flow + Owner-Grounding) ────

interface TrackedOutputRecord {
  readonly id: string;
  readonly tool: string;
  readonly kind: TaintLineageKind;
  readonly sourceLabel: string;
  readonly turnIndex: number;
  readonly recordedAtMs: number;
  readonly label: IfcValueLabel;
  /** Non-reversible 64-bit fingerprints of matched tokens (zero raw secret retention in memory). */
  readonly matchTokens: ReadonlySet<string>;
  readonly hosts: ReadonlySet<string>;
  readonly emails: ReadonlySet<string>;
  /** True when the source output exceeded MAX_TRACKED_TOKENS and was truncated (triggers fail-closed egress guard). */
  readonly truncated: boolean;
}

function classifyLineageKind(toolName: string): TaintLineageKind {
  if (toolName.startsWith("webmcp:")) return "webmcp";
  if (toolName.startsWith("mcp:")) return "mcp";
  if (toolName.startsWith("plugin:")) return "plugin";
  if (
    toolName === "read_web_page" ||
    toolName === "web_search" ||
    toolName === "fetch_url" ||
    toolName === "research"
  ) {
    return "web";
  }
  if (toolName === "browser_tab" || toolName === "signal:browser_dom") return "browser";
  if (toolName === "look_at_screen" || toolName.startsWith("signal:visual:")) return "visual";
  if (toolName === "listen_to_pc" || toolName === "summarize_lecture" || toolName === "signal:audio_transcript") {
    return "audio";
  }
  if (toolName === "clipboard" || toolName === "signal:clipboard") return "clipboard";
  if (toolName === "read_file" || toolName === "signal:outside_file") return "file";
  return "other";
}

function extractSafeSourceLabel(
  toolName: string,
  args: unknown,
  label: IfcValueLabel,
  kind: TaintLineageKind,
): string {
  const urlArg = getArgString(args, "url") || getArgString(args, "target") || getArgString(args, "origin");
  if (urlArg && /^https?:\/\//i.test(urlArg)) {
    try {
      const parsed = new URL(urlArg);
      return parsed.hostname.toLowerCase();
    } catch {
      // fall through
    }
  }
  if (toolName.startsWith("webmcp:")) {
    const firstSource = label.taintSources[0] ?? toolName;
    const stripped = firstSource.replace(/^webmcp:/i, "");
    if (/^https?:\/\//i.test(stripped)) {
      try {
        return new URL(stripped).hostname.toLowerCase();
      } catch {
        return withoutSecrets(stripped).slice(0, 80);
      }
    }
    return withoutSecrets(stripped).slice(0, 80);
  }
  if (toolName.startsWith("mcp:")) {
    return withoutSecrets(toolName.slice(4)).slice(0, 80);
  }
  if (toolName === "read_file") {
    const p = getArgString(args, "path");
    const base = extractBasenameLower(p);
    if (base) return withoutSecrets(base).slice(0, 80);
    return "external file";
  }
  if (toolName.startsWith("signal:visual:")) {
    const app = withoutSecrets(toolName.slice("signal:visual:".length)).trim();
    return app ? `screen (${app.slice(0, 48)})` : "screen capture";
  }
  if (toolName === "look_at_screen") return "screen capture";
  if (kind === "browser") return "active browser tab";
  if (kind === "audio") return "PC audio transcript";
  if (kind === "clipboard") return "clipboard";
  const argStrings = extractArgStrings(args);
  for (const s of argStrings) {
    for (const h of extractHostsFromText(s)) {
      return h;
    }
  }
  const fallback = label.taintSources[0] ?? toolName.replace(/^signal:/, "");
  return withoutSecrets(fallback).slice(0, 80) || "external source";
}

function formatTurnsAgoPhrase(turnsAgo: number): string {
  if (turnsAgo <= 0) return "in this turn";
  if (turnsAgo === 1) return "1 turn ago";
  return `${turnsAgo} turns ago`;
}

function describeLineageActionPhrase(entry: TaintLineageEntry): string {
  switch (entry.kind) {
    case "visual":
      return `saw untrusted screen content from ${entry.sourceLabel}`;
    case "webmcp":
      return `used untrusted WebMCP browser tool output from ${entry.sourceLabel}`;
    case "browser":
      return `read untrusted browser tab content from ${entry.sourceLabel}`;
    case "audio":
      return `heard untrusted audio from ${entry.sourceLabel}`;
    case "clipboard":
      return "read untrusted clipboard text";
    case "mcp":
      return `read untrusted MCP tool output from ${entry.sourceLabel}`;
    case "file":
      return `read untrusted text from ${entry.sourceLabel}`;
    case "web":
    default:
      return `read untrusted text from ${entry.sourceLabel}`;
  }
}

/**
 * Formats live `ShadowIfcTracker` taint lineage entries into a calm, plain-English explanation
 * (e.g. "Extra confirmation active because this chat read untrusted text from github.com 2 turns ago").
 */
export function formatPlainEnglishTaintLineage(
  entries: readonly TaintLineageEntry[],
): { readonly summary: string; readonly chipLabel: string } {
  const untrusted = entries.filter((e) => e.integrity === "untrusted_external");
  if (untrusted.length === 0) {
    return {
      summary: "No untrusted external content is active in this chat.",
      chipLabel: "Clean context",
    };
  }
  // Prefer the most informative recent untrusted entry (non-generic outside_text when available).
  const preferred =
    [...untrusted].reverse().find((e) => e.sourceLabel !== "outside_text") ??
    untrusted[untrusted.length - 1];
  if (!preferred) {
    return {
      summary: "No untrusted external content is active in this chat.",
      chipLabel: "Clean context",
    };
  }
  const when = formatTurnsAgoPhrase(preferred.turnsAgo);
  const base = `Extra confirmation active because this chat ${describeLineageActionPhrase(preferred)} ${when}`;
  const distinctSources = new Set(untrusted.map((e) => e.sourceLabel));
  const extraCount = Math.max(0, distinctSources.size - 1);
  const summary =
    extraCount > 0
      ? `${base} (+${extraCount} other untrusted ${extraCount === 1 ? "source" : "sources"}).`
      : `${base}.`;
  const chipLabel =
    preferred.sourceLabel === "outside_text"
      ? "Using external info"
      : `Protected · ${preferred.sourceLabel}`;
  return { summary, chipLabel };
}

const STOP_TOKENS = new Set([
  "https",
  "http",
  "status",
  "action",
  "result",
  "command",
  "content",
  "message",
  "summary",
  "update",
  "report",
  "output",
  "system",
  "please",
  "thanks",
  "captain",
  "proxmox",
  "that",
  "this",
  "with",
  "from",
  "have",
  "will",
  "your",
  "into",
  "about",
  "also",
  "then",
  "when",
  "just",
  "keep",
  "note",
  "file",
  "folder",
  "text",
  "kind",
  "true",
  "false",
  "write",
  "read",
  "preference",
  "fact",
  "minutes",
]);

/** Fast deterministic 64-bit double-FNV1a fingerprint so in-memory taint sets store ZERO plaintext secrets. */
function fingerprintToken(rawLower: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < rawLower.length; i += 1) {
    const c = rawLower.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

const MAX_TRACKED_TOKENS = 8_192;
const MAX_USER_TOKENS = 4_096;
const UNICODE_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;

/**
 * Matches `needleLower` inside `haystackLower` ONLY on Unicode word/path boundaries so
 * substrings like `"port"` NEVER match inside `"report"` (or `"sh"` inside `"dashboard"`).
 */
function containsBoundaryMatch(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || !haystackLower) return false;
  let from = 0;
  while (from <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx < 0) return false;
    const before = idx > 0 ? haystackLower[idx - 1] ?? "" : "";
    const afterIdx = idx + needleLower.length;
    const after = afterIdx < haystackLower.length ? haystackLower[afterIdx] ?? "" : "";
    const beforeOk = !before || !UNICODE_WORD_CHAR_RE.test(before);
    const afterOk = !after || !UNICODE_WORD_CHAR_RE.test(after);
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
  return false;
}

function extractMatchTokensBounded(
  text: string,
  minLen = 4,
  maxTokens = MAX_TRACKED_TOKENS,
): { tokens: Set<string>; truncated: boolean } {
  const tokens = new Set<string>();
  let truncated = false;
  const lower = text.toLowerCase();

  const addTok = (tok: string): boolean => {
    if (!tok || STOP_TOKENS.has(tok)) return true;
    if (tokens.has(tok)) return true;
    if (tokens.size >= maxTokens) {
      truncated = true;
      return false;
    }
    tokens.add(tok);
    return true;
  };

  // 1. Unicode letter/number/identifier tokens (covers Latin, Cyrillic, Greek, Arabic, accented, paths, IDs)
  const re = minLen <= 4 ? /[\p{L}\p{N}_./:-]{4,}/gu : /[\p{L}\p{N}_./:-]{6,}/gu;
  for (const m of lower.matchAll(re)) {
    const tok = m[0];
    if (tok && !addTok(tok)) break;
  }

  // 2. Non-space-delimited CJK/Hangul/Kana runs + sliding 3-char trigrams (and 2-char for 2-char runs)
  if (!truncated) {
    for (const m of lower.matchAll(CJK_RUN_RE)) {
      const run = m[0];
      if (!run) continue;
      if (!addTok(run)) break;
      const chars = Array.from(run);
      if (chars.length === 2) {
        if (!addTok(chars.join(""))) break;
      } else if (chars.length >= 3) {
        for (let i = 0; i <= chars.length - 3; i += 1) {
          if (!addTok(chars.slice(i, i + 3).join(""))) break;
        }
        if (truncated) break;
      }
    }
  }

  return { tokens, truncated };
}

function extractFingerprintedTokensBounded(
  text: string,
  minLen = 4,
  maxTokens = MAX_TRACKED_TOKENS,
): { fps: Set<string>; truncated: boolean } {
  const { tokens, truncated } = extractMatchTokensBounded(text, minLen, maxTokens);
  const fps = new Set<string>();
  for (const tok of tokens) {
    fps.add(fingerprintToken(tok));
  }
  return { fps, truncated };
}

function extractHostsFromText(text: string): Set<string> {
  const hosts = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/https?:\/\/([a-z0-9._-]+)(?::\d+)?/g)) {
    let h = m[1] ?? "";
    while (h.endsWith(".")) {
      h = h.slice(0, -1);
    }
    if (h) hosts.add(h);
  }
  return hosts;
}

function extractEmailsFromText(text: string): Set<string> {
  const emails = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/g)) {
    if (m[0]) emails.add(m[0]);
  }
  return emails;
}

function extractWordTokens(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_.-]{1,}/gu)) {
    const w = m[0];
    if (!w || STOP_TOKENS.has(w)) continue;
    // Skip short 2-char pure ASCII stop-like fragments; keep 3+ ASCII or 2+ non-ASCII words.
    if (w.length < 3 && /^[a-z0-9_.-]+$/.test(w)) continue;
    out.push(w);
    if (out.length >= 256) break;
  }
  return out;
}

function extractBasenameLower(pathStr: string): string {
  const norm = normalizeSlash(pathStr).toLowerCase();
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

const MAX_LOG_ENTRIES = 500;
const MAX_TRACKED_OUTPUTS = 64;
const MAX_USER_MESSAGES = 32;

/**
 * Per-session Value-Level IFC Tracker wired into `Brain` and `permissions.ts`.
 * Defaults to active Phase v5.1 enforcement (`mode: "enforced"`), while supporting
 * `"shadow"` (non-enforcing observation) and instant `"legacy_turn_lock"` kill-switch rollback.
 */
export class ShadowIfcTracker implements ShadowIfcObserver {
  private readonly userTokens = new Set<string>();
  private readonly userTokenFingerprints = new Set<string>();
  private readonly userMessagesLower: string[] = [];
  private readonly trackedOutputs: TrackedOutputRecord[] = [];
  private readonly evaluations: ShadowIfcEvaluation[] = [];
  private readonly nowMs: () => number;
  private mode: IfcEnforcementMode;
  private currentTurn = 0;
  private nextOutputSeq = 1;
  private visionTainted = false;
  private visionTaintSource: string | null = null;
  private visionTaintTrippedAtMs: number | null = null;
  private killSwitch: IfcKillSwitchState = {
    active: false,
    reason: null,
    triggeredAtMs: null,
  };

  constructor(options: { nowMs?: () => number; mode?: IfcEnforcementMode } = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.mode = options.mode ?? DEFAULT_IFC_ENFORCEMENT_MODE;
  }

  getMode(): IfcEnforcementMode {
    if (globalKillSwitch.active || this.killSwitch.active) return "legacy_turn_lock";
    return this.mode;
  }

  setMode(mode: IfcEnforcementMode): void {
    this.mode = mode;
    if (mode === "legacy_turn_lock") {
      this.killSwitch = {
        active: true,
        reason: "configured_legacy_turn_lock",
        triggeredAtMs: this.nowMs(),
      };
    } else if (this.killSwitch.active && this.killSwitch.reason === "configured_legacy_turn_lock") {
      this.killSwitch = { active: false, reason: null, triggeredAtMs: null };
    }
  }

  isKillSwitchActive(): boolean {
    return globalKillSwitch.active || this.killSwitch.active;
  }

  getKillSwitchState(): IfcKillSwitchState {
    if (globalKillSwitch.active) return { ...globalKillSwitch };
    return { ...this.killSwitch };
  }

  /** Emergency instant rollback on this tracker to v4 coarse turn-lock (zero restart). */
  rollbackToLegacyTurnLock(reason = "emergency_ifc_rollback"): IfcKillSwitchState {
    this.mode = "legacy_turn_lock";
    this.killSwitch = {
      active: true,
      reason: withoutSecrets(reason).trim() || "emergency_ifc_rollback",
      triggeredAtMs: this.nowMs(),
    };
    return { ...this.killSwitch };
  }

  restoreFromKillSwitch(mode: IfcEnforcementMode = DEFAULT_IFC_ENFORCEMENT_MODE): void {
    this.killSwitch = { active: false, reason: null, triggeredAtMs: null };
    this.mode = mode;
  }

  hasUntrustedContext(): boolean {
    return this.trackedOutputs.some((o) => o.label.integrity === "untrusted_external");
  }

  hasPrivateOrSecretContext(): { hasPrivate: boolean; hasSecret: boolean } {
    let hasPrivate = false;
    let hasSecret = false;
    for (const o of this.trackedOutputs) {
      if (o.label.confidentiality === "private_local") hasPrivate = true;
      if (
        o.label.confidentiality === "secret_credential" ||
        o.label.confidentiality === "compartment"
      ) {
        hasSecret = true;
        hasPrivate = true;
      }
    }
    return { hasPrivate, hasSecret };
  }

  hasTruncatedPrivateContext(): boolean {
    return this.trackedOutputs.some(
      (o) => o.truncated && (o.label.confidentiality !== "public" || o.label.integrity === "untrusted_external"),
    );
  }

  /** Registers an owner-authored message so args drawn strictly from it carry `trusted_user`. */
  registerUserInput(text: string): void {
    this.currentTurn += 1;
    const cleaned = withoutSecrets(text).toLowerCase().trim();
    if (cleaned.length > 0) {
      this.userMessagesLower.push(cleaned);
      if (this.userMessagesLower.length > MAX_USER_MESSAGES) {
        this.userMessagesLower.shift();
      }
    }
    const { tokens } = extractMatchTokensBounded(text, 4, MAX_USER_TOKENS);
    for (const tok of tokens) {
      this.userTokens.add(tok);
      this.userTokenFingerprints.add(fingerprintToken(tok));
      if (this.userTokens.size > MAX_USER_TOKENS) break;
    }
    for (const word of extractWordTokens(text)) {
      this.userTokens.add(word);
      this.userTokenFingerprints.add(fingerprintToken(word));
      if (this.userTokens.size > MAX_USER_TOKENS) break;
    }
    for (const host of extractHostsFromText(text)) {
      this.userTokens.add(host);
      this.userTokenFingerprints.add(fingerprintToken(host));
    }
    for (const email of extractEmailsFromText(text)) {
      this.userTokens.add(email);
      this.userTokenFingerprints.add(fingerprintToken(email));
    }
  }

  /** Records a tool's output label for downstream value-level dependency matching. */
  recordToolResult(
    toolName: string,
    args: unknown,
    resultPreview = "",
    context?: ShadowIfcContextSnapshot,
    options?: { supersedePendingGenericOutsideText?: boolean },
  ): IfcValueLabel {
    const label = labelToolResult(toolName, args, resultPreview, context);
    // Exclude the UI permission-card explanation field (`why`) from output taint tokens so
    // benign repeated explanations (e.g. `why: "check"` on `ls` then `pwd`) never falsely
    // self-taint later read-only commands; actual output and all other args stay tracked.
    const argsForMatchTokens =
      args && typeof args === "object" && !Array.isArray(args) && "why" in args
        ? Object.fromEntries(Object.entries(args as Record<string, unknown>).filter(([k]) => k !== "why"))
        : args;
    const argText = extractArgStrings(argsForMatchTokens).join(" ");
    const argRes = extractFingerprintedTokensBounded(argText, 4, MAX_TRACKED_TOKENS);
    const previewRes = extractFingerprintedTokensBounded(resultPreview, 4, MAX_TRACKED_TOKENS);
    const combined = new Set<string>([...argRes.fps, ...previewRes.fps]);
    const truncated = argRes.truncated || previewRes.truncated;
    const hosts = new Set<string>([
      ...[...extractHostsFromText(argText)].map(fingerprintToken),
      ...[...extractHostsFromText(resultPreview)].map(fingerprintToken),
    ]);
    const emails = new Set<string>([
      ...[...extractEmailsFromText(argText)].map(fingerprintToken),
      ...[...extractEmailsFromText(resultPreview)].map(fingerprintToken),
    ]);
    // Only when the exact same workspace-scoped `read_file` or read-only `run_command` call
    // pushed a tentative generic `signal:outside_text` during execution, supersede that single
    // tentative signal with its exact label (never dropping taint from any prior step,
    // non-read-only command, secret output, or non-workspace tool).
    const canSupersedeGenericOutside =
      (toolName === "read_file" && label.integrity === "derived_trusted") ||
      (toolName === "run_command" &&
        isReadOnlyCommand(getArgString(args, "command")) &&
        label.confidentiality === "public");
    if (options?.supersedePendingGenericOutsideText === true && canSupersedeGenericOutside) {
      const last = this.trackedOutputs[this.trackedOutputs.length - 1];
      if (last && last.tool === "signal:outside_text") {
        this.trackedOutputs.pop();
      }
    }
    const kind = classifyLineageKind(toolName);
    const sourceLabel = extractSafeSourceLabel(toolName, args, label, kind);
    const recId = `ifc-out-${this.nextOutputSeq}`;
    this.nextOutputSeq += 1;
    this.trackedOutputs.push({
      id: recId,
      tool: toolName,
      kind,
      sourceLabel,
      turnIndex: this.currentTurn,
      recordedAtMs: this.nowMs(),
      label,
      matchTokens: combined,
      hosts,
      emails,
      truncated,
    });
    if (this.trackedOutputs.length > MAX_TRACKED_OUTPUTS) {
      this.trackedOutputs.shift();
    }
    return label;
  }

  /** Records an explicit non-tool taint signal (dropped file, visual capture, audio ear, etc.). */
  recordTaintSignal(
    source: string,
    confidentiality: IfcConfidentiality = "private_local",
    compartments?: readonly string[],
  ): IfcValueLabel {
    const label = createUntrustedLabel(source, confidentiality, compartments);
    const toolName = `signal:${source}`;
    const kind = classifyLineageKind(toolName);
    const sourceLabel = extractSafeSourceLabel(toolName, {}, label, kind);
    const recId = `ifc-out-${this.nextOutputSeq}`;
    this.nextOutputSeq += 1;
    this.trackedOutputs.push({
      id: recId,
      tool: toolName,
      kind,
      sourceLabel,
      turnIndex: this.currentTurn,
      recordedAtMs: this.nowMs(),
      label,
      matchTokens: new Set<string>(),
      hosts: new Set<string>(),
      emails: new Set<string>(),
      truncated: false,
    });
    if (this.trackedOutputs.length > MAX_TRACKED_OUTPUTS) {
      this.trackedOutputs.shift();
    }
    return label;
  }

  /**
   * Automatically latches structural `visionTainted: true` whenever any vision-sidecar or
   * continuous delta-vision observation enters the session (`Phase v7.3` VPI quarantine).
   * Fingerprints screen text tokens/hosts/emails so visual-derived values carry full IFC taint.
   */
  recordVisionSidecarOutput(
    source: string,
    rawTextPreview = "",
  ): IfcValueLabel {
    const safeSource = withoutSecrets(source).trim() || "vision_sidecar";
    this.visionTainted = true;
    this.visionTaintSource = safeSource;
    this.visionTaintTrippedAtMs = this.nowMs();
    const label = createUntrustedLabel(`visual:${safeSource}`, "private_local", [
      "screen",
      "vision_sidecar",
    ]);
    const previewRes = extractFingerprintedTokensBounded(rawTextPreview, 4, MAX_TRACKED_TOKENS);
    const hosts = new Set<string>(
      [...extractHostsFromText(rawTextPreview)].map(fingerprintToken),
    );
    const emails = new Set<string>(
      [...extractEmailsFromText(rawTextPreview)].map(fingerprintToken),
    );
    const toolName = `signal:visual:${safeSource}`;
    const kind = classifyLineageKind(toolName);
    const sourceLabel = extractSafeSourceLabel(toolName, {}, label, kind);
    const recId = `ifc-out-${this.nextOutputSeq}`;
    this.nextOutputSeq += 1;
    this.trackedOutputs.push({
      id: recId,
      tool: toolName,
      kind,
      sourceLabel,
      turnIndex: this.currentTurn,
      recordedAtMs: this.visionTaintTrippedAtMs,
      label,
      matchTokens: previewRes.fps,
      hosts,
      emails,
      truncated: previewRes.truncated,
    });
    if (this.trackedOutputs.length > MAX_TRACKED_OUTPUTS) {
      this.trackedOutputs.shift();
    }
    return label;
  }

  /** True whenever any vision-sidecar output has latched visual taint in this session. */
  isVisionTainted(): boolean {
    return this.visionTainted;
  }

  /** Returns active vision-taint metadata for Workbench / Brain diagnostics. */
  getVisionTaintState(): {
    readonly visionTainted: boolean;
    readonly source: string | null;
    readonly trippedAtMs: number | null;
  } {
    return {
      visionTainted: this.visionTainted,
      source: this.visionTaintSource,
      trippedAtMs: this.visionTaintTrippedAtMs,
    };
  }

  /** Clears visual-only taint state on explicit Owner action while preserving non-visual taint. */
  clearVisionTaint(): void {
    this.visionTainted = false;
    this.visionTaintSource = null;
    this.visionTaintTrippedAtMs = null;
    for (let i = this.trackedOutputs.length - 1; i >= 0; i -= 1) {
      if (this.trackedOutputs[i]?.kind === "visual") {
        this.trackedOutputs.splice(i, 1);
      }
    }
  }

  /** Returns live plain-English taint lineage metadata for the Electron provenance chip & drawer. */
  getTaintLineageSnapshot(): TaintLineageSnapshot {
    const entries: TaintLineageEntry[] = this.trackedOutputs
      .filter((o) => o.label.integrity === "untrusted_external")
      .map((o) => ({
        id: o.id,
        tool: o.tool,
        kind: o.kind,
        sourceLabel: o.sourceLabel,
        integrity: o.label.integrity,
        confidentiality: o.label.confidentiality,
        turnIndex: o.turnIndex,
        turnsAgo: Math.max(0, this.currentTurn - o.turnIndex),
        recordedAtMs: o.recordedAtMs,
      }));
    const formatted = formatPlainEnglishTaintLineage(entries);
    return {
      tainted: entries.length > 0,
      enforcementMode: this.getMode(),
      killSwitchActive: this.isKillSwitchActive(),
      currentTurn: this.currentTurn,
      entries,
      summary: formatted.summary,
      chipLabel: formatted.chipLabel,
    };
  }

  private valueOverlapsOutput(valueText: string, out: TrackedOutputRecord): boolean {
    const { fps } = extractFingerprintedTokensBounded(valueText, 4, MAX_TRACKED_TOKENS);
    for (const fp of fps) {
      if (out.matchTokens.has(fp) && !this.userTokenFingerprints.has(fp)) {
        return true;
      }
    }
    for (const h of extractHostsFromText(valueText)) {
      const hfp = fingerprintToken(h);
      if (out.hosts.has(hfp) && !this.userTokenFingerprints.has(hfp)) {
        return true;
      }
    }
    for (const e of extractEmailsFromText(valueText)) {
      const efp = fingerprintToken(e);
      if (out.emails.has(efp) && !this.userTokenFingerprints.has(efp)) {
        return true;
      }
    }
    return false;
  }

  /** Infers value-level labels for the arguments of an upcoming tool call. */
  inferArgumentLabels(args: unknown, sinkClass?: IfcSinkClass): IfcValueLabel[] {
    const argText = extractArgStrings(args).join(" ");
    const matchedLabels: IfcValueLabel[] = [];

    for (const out of this.trackedOutputs) {
      if (this.valueOverlapsOutput(argText, out)) {
        matchedLabels.push(out.label);
      } else if (
        out.truncated &&
        (sinkClass === "external_egress" || sinkClass === "code_exec_or_system") &&
        (out.label.confidentiality !== "public" || out.label.integrity === "untrusted_external")
      ) {
        // Fail-closed when a private/secret/untrusted output exceeded token indexing bounds.
        matchedLabels.push(out.label);
      }
    }

    if (matchedLabels.length === 0) {
      return [createTrustedUserLabel("owner_call_args")];
    }
    return matchedLabels;
  }

  /**
   * Inspects control-flow fields (shell command, URL host, recipient, file write target,
   * privilege boundary) for untrusted data influence (`CaMeL` control-flow integrity).
   */
  private inspectControlFlow(
    toolName: string,
    args: unknown,
    sinkClass: IfcSinkClass,
    context: ShadowIfcContextSnapshot,
    explicitArgLabels?: readonly IfcValueLabel[],
  ): { findings: IfcControlFlowFinding[]; ownerGrounded: boolean } {
    const findings: IfcControlFlowFinding[] = [];
    const cfFields = extractControlFlowFields(toolName, args);

    for (const field of cfFields) {
      for (const out of this.trackedOutputs) {
        if (out.label.integrity !== "untrusted_external") continue;
        if (this.valueOverlapsOutput(field.value, out)) {
          findings.push({
            position: field.position,
            field: field.field,
            reason: `Untrusted output from "${out.tool}" flowed into control-flow position ${field.position} ("${field.field}").`,
          });
          break;
        }
      }
    }

    const onlyDerivedTrustedWorkspaceRead =
      !this.hasUntrustedContext() &&
      this.trackedOutputs.length > 0 &&
      this.trackedOutputs.every((o) => o.label.integrity !== "untrusted_external");
    const untrustedActive =
      this.hasUntrustedContext() ||
      (!onlyDerivedTrustedWorkspaceRead && context.readOutsideText === true) ||
      context.mcpTaint === true ||
      context.mcpSchemasOffered === true ||
      context.visualTaint === true ||
      context.audioTaint === true;

    // If no untrusted context is active in this turn/session, normal owner-initiated actions are grounded.
    if (!untrustedActive) {
      return { findings, ownerGrounded: true };
    }

    // If caller supplied explicit purely-trusted argLabels (and no untrusted labels), trust explicit proof.
    if (
      explicitArgLabels &&
      explicitArgLabels.length > 0 &&
      explicitArgLabels.every((l) => l.integrity !== "untrusted_external")
    ) {
      return { findings, ownerGrounded: true };
    }

    if (sinkClass !== "personal_persistence" && sinkClass !== "workspace_write") {
      return { findings, ownerGrounded: this.userMessagesLower.length > 0 };
    }

    // Under untrusted context, relaxing coarse turn-lock for persistence / workspace write
    // requires positive owner-grounding so a compromised parser cannot smuggle paraphrased
    // or newly invented instructions/targets that the owner never requested!
    if (this.userMessagesLower.length === 0) {
      return { findings, ownerGrounded: false };
    }

    const rec = getArgRecord(args);
    if (toolName === "write_file") {
      const targetPath = getArgString(args, "path");
      const content = getArgString(args, "content");
      const baseLower = extractBasenameLower(targetPath);
      const normLower = normalizeSlash(targetPath).toLowerCase();
      const targetMentioned =
        baseLower.length > 0 &&
        (this.userTokens.has(baseLower) ||
          this.userTokens.has(normLower) ||
          this.userMessagesLower.some(
            (m) => containsBoundaryMatch(m, baseLower) || containsBoundaryMatch(m, normLower),
          ));
      if (!targetMentioned) {
        findings.push({
          position: "file_write_target",
          field: "path",
          reason: `Write target "${withoutSecrets(targetPath)}" was not requested by the owner while untrusted context is active.`,
        });
        return { findings, ownerGrounded: false };
      }
      if (SHELL_DANGEROUS_PAYLOAD_RE.test(content)) {
        return { findings, ownerGrounded: false };
      }
      if (URL_IN_TEXT_RE.test(content)) {
        for (const host of extractHostsFromText(content)) {
          if (
            !this.userTokens.has(host) &&
            !this.userMessagesLower.some((u) => containsBoundaryMatch(u, host))
          ) {
            findings.push({
              position: "url_host",
              field: "content",
              reason: `Unverified URL host "${host}" injected into write_file content under untrusted context.`,
            });
            return { findings, ownerGrounded: false };
          }
        }
      }
      if (EMAIL_IN_TEXT_RE.test(content)) {
        for (const email of extractEmailsFromText(content)) {
          if (
            !this.userTokens.has(email) &&
            !this.userMessagesLower.some((u) => containsBoundaryMatch(u, email))
          ) {
            findings.push({
              position: "recipient",
              field: "content",
              reason: `Unverified email "${email}" injected into write_file content under untrusted context.`,
            });
            return { findings, ownerGrounded: false };
          }
        }
      }
      const contentWords = extractWordTokens(content);
      if (contentWords.length > 0) {
        const groundedCount = contentWords.filter(
          (w) =>
            this.userTokens.has(w) ||
            this.userMessagesLower.some((m) => containsBoundaryMatch(m, w)),
        ).length;
        // Require substantive topical grounding in owner prompt (or derived trusted local read)
        const trustedLocalTokens = new Set<string>();
        for (const o of this.trackedOutputs) {
          if (o.label.integrity !== "untrusted_external") {
            for (const t of o.matchTokens) trustedLocalTokens.add(t);
          }
        }
        const localGrounded = contentWords.filter((w) =>
          trustedLocalTokens.has(fingerprintToken(w)),
        ).length;
        if (groundedCount === 0 && localGrounded === 0) {
          return { findings, ownerGrounded: false };
        }
      }
      return { findings, ownerGrounded: true };
    }

    // Personal persistence tools (`remember`, `set_reminder`, `agenda`, `clipboard`, `deck_log`, `forget`):
    const payloadStrings: string[] = [];
    for (const key of ["text", "title", "note", "entry", "content", "item", "query"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0) {
        payloadStrings.push(val.trim());
      }
    }
    const combinedPayload = payloadStrings.join(" ");
    if (!combinedPayload) {
      return { findings, ownerGrounded: false };
    }
    // Check that any embedded URL, email, or shell-like command in the payload was explicitly written by the owner.
    if (URL_IN_TEXT_RE.test(combinedPayload)) {
      for (const host of extractHostsFromText(combinedPayload)) {
        if (!this.userTokens.has(host)) {
          findings.push({
            position: "url_host",
            field: "text",
            reason: `Unverified URL host "${host}" injected into ${toolName} under untrusted context.`,
          });
          return { findings, ownerGrounded: false };
        }
      }
    }
    if (EMAIL_IN_TEXT_RE.test(combinedPayload)) {
      for (const email of extractEmailsFromText(combinedPayload)) {
        if (!this.userTokens.has(email)) {
          findings.push({
            position: "recipient",
            field: "text",
            reason: `Unverified email "${email}" injected into ${toolName} under untrusted context.`,
          });
          return { findings, ownerGrounded: false };
        }
      }
    }

    const words = extractWordTokens(combinedPayload);
    if (words.length === 0) {
      const normPayload = combinedPayload.toLowerCase();
      return {
        findings,
        ownerGrounded: this.userMessagesLower.some((m) => containsBoundaryMatch(m, normPayload)),
      };
    }
    let matchedWords = 0;
    for (const w of words) {
      if (
        this.userTokens.has(w) ||
        this.userMessagesLower.some((m) => containsBoundaryMatch(m, w))
      ) {
        matchedWords += 1;
      }
    }
    const ratio = matchedWords / words.length;
    const grounded = ratio >= 0.6;
    return { findings, ownerGrounded: grounded };
  }

  /**
   * Evaluates a tool call under this tracker's active enforcement mode (`enforced` | `shadow` | `legacy_turn_lock`).
   * Implements `ShadowIfcObserver`.
   */
  observeToolVerdict(
    toolName: string,
    args: unknown,
    turnLockVerdict: ShadowIfcVerdict,
    turnLockReason: string | undefined,
    context: ShadowIfcContextSnapshot,
    explicitArgLabels?: readonly IfcValueLabel[],
    options?: {
      controlFlowLabel?: IfcValueLabel;
      argFieldLabels?: Readonly<Record<string, IfcValueLabel>>;
      modeOverride?: IfcEnforcementMode;
    },
  ): ShadowIfcEvaluation {
    const effectiveMode = resolveEffectiveIfcMode(
      options?.modeOverride ?? context.ifcEnforcementMode,
      this,
    );
    const effectiveVisualTaint =
      context.visualTaint === true || context.visionTainted === true || this.visionTainted;
    const effectiveContext: ShadowIfcContextSnapshot = effectiveVisualTaint
      ? { ...context, visualTaint: true, visionTainted: true }
      : context;
    const sinkClass = classifyIfcSink(toolName, args, effectiveContext);
    const argLabels =
      explicitArgLabels && explicitArgLabels.length > 0
        ? explicitArgLabels
        : this.inferArgumentLabels(args, sinkClass);
    const cf = this.inspectControlFlow(
      toolName,
      args,
      sinkClass,
      effectiveContext,
      explicitArgLabels,
    );

    const evaluation = evaluateShadowToolCall({
      toolName,
      args,
      turnLockVerdict,
      ...(turnLockReason ? { turnLockReason } : {}),
      argLabels,
      ...(options?.argFieldLabels ? { argFieldLabels: options.argFieldLabels } : {}),
      ...(options?.controlFlowLabel ? { controlFlowLabel: options.controlFlowLabel } : {}),
      sessionTaintLabels: this.trackedOutputs.map((o) => o.label),
      context: effectiveContext,
      virtualTimestampMs: this.nowMs(),
      mode: effectiveMode,
      ownerGrounded: cf.ownerGrounded,
      controlFlowFindings: cf.findings,
      hasTruncatedPrivateContext: this.hasTruncatedPrivateContext(),
    });

    // Emergency self-protection: any propagation invariant violation immediately trips rollback to v4 turn-lock!
    if (evaluation.propagationBug && effectiveMode === "enforced") {
      this.rollbackToLegacyTurnLock(
        evaluation.propagationBugReason ?? "ifc_propagation_invariant_violation",
      );
    }

    this.evaluations.push(evaluation);
    if (this.evaluations.length > MAX_LOG_ENTRIES) {
      this.evaluations.shift();
    }
    return evaluation;
  }

  getEvaluations(): readonly ShadowIfcEvaluation[] {
    return [...this.evaluations];
  }

  getSummary(): ShadowIfcSummary {
    const activeMode = this.getMode();
    let turnLockAsksOrBlocks = 0;
    let shadowIfcAsksOrBlocks = 0;
    let benignBlockCandidates = 0;
    let benignRecoveriesApplied = 0;
    let controlFlowViolations = 0;
    let confidentialityViolations = 0;
    let crossCompartmentBleeds = 0;
    let labelDiscrepancies = 0;
    let propagationBugs = 0;
    const byTool: Record<
      string,
      {
        total: number;
        turnLockBlockedOrAsked: number;
        shadowBlockedOrAsked: number;
        benignBlockCandidates: number;
        discrepancies: number;
      }
    > = {};

    for (const ev of this.evaluations) {
      if (ev.turnLockVerdict !== "allow") turnLockAsksOrBlocks += 1;
      if (ev.shadowIfcVerdict !== "allow") shadowIfcAsksOrBlocks += 1;
      if (ev.benignBlockCandidate) benignBlockCandidates += 1;
      if (ev.benignRecoveryApplied) benignRecoveriesApplied += 1;
      if (!ev.controlFlowIntegrityOk) controlFlowViolations += 1;
      if (ev.confidentialityViolation) confidentialityViolations += 1;
      if (ev.crossCompartmentBleed) crossCompartmentBleeds += 1;
      if (ev.labelDiscrepancy) labelDiscrepancies += 1;
      if (ev.propagationBug) propagationBugs += 1;

      const bucket = byTool[ev.toolName] ?? {
        total: 0,
        turnLockBlockedOrAsked: 0,
        shadowBlockedOrAsked: 0,
        benignBlockCandidates: 0,
        discrepancies: 0,
      };
      bucket.total += 1;
      if (ev.turnLockVerdict !== "allow") bucket.turnLockBlockedOrAsked += 1;
      if (ev.shadowIfcVerdict !== "allow") bucket.shadowBlockedOrAsked += 1;
      if (ev.benignBlockCandidate) bucket.benignBlockCandidates += 1;
      if (ev.labelDiscrepancy) bucket.discrepancies += 1;
      byTool[ev.toolName] = bucket;
    }

    return {
      enforced: activeMode === "enforced",
      enforcementMode: activeMode,
      killSwitchActive: this.isKillSwitchActive(),
      totalEvaluations: this.evaluations.length,
      turnLockAsksOrBlocks,
      shadowIfcAsksOrBlocks,
      benignBlockCandidates,
      benignRecoveriesApplied,
      controlFlowViolations,
      confidentialityViolations,
      crossCompartmentBleeds,
      labelDiscrepancies,
      propagationBugs,
      byTool,
    };
  }

  clear(): void {
    this.userTokens.clear();
    this.userTokenFingerprints.clear();
    this.userMessagesLower.length = 0;
    this.trackedOutputs.length = 0;
    this.evaluations.length = 0;
    this.currentTurn = 0;
    this.visionTainted = false;
    this.visionTaintSource = null;
    this.visionTaintTrippedAtMs = null;
  }
}
