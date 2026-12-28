import { withoutSecrets } from "./secrets.ts";
import { isReadOnlyCommand } from "./shell.ts";
import {
  evaluateShadowToolCallImpl,
  verifyLabelPropagationInvariantsImpl,
} from "./shadowIfc/evaluation.ts";
import {
  createConfidentialLabel,
  createTrustedSystemLabel,
  createTrustedUserLabel,
  createUntrustedLabel,
  extractArgStrings,
  getArgString,
  joinConfidentialityImpl,
  joinIntegrityImpl,
  joinLabelsImpl,
  SECRET_TEXT_HINT_RE,
} from "./shadowIfc/latticeAndLabels.ts";
import {
  classifyLineageKind,
  extractEmailsFromText,
  extractFingerprintedTokensBounded,
  extractHostsFromText,
  extractMatchTokensBounded,
  extractSafeSourceLabel,
  extractWordTokens,
  fingerprintToken,
  formatPlainEnglishTaintLineageImpl,
  MAX_TRACKED_TOKENS,
  MAX_USER_TOKENS,
} from "./shadowIfc/tokensAndLineage.ts";
import { classifyIfcSinkImpl, labelToolResultImpl } from "./shadowIfc/toolClassification.ts";
import {
  computeTrackerSummary,
  inferTrackerArgumentLabels,
  inspectTrackerControlFlow,
  valueOverlapsTrackedOutput,
  type TrackedOutputRecord,
} from "./shadowIfc/trackerHelpers.ts";
import type {
  IfcConfidentiality,
  IfcControlFlowFinding,
  IfcControlFlowPosition,
  IfcEnforcementMode,
  IfcIntegrity,
  IfcKillSwitchState,
  IfcSinkClass,
  IfcValueLabel,
  ShadowIfcContextSnapshot,
  ShadowIfcEvaluation,
  ShadowIfcObserver,
  ShadowIfcSummary,
  ShadowIfcVerdict,
  ShadowToolCallInput,
  TaintLineageEntry,
  TaintLineageKind,
  TaintLineageSnapshot,
} from "./shadowIfc/types.ts";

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

export type {
  IfcConfidentiality,
  IfcControlFlowFinding,
  IfcControlFlowPosition,
  IfcEnforcementMode,
  IfcIntegrity,
  IfcKillSwitchState,
  IfcSinkClass,
  IfcValueLabel,
  ShadowIfcContextSnapshot,
  ShadowIfcEvaluation,
  ShadowIfcObserver,
  ShadowIfcSummary,
  ShadowIfcVerdict,
  ShadowToolCallInput,
  TaintLineageEntry,
  TaintLineageKind,
  TaintLineageSnapshot,
};

export {
  createConfidentialLabel,
  createTrustedSystemLabel,
  createTrustedUserLabel,
  createUntrustedLabel,
  extractArgStrings,
  SECRET_TEXT_HINT_RE,
};

export const IFC_ENFORCEMENT_MODES = ["enforced", "shadow", "legacy_turn_lock"] as const;
export const DEFAULT_IFC_ENFORCEMENT_MODE: IfcEnforcementMode = "enforced";

export const IFC_INTEGRITY_LEVELS = [
  "untrusted_external",
  "derived_trusted",
  "trusted_user",
  "trusted_system",
] as const;

export const IFC_CONFIDENTIALITY_LEVELS = [
  "public",
  "private_local",
  "secret_credential",
  "compartment",
] as const;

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

// ─── Dual-Lattice Algebra & Classification Facade Wrappers ───────────────────

/** Lattice meet on integrity (lower trust wins — joining with untrusted always stays untrusted). */
export function joinIntegrity(a: IfcIntegrity, b: IfcIntegrity): IfcIntegrity {
  return joinIntegrityImpl(a, b);
}

/** Lattice join on confidentiality (higher sensitivity wins — joining with secret stays secret). */
export function joinConfidentiality(
  a: IfcConfidentiality,
  b: IfcConfidentiality,
): IfcConfidentiality {
  return joinConfidentialityImpl(a, b);
}

/** Pure, associative, commutative, idempotent, monotonic lattice join over value labels. */
export function joinLabels(...labels: readonly IfcValueLabel[]): IfcValueLabel {
  return joinLabelsImpl(...labels);
}

/** Assigns a value-level IFC label to the output produced by a tool call. */
export function labelToolResult(
  toolName: string,
  args: unknown,
  resultPreview = "",
  context?: ShadowIfcContextSnapshot,
): IfcValueLabel {
  return labelToolResultImpl(toolName, args, resultPreview, context);
}

export function classifyIfcSink(
  toolName: string,
  args: unknown,
  context?: ShadowIfcContextSnapshot,
): IfcSinkClass {
  return classifyIfcSinkImpl(toolName, args, context);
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
  return verifyLabelPropagationInvariantsImpl(
    inputLabels,
    effectiveLabel,
    sinkClass,
    shadowIfcVerdict,
    options,
  );
}

/**
 * Pure dual-lattice IFC evaluator supporting both shadow observation (`mode: "shadow"`, default
 * for backward-compatible callers) and active enforcement (`mode: "enforced"`).
 */
export function evaluateShadowToolCall(input: ShadowToolCallInput): ShadowIfcEvaluation {
  return evaluateShadowToolCallImpl(input, globalKillSwitch.active);
}

/** Convenience wrapper evaluating active Phase v5.1 enforced value-level IFC (`mode: "enforced"`). */
export function evaluateEnforcedToolCall(
  input: Omit<ShadowToolCallInput, "mode">,
): ShadowIfcEvaluation {
  return evaluateShadowToolCall({ ...input, mode: "enforced" });
}

/**
 * Formats live `ShadowIfcTracker` taint lineage entries into a calm, plain-English explanation
 * (e.g. "Extra confirmation active because this chat read untrusted text from github.com 2 turns ago").
 */
export function formatPlainEnglishTaintLineage(
  entries: readonly TaintLineageEntry[],
): { readonly summary: string; readonly chipLabel: string } {
  return formatPlainEnglishTaintLineageImpl(entries);
}

// ─── Value-Level Session Tracker (Token + Control-Flow + Owner-Grounding) ────

const MAX_LOG_ENTRIES = 500;
const MAX_TRACKED_OUTPUTS = 64;
const MAX_USER_MESSAGES = 32;
/** Stands where the name of a source was that belonged to a message he had her forget. */
const FORGOTTEN_SOURCE = "a message you took back";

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
      (o) =>
        o.truncated &&
        (o.label.confidentiality !== "public" || o.label.integrity === "untrusted_external"),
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
    this.trustTokensOf(text);
  }

  /**
   * Lets go of his last message, `text`, and of the names of what was read since `sinceMs` for it.
   * That it was read stays known, and what only that message named is no longer his word: no
   * check gets milder by it.
   */
  forgetLastMessage(text: string, sinceMs: number): void {
    const said = withoutSecrets(text).toLowerCase().trim();
    const at = this.userMessagesLower.lastIndexOf(said);
    if (said && at >= 0) {
      this.userMessagesLower.splice(at, 1);
      this.userTokens.clear();
      this.userTokenFingerprints.clear();
      for (const message of this.userMessagesLower) this.trustTokensOf(message);
    }
    for (const [i, output] of this.trackedOutputs.entries()) {
      if (output.recordedAtMs < sinceMs) continue;
      const { integrity, confidentiality, compartments } = output.label;
      this.trackedOutputs[i] = {
        ...output,
        sourceLabel: FORGOTTEN_SOURCE,
        label: {
          ...{ integrity, confidentiality, ...(compartments ? { compartments } : {}) },
          provenanceChain: [`${integrity}:${FORGOTTEN_SOURCE}`],
          taintSources: output.label.taintSources.length > 0 ? [FORGOTTEN_SOURCE] : [],
        },
      };
    }
    const left = this.evaluations.filter((verdict) => verdict.virtualTimestampMs < sinceMs);
    this.evaluations.splice(0, this.evaluations.length, ...left);
  }

  private trustTokensOf(text: string): void {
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
        ? Object.fromEntries(
            Object.entries(args as Record<string, unknown>).filter(([k]) => k !== "why"),
          )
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
  recordVisionSidecarOutput(source: string, rawTextPreview = ""): IfcValueLabel {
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
    return valueOverlapsTrackedOutput(valueText, out, this.userTokenFingerprints);
  }

  /** Infers value-level labels for the arguments of an upcoming tool call. */
  inferArgumentLabels(args: unknown, sinkClass?: IfcSinkClass): IfcValueLabel[] {
    return inferTrackerArgumentLabels(
      args,
      sinkClass,
      this.trackedOutputs,
      this.userTokenFingerprints,
    );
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
    return inspectTrackerControlFlow(
      toolName,
      args,
      sinkClass,
      context,
      {
        trackedOutputs: this.trackedOutputs,
        userTokens: this.userTokens,
        userTokenFingerprints: this.userTokenFingerprints,
        userMessagesLower: this.userMessagesLower,
        hasUntrustedContext: this.hasUntrustedContext(),
      },
      explicitArgLabels,
    );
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
    return computeTrackerSummary(this.evaluations, this.getMode(), this.isKillSwitchActive());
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
